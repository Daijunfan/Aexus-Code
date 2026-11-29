//! Authentic VS Code Quick Open (`⌥⌘J` / `⌘P` / `⇧⌘P`) overlay.
//!
//! Powered by `aexus_fs::OmniJumpIndex` across workspace files, open tabs, cloud hosts,
//! discovered & active AI sessions (jumping directly into a Center Session Tab!),
//! terminals, and built-in app commands.

use std::collections::HashMap;
use std::path::PathBuf;

use aexus_contract::{
    EngineKind, JumpItem, JumpItemKind, PanelId, ResourceId, SessionId, SessionSummary, ThemeKind,
};
use aexus_design::ColorRgba;
use aexus_fs::{OmniJumpIndex, resource_to_local_path};
use gpui::prelude::*;
use gpui::{
    AsyncApp, Context, EventEmitter, FocusHandle, Focusable, KeyDownEvent, MouseButton,
    SharedString, Window, div, px,
};

use crate::assets::{codicon, color_svg_icon, engine_icon_path, icon};
use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::sidebar::file_icon_spec;
use crate::theme::{hsla_color, rgba_color, ui_font};

#[derive(Clone, Debug)]
pub enum OmniJumpEvent {
    Dismissed,
}

pub struct OmniJumpView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    open: bool,
    query: String,
    index: OmniJumpIndex,
    sessions: Vec<SessionSummary>,
    session_engines: HashMap<String, EngineKind>,
    results: Vec<JumpItem>,
    selected_index: usize,
}

impl EventEmitter<OmniJumpEvent> for OmniJumpView {}

impl Focusable for OmniJumpView {
    fn focus_handle(&self, _cx: &gpui::App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl OmniJumpView {
    pub fn new(ctx: WorkbenchContext, cx: &mut Context<Self>) -> Self {
        Self {
            ctx,
            focus_handle: cx.focus_handle(),
            open: false,
            query: String::new(),
            index: OmniJumpIndex::with_builtin_commands(),
            sessions: Vec::new(),
            session_engines: HashMap::new(),
            results: Vec::new(),
            selected_index: 0,
        }
    }

    pub fn is_open(&self) -> bool {
        self.open
    }

    pub fn open_overlay(&mut self, initial_query: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.open = true;
        self.query = initial_query.to_owned();
        self.selected_index = 0;
        self.rebuild_index();
        self.update_results();
        self.refresh_sessions_async(cx);
        window.focus(&self.focus_handle);
        cx.notify();
    }

    pub fn close_overlay(&mut self, cx: &mut Context<Self>) {
        self.open = false;
        self.query.clear();
        cx.emit(OmniJumpEvent::Dismissed);
        cx.notify();
    }

    fn refresh_sessions_async(&self, cx: &mut Context<Self>) {
        let sessions = self.ctx.sessions.clone();
        let tokio = self.ctx.tokio.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let list = tokio
                .spawn(async move { sessions.list(None, None).await })
                .await
                .unwrap_or_default();
            let _ = this.update(cx, |view, cx| {
                view.session_engines = list
                    .iter()
                    .map(|s| (format!("aexus-session://{}", s.id.as_str()), s.engine))
                    .collect();
                view.sessions = list;
                view.index.set_sessions(&view.sessions);
                view.update_results();
                cx.notify();
            });
        })
        .detach();
    }

    fn rebuild_index(&mut self) {
        let mut idx = OmniJumpIndex::with_builtin_commands();

        if let Ok(workspaces) = self.ctx.workspaces.read() {
            idx.set_workspaces(&workspaces);
        }
        if let Some(ws) = self.ctx.current_workspace()
            && ws.root.is_local()
        {
            let _ = idx.index_workspace(&ws.root.path);
        }
        let hosts = self.ctx.remote.list_hosts();
        idx.set_hosts(&hosts);

        if let Ok(reg) = self.ctx.terminals.read() {
            idx.set_terminals(&reg.list());
        }

        if !self.sessions.is_empty() {
            idx.set_sessions(&self.sessions);
        }

        // Add currently open editor tabs as high-priority items
        for tab in self.ctx.docs.list_tabs() {
            idx.add_item(JumpItem {
                kind: JumpItemKind::File,
                title: tab.title,
                subtitle: Some(tab.resource.path.clone()),
                target_uri: tab.resource.to_uri(),
                score: 0,
            });
        }

        self.index = idx;
    }

    fn update_results(&mut self) {
        self.results = self
            .index
            .query(&self.query, 32)
            .into_iter()
            .filter(|item| !matches!(item.kind, JumpItemKind::Surface))
            .take(24)
            .collect();
        if self.selected_index >= self.results.len() {
            self.selected_index = 0;
        }
    }

