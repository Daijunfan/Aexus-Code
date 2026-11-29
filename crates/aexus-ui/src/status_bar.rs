//! 22px Global VS Code Modern Status Bar spanning the full bottom width of the window.
//!
//! Left: Remote/Local host indicator + Git branch.
//! Right: `Ln X, Col Y` (when a code document is active), `Spaces: 4`, encoding, EOL, language,
//! or `AI Session` when a center AI session tab is active.

use aexus_contract::CenterViewKind;
use aexus_design::ColorRgba;
use aexus_design::geometry::STATUS_STRIP_HEIGHT_PX;
use gpui::prelude::*;
use gpui::{Context, MouseButton, SharedString, Window, div, px};

use crate::assets::{codicon, icon};
use crate::context::WorkbenchContext;
use crate::theme::{hsla_color, rgba_color, ui_font};

pub struct StatusBarView {
    ctx: WorkbenchContext,
}

impl StatusBarView {
    pub fn new(ctx: WorkbenchContext, _cx: &mut Context<Self>) -> Self {
        Self { ctx }
    }
}

impl Render for StatusBarView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let cursor = self
            .ctx
            .cursor_status
            .read()
            .map(|s| s.clone())
            .unwrap_or_default();
        let active_host_id = self
            .ctx
            .active_host
            .read()
            .map(|h| h.clone())
            .unwrap_or_default();
        let is_remote = !active_host_id.is_local();
        let host_label = if is_remote {
            self.ctx
                .remote
                .get_host(&active_host_id)
                .map(|h| {
                    if !h.alias.is_empty() {
                        h.alias
                    } else if !h.name.is_empty() {
                        h.name
                    } else {
                        h.hostname
                    }
                })
                .unwrap_or_else(|| active_host_id.0.clone())
        } else {
            "Local".to_owned()
        };

        let active_center_view = self
            .ctx
            .layout
            .read()
            .map(|l| l.active_memory().active_center_view.clone())
            .unwrap_or(CenterViewKind::Editor);
        let is_editor_active = matches!(active_center_view, CenterViewKind::Editor);
        let is_session_active = matches!(active_center_view, CenterViewKind::Session { .. });
        let has_open_doc = is_editor_active && self.ctx.docs.active_document().is_some();

        let white = ColorRgba::from_rgb(0xFFFFFF);

        // Left: Remote/Local host pill + Git branch
        let host_item = if is_remote {
            div()
                .id("status-bar-host")
                .cursor_pointer()
                .h_full()
                .px(px(10.0))
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(5.0))
                .bg(rgba_color(theme.status_bar_remote_bg))
                .text_color(rgba_color(white))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _ev, _window, cx| {
                        this.ctx.open_cloud_hosts_tab();
                        cx.notify();
                    }),
                )
                .child(codicon(icon::SERVER, 12.0, hsla_color(white)))
                .child(SharedString::from(format!("SSH: {host_label}")))
        } else {
            div()
                .id("status-bar-host")
                .cursor_pointer()
                .h_full()
                .px(px(8.0))
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(4.0))
                .text_color(rgba_color(theme.status_bar_fg))
                .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _ev, _window, cx| {
                        this.ctx.open_cloud_hosts_tab();
                        cx.notify();
                    }),
                )
                .child(codicon(icon::SERVER, 12.0, hsla_color(theme.status_bar_fg)))
                .child("Local")
        };

        let mut left_zone = div()
            .h_full()
            .min_w_0()
            .overflow_hidden()
            .flex()
            .items_center()
            .gap(px(2.0))
            .child(host_item);

        if !cursor.git_branch.is_empty() {
            left_zone = left_zone.child(
                div()
                    .id("status-bar-git-branch")
                    .cursor_pointer()
                    .h_full()
                    .px(px(6.0))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .text_color(rgba_color(theme.status_bar_fg))
                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.ctx.open_diff_tab();
                            cx.notify();
                        }),
                    )
                    .child(codicon(
                        icon::GIT_BRANCH,
                        12.0,
                        hsla_color(theme.status_bar_fg),
                    ))
                    .child(SharedString::from(cursor.git_branch.clone())),
            );
        }

        // Right: Cursor position & buffer metadata (or AI Session badge)
        let mut right_zone = div()
            .h_full()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(2.0))
            .pr(px(8.0));

        if has_open_doc {
            right_zone = right_zone
                .child(status_item(
                    "status-ln-col",
                    format!("Ln {}, Col {}", cursor.line, cursor.col),
                    theme.status_bar_fg,
                    theme.list_hover_bg,
                ))
                .child(status_item(
                    "status-spaces",
                    "Spaces: 4".to_owned(),
                    theme.status_bar_fg,
                    theme.list_hover_bg,
                ))
                .child(status_item(
                    "status-encoding",
                    cursor.encoding.clone(),
                    theme.status_bar_fg,
                    theme.list_hover_bg,
                ))
                .child(status_item(
                    "status-eol",
                    cursor.eol.clone(),
                    theme.status_bar_fg,
                    theme.list_hover_bg,
                ))
                .child(status_item(
                    "status-language",
                    cursor.language.clone(),
                    theme.status_bar_fg,
                    theme.list_hover_bg,
                ));
        } else if is_session_active {
            right_zone = right_zone.child(status_item(
                "status-session-active",
                "AI Session".to_owned(),
                theme.status_bar_fg,
                theme.list_hover_bg,
            ));
        }

        div()
            .id("aexus-status-bar")
            .font(ui_font())
            .w_full()
            .h(px(STATUS_STRIP_HEIGHT_PX))
            .flex_shrink_0()
            .overflow_hidden()
            .flex()
            .items_center()
            .justify_between()
            .bg(rgba_color(theme.status_bar_bg))
            .border_t_1()
            .border_color(rgba_color(theme.border_subtle))
            .text_size(px(12.0))
            .text_color(rgba_color(theme.status_bar_fg))
            .child(left_zone)
            .child(right_zone)
    }
}

fn status_item(
    id: &'static str,
    label: String,
    fg: ColorRgba,
    hover_bg: ColorRgba,
) -> impl IntoElement {
    div()
        .id(id)
        .h_full()
        .px(px(6.0))
        .flex_shrink_0()
        .flex()
        .items_center()
        .text_color(rgba_color(fg))
        .hover(move |s| s.bg(rgba_color(hover_bg)))
        .child(SharedString::from(label))
}
