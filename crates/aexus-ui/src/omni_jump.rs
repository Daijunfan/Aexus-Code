//! OmniJump (`⌥⌘J` / `⌘P`) fuzzy search modal overlay.
//!
//! Powered by `aexus_fs::OmniJumpIndex` across workspace files, open tabs, cloud hosts,
//! AI sessions, terminals, and built-in app commands.

use std::path::PathBuf;

use aexus_contract::{CenterViewKind, JumpItem, JumpItemKind, PanelId, ResourceId};
use aexus_design::{Radii, Spacing, TypeScale};
use aexus_fs::{OmniJumpIndex, resource_to_local_path};
use gpui::prelude::*;
use gpui::{
    Context, EventEmitter, FocusHandle, Focusable, KeyDownEvent, MouseButton, SharedString, Window,
    div, px,
};

use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{mono_font, rgba_color, ui_font};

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
        window.focus(&self.focus_handle);
        cx.notify();
    }

    pub fn close_overlay(&mut self, cx: &mut Context<Self>) {
        self.open = false;
        self.query.clear();
        cx.emit(OmniJumpEvent::Dismissed);
        cx.notify();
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

        // Add currently open editor tabs as high-priority custom items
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
        self.results = self.index.query(&self.query, 24);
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
                    self.ctx.notify_ui(UiRefreshEvent::WorkspaceChanged);
                }
            }
            JumpItemKind::Host => {
                self.ctx.set_center_view(CenterViewKind::CloudHosts);
                self.ctx.notify_ui(UiRefreshEvent::OpenCloudHostsView);
            }
            JumpItemKind::Terminal => {
                if let Ok(mut layout) = self.ctx.layout.write() {
                    layout.active_memory_mut().bottom_open = true;
                }
                self.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
                self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
            }
            JumpItemKind::Session => {
                if let Ok(mut layout) = self.ctx.layout.write() {
                    layout.active_memory_mut().right_open = true;
                }
                self.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
                self.ctx.notify_ui(UiRefreshEvent::SessionChanged);
            }
            JumpItemKind::Surface => {
                let sid = aexus_contract::SurfaceId::new(
                    item.target_uri
                        .trim_start_matches("aexus-surface://"),
                );
                if let Ok(mut host) = self.ctx.surfaces.lock() {
                    let _ = host.mount(&sid);
                }
                self.ctx
                    .set_center_view(CenterViewKind::Surface { surface_id: sid });
                self.ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
            }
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
                    self.ctx.set_center_view(CenterViewKind::CloudHosts);
                    self.ctx.notify_ui(UiRefreshEvent::OpenCloudHostsView);
                } else if uri.contains("multibuffer") || uri.contains("diff") {
                    self.ctx.set_center_view(CenterViewKind::Multibuffer);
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

fn kind_badge(kind: JumpItemKind) -> &'static str {
    match kind {
        JumpItemKind::File => "FILE",
        JumpItemKind::Workspace => "WS",
        JumpItemKind::Host => "HOST",
        JumpItemKind::Terminal => "TERM",
        JumpItemKind::Session => "AI",
        JumpItemKind::Surface => "SURF",
        JumpItemKind::Command => "CMD",
        JumpItemKind::Symbol => "SYM",
    }
}

impl Render for OmniJumpView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.open {
            return div().id("omnijump-hidden").into_any_element();
        }

        let theme = self.ctx.theme();

        let query_display = if self.query.is_empty() {
            "Jump to file, host, session, or `>` command...".to_owned()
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
                    .px(px(14.0))
                    .py(px(16.0))
                    .text_size(px(TypeScale::TEXT_SM))
                    .text_color(rgba_color(theme.text_muted))
                    .child("No matching items."),
            );
        } else {
            for (idx, item) in self.results.iter().enumerate() {
                let selected = idx == self.selected_index;
                let item_clone = item.clone();
                list = list.child(
                    div()
                        .id(SharedString::from(format!("omnijump-row-{idx}")))
                        .cursor_pointer()
                        .px(px(12.0))
                        .py(px(7.0))
                        .bg(if selected {
                            rgba_color(theme.selection_bg)
                        } else {
                            gpui::rgba(0x0000_0000)
                        })
                        .hover(|s| s.bg(rgba_color(theme.hover_bg)))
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
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .overflow_hidden()
                                .child(
                                    div()
                                        .px(px(5.0))
                                        .py(px(1.0))
                                        .rounded(px(Radii::XS))
                                        .bg(rgba_color(theme.surface_2))
                                        .text_size(px(TypeScale::TEXT_2XS))
                                        .text_color(rgba_color(theme.accent))
                                        .child(kind_badge(item.kind)),
                                )
                                .child(
                                    div()
                                        .text_size(px(TypeScale::TEXT_SM))
                                        .text_color(rgba_color(theme.text_strong))
                                        .child(SharedString::from(item.title.clone())),
                                ),
                        )
                        .child(
                            div()
                                .text_size(px(TypeScale::TEXT_XS))
                                .text_color(rgba_color(theme.text_muted))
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
            .bg(gpui::rgba(0x0000_0077))
            .flex()
            .justify_center()
            .pt(px(64.0))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, _window, cx| {
                    this.close_overlay(cx);
                }),
            )
            .child(
                div()
                    .id("omnijump-dialog")
                    .w(px(580.0))
                    .max_h(px(440.0))
                    .rounded(px(Radii::XL))
                    .bg(rgba_color(theme.surface_4))
                    .border_1()
                    .border_color(rgba_color(theme.border_active))
                    .flex()
                    .flex_col()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|_this, _ev, _window, cx| {
                            cx.stop_propagation();
                        }),
                    )
                    .child(
                        div()
                            .px(px(14.0))
                            .py(px(10.0))
                            .border_b_1()
                            .border_color(rgba_color(theme.border_subtle))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .font(mono_font())
                                    .text_size(px(TypeScale::TEXT_MD))
                                    .text_color(if self.query.is_empty() {
                                        rgba_color(theme.input_placeholder)
                                    } else {
                                        rgba_color(theme.text_strong)
                                    })
                                    .child(SharedString::from(query_display)),
                            )
                            .child(
                                div()
                                    .px(px(Spacing::SM))
                                    .py(px(2.0))
                                    .rounded(px(Radii::XS))
                                    .bg(rgba_color(theme.surface_sunken))
                                    .text_size(px(TypeScale::TEXT_2XS))
                                    .text_color(rgba_color(theme.text_muted))
                                    .child("ESC"),
                            ),
                    )
                    .child(list),
            )
            .into_any_element()
    }
}