    fn activate_item(&mut self, item: JumpItem, window: &mut Window, cx: &mut Context<Self>) {
        let window_width: f32 = window.bounds().size.width.into();
        match item.kind {
            JumpItemKind::File => {
                if let Ok(res) = ResourceId::from_uri(&item.target_uri) {
                    if let Some(path) = resource_to_local_path(&res) {
                        let _ = self.ctx.open_file(&path);
                    }
                } else {
                    let _ = self.ctx.open_file(&PathBuf::from(&item.target_uri));
                }
            }
            JumpItemKind::Workspace => {
                if let Ok(workspaces) = self.ctx.workspaces.read()
                    && let Some(ws) = workspaces
                        .iter()
                        .find(|w| w.root.to_uri() == item.target_uri)
                {
                    if let Ok(mut active) = self.ctx.active_workspace.write() {
                        *active = Some(ws.id.clone());
                    }
                    self.ctx.refresh_git_branch();
                }
            }
            JumpItemKind::Host => {
                self.ctx.open_cloud_hosts_tab();
            }
            JumpItemKind::Terminal => {
                if let Ok(mut layout) = self.ctx.layout.write() {
                    layout.active_memory_mut().bottom_open = true;
                }
                self.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
                self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
            }
            JumpItemKind::Session => {
                if let Some(raw_id) = item.target_uri.strip_prefix("aexus-session://")
                    && !raw_id.is_empty()
                {
                    self.ctx
                        .open_session_in_center(SessionId::new(raw_id.to_owned()));
                } else {
                    if let Ok(mut layout) = self.ctx.layout.write() {
                        layout.active_memory_mut().right_open = true;
                    }
                    self.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
                    self.ctx.notify_ui(UiRefreshEvent::SessionChanged);
                }
            }
            JumpItemKind::Surface => {}
            JumpItemKind::Command | JumpItemKind::Symbol => {
                let uri = item.target_uri.as_str();
                if uri.contains("toggle_mode") || uri.contains("mode") {
                    self.ctx.toggle_mode();
                } else if uri.contains("theme") {
                    self.ctx.toggle_theme();
                } else if uri.contains("left") {
                    self.ctx.toggle_panel(PanelId::Left, window_width);
                } else if uri.contains("bottom") || uri.contains("terminal") {
                    self.ctx.toggle_panel(PanelId::Bottom, window_width);
                } else if uri.contains("right") || uri.contains("session") {
                    self.ctx.toggle_panel(PanelId::Right, window_width);
                } else if uri.contains("cloud") || uri.contains("host") {
                    self.ctx.open_cloud_hosts_tab();
                } else if uri.contains("multibuffer") || uri.contains("diff") {
                    self.ctx.open_diff_tab();
                }
            }
        }
        self.close_overlay(cx);
    }

    fn handle_key_down(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = ev.keystroke.key.as_str();
        match key {
            "escape" => {
                self.close_overlay(cx);
            }
            "up" => {
                if !self.results.is_empty() {
                    self.selected_index = if self.selected_index == 0 {
                        self.results.len() - 1
                    } else {
                        self.selected_index - 1
                    };
                    cx.notify();
                }
            }
            "down" => {
                if !self.results.is_empty() {
                    self.selected_index = (self.selected_index + 1) % self.results.len();
                    cx.notify();
                }
            }
            "enter" => {
                if let Some(item) = self.results.get(self.selected_index).cloned() {
                    self.activate_item(item, window, cx);
                }
            }
            "backspace" => {
                self.query.pop();
                self.update_results();
                cx.notify();
            }
            _ => {
                if !ev.keystroke.modifiers.platform
                    && !ev.keystroke.modifiers.control
                    && let Some(ch) = &ev.keystroke.key_char
                    && !ch.chars().any(char::is_control)
                {
                    self.query.push_str(ch);
                    self.update_results();
                    cx.notify();
                }
            }
        }
    }
}

fn kind_icon(kind: JumpItemKind) -> &'static str {
    match kind {
        JumpItemKind::File => icon::FILE_CODE,
        JumpItemKind::Workspace => icon::FOLDER,
        JumpItemKind::Host => icon::CLOUD,
        JumpItemKind::Terminal => icon::TERMINAL,
        JumpItemKind::Session => icon::SPARK,
        JumpItemKind::Command | JumpItemKind::Symbol | JumpItemKind::Surface => icon::SEARCH,
    }
}

impl Render for OmniJumpView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.open {
            return div().id("omnijump-hidden").into_any_element();
        }

        let theme = self.ctx.theme();
        let is_dark = self
            .ctx
            .layout
            .read()
            .map(|l| l.theme == ThemeKind::Dark)
            .unwrap_or(true);

        let quick_input_bg = if is_dark {
            ColorRgba::from_rgb(0x222222)
        } else {
            ColorRgba::from_rgb(0xF8F8F8)
        };
        let quick_input_border = if is_dark {
            ColorRgba::from_rgb(0x3C3C3C)
        } else {
            ColorRgba::from_rgb(0xCECECE)
        };

        let query_display = if self.query.is_empty() {
            "Search files, AI sessions, hosts (type '>' for commands)".to_owned()
        } else {
            self.query.clone()
        };

        let mut list = div()
            .id("omnijump-results-scroll")
            .max_h(px(360.0))
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .py(px(4.0));

        if self.results.is_empty() {
            list = list.child(
                div()
                    .px(px(12.0))
                    .py(px(10.0))
                    .text_size(px(13.0))
                    .text_color(rgba_color(theme.text_muted))
                    .child("No matching results"),
            );
        } else {
            for (idx, item) in self.results.iter().enumerate() {
                let selected = idx == self.selected_index;
                let item_clone = item.clone();
                let icon_color = if selected {
                    hsla_color(theme.list_active_selection_fg)
                } else {
                    hsla_color(theme.text_muted)
                };
                let title_color = if selected {
                    rgba_color(theme.list_active_selection_fg)
                } else {
                    rgba_color(theme.text_primary)
                };
                let subtitle_color = if selected {
                    rgba_color(theme.list_active_selection_fg)
                } else {
                    rgba_color(theme.text_muted)
                };

                let leading_icon: gpui::AnyElement = match item.kind {
                    JumpItemKind::Session => {
                        if let Some(&engine) = self.session_engines.get(&item.target_uri) {
                            color_svg_icon(engine_icon_path(engine, is_dark), 16.0)
                                .into_any_element()
                        } else {
                            codicon(icon::SPARK, 16.0, icon_color).into_any_element()
                        }
                    }
                    JumpItemKind::File => {
                        let (file_svg, file_col) = file_icon_spec(&item.title, is_dark);
                        codicon(file_svg, 15.0, hsla_color(file_col)).into_any_element()
                    }
                    other => codicon(kind_icon(other), 16.0, icon_color).into_any_element(),
                };

                list = list.child(
                    div()
                        .id(SharedString::from(format!("omnijump-row-{idx}")))
                        .cursor_pointer()
                        .h(px(26.0))
                        .px(px(10.0))
                        .mx(px(4.0))
                        .rounded(px(3.0))
                        .bg(if selected {
                            rgba_color(theme.list_active_selection_bg)
                        } else {
                            gpui::rgba(0x0000_0000)
                        })
                        .hover(|s| {
                            if selected {
                                s.bg(rgba_color(theme.list_active_selection_bg))
                            } else {
                                s.bg(rgba_color(theme.list_hover_bg))
                            }
                        })
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(10.0))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, window, cx| {
                                this.activate_item(item_clone.clone(), window, cx);
                            }),
                        )
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .overflow_hidden()
                                .child(leading_icon)
                                .child(
                                    div()
                                        .min_w_0()
                                        .flex_1()
                                        .text_size(px(13.0))
                                        .text_color(title_color)
                                        .overflow_hidden()
                                        .child(SharedString::from(item.title.clone())),
                                ),
                        )
                        .child(
                            div()
                                .max_w(px(240.0))
                                .flex_shrink_0()
                                .text_size(px(11.0))
                                .text_color(subtitle_color)
                                .overflow_hidden()
                                .child(SharedString::from(
                                    item.subtitle.clone().unwrap_or_default(),
                                )),
                        ),
                );
            }
        }

        div()
            .id("omnijump-backdrop")
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .font(ui_font())
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .flex()
            .justify_center()
            .items_start()
            .pt(px(38.0))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, _window, cx| {
                    this.close_overlay(cx);
                }),
            )
            .child(
                div()
                    .id("omnijump-dialog")
                    .w(px(600.0))
                    .max_h(px(420.0))
                    .rounded(px(6.0))
                    .bg(rgba_color(quick_input_bg))
                    .border_1()
                    .border_color(rgba_color(quick_input_border))
                    .flex()
                    .flex_col()
                    .overflow_hidden()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|_this, _ev, _window, cx| {
                            cx.stop_propagation();
                        }),
                    )
                    .child(
                        div()
                            .p(px(6.0))
                            .border_b_1()
                            .border_color(rgba_color(theme.border_subtle))
                            .child(
                                div()
                                    .h(px(26.0))
                                    .px(px(8.0))
                                    .rounded(px(2.0))
                                    .bg(rgba_color(theme.input_bg))
                                    .border_1()
                                    .border_color(rgba_color(theme.border_focus))
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .child(codicon(
                                        icon::SEARCH,
                                        14.0,
                                        hsla_color(theme.text_muted),
                                    ))
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .text_size(px(13.0))
                                            .text_color(if self.query.is_empty() {
                                                rgba_color(theme.input_placeholder)
                                            } else {
                                                rgba_color(theme.text_primary)
                                            })
                                            .overflow_hidden()
                                            .child(SharedString::from(query_display)),
                                    ),
                            ),
                    )
                    .child(list),
            )
            .into_any_element()
    }
}
