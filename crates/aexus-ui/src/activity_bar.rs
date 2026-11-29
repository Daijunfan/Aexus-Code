//! 48px VS Code Modern Activity Bar (shown in IDE mode only).
//!
//! Strictly contains ONLY the 4 real implemented views:
//! 1. Explorer (`files`)
//! 2. Search (`search`)
//! 3. Source Control / Diff (`git-compare`) with `#0078D4` modified-files count badge
//! 4. Cloud Hosts (`cloud`)

use aexus_contract::{CenterViewKind, DiffScope, PanelId};
use aexus_design::ColorRgba;
use aexus_design::geometry::ACTIVITY_BAR_WIDTH_PX;
use aexus_review::collect_git_diff;
use gpui::prelude::*;
use gpui::{Context, MouseButton, SharedString, Window, div, px};

use crate::assets::{codicon, icon};
use crate::context::{IdeActivityView, WorkbenchContext};
use crate::theme::{hsla_color, rgba_color};

const BADGE_BLUE: u32 = 0x0078D4;

pub struct ActivityBarView {
    ctx: WorkbenchContext,
    scm_change_count: usize,
}

impl ActivityBarView {
    pub fn new(ctx: WorkbenchContext, _cx: &mut Context<Self>) -> Self {
        let mut view = Self {
            ctx,
            scm_change_count: 0,
        };
        view.refresh_scm_badge();
        view
    }

    /// Recomputes the Source Control modified-file count badge for the active workspace.
    pub fn refresh_scm_badge(&mut self) {
        let Some(ws) = self.ctx.current_workspace() else {
            self.scm_change_count = 0;
            return;
        };
        if ws.root.is_local() {
            self.scm_change_count = collect_git_diff(&ws.root.path, DiffScope::All)
                .map(|v| v.len())
                .unwrap_or(0);
        } else {
            self.scm_change_count = 0;
        }
    }

    fn select_sidebar_activity(
        &self,
        view: IdeActivityView,
        window_width: f32,
        cx: &mut Context<Self>,
    ) {
        let current_activity = self
            .ctx
            .active_activity
            .read()
            .map(|a| *a)
            .unwrap_or(IdeActivityView::Explorer);
        let left_open = self
            .ctx
            .layout
            .read()
            .map(|l| l.active_memory().left_open)
            .unwrap_or(true);

        if current_activity == view && left_open {
            // VS Code behavior: clicking the active Activity Bar icon collapses the Primary Side Bar.
            self.ctx.toggle_panel(PanelId::Left, window_width);
        } else {
            self.ctx.set_activity_view(view);
            if !left_open {
                self.ctx.toggle_panel(PanelId::Left, window_width);
            }
        }
        cx.notify();
    }
}

impl Render for ActivityBarView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let layout = self
            .ctx
            .layout
            .read()
            .map(|l| l.clone())
            .unwrap_or_default();
        let mem = layout.active_memory();
        let active_activity = self
            .ctx
            .active_activity
            .read()
            .map(|a| *a)
            .unwrap_or(IdeActivityView::Explorer);
        let window_width: f32 = window.bounds().size.width.into();

        let explorer_active = mem.left_open && active_activity == IdeActivityView::Explorer;
        let search_active = mem.left_open && active_activity == IdeActivityView::Search;
        let scm_active = mem.left_open && active_activity == IdeActivityView::SourceControl;
        let cloud_active = matches!(mem.active_center_view, CenterViewKind::CloudHosts);

        div()
            .id("aexus-activity-bar")
            .w(px(ACTIVITY_BAR_WIDTH_PX))
            .h_full()
            .flex_shrink_0()
            .overflow_hidden()
            .flex()
            .flex_col()
            .items_center()
            .bg(rgba_color(theme.activity_bar_bg))
            .border_r_1()
            .border_color(rgba_color(theme.border_subtle))
            .child(self.activity_item(
                "activity-explorer",
                icon::FILES,
                explorer_active,
                None,
                cx.listener(move |this, _ev, _window, cx| {
                    this.select_sidebar_activity(IdeActivityView::Explorer, window_width, cx);
                }),
            ))
            .child(self.activity_item(
                "activity-search",
                icon::SEARCH,
                search_active,
                None,
                cx.listener(move |this, _ev, _window, cx| {
                    this.select_sidebar_activity(IdeActivityView::Search, window_width, cx);
                }),
            ))
            .child(self.activity_item(
                "activity-scm",
                icon::GIT_COMPARE,
                scm_active,
                (self.scm_change_count > 0).then_some(self.scm_change_count),
                cx.listener(move |this, _ev, _window, cx| {
                    this.select_sidebar_activity(IdeActivityView::SourceControl, window_width, cx);
                }),
            ))
            .child(self.activity_item(
                "activity-cloud-hosts",
                icon::CLOUD,
                cloud_active,
                None,
                cx.listener(|this, _ev, _window, cx| {
                    this.ctx.open_cloud_hosts_tab();
                    cx.notify();
                }),
            ))
    }
}

impl ActivityBarView {
    fn activity_item(
        &self,
        id: &'static str,
        icon_path: &'static str,
        active: bool,
        badge_count: Option<usize>,
        on_click: impl Fn(&gpui::MouseDownEvent, &mut Window, &mut gpui::App) + 'static,
    ) -> impl IntoElement {
        let theme = self.ctx.theme();
        let icon_color = if active {
            hsla_color(theme.activity_bar_fg)
        } else {
            hsla_color(theme.activity_bar_inactive_fg)
        };

        let mut item = div()
            .id(id)
            .relative()
            .cursor_pointer()
            .w(px(ACTIVITY_BAR_WIDTH_PX))
            .h(px(ACTIVITY_BAR_WIDTH_PX))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .hover(|s| s.text_color(rgba_color(theme.activity_bar_fg)))
            .on_mouse_down(MouseButton::Left, on_click)
            .child(codicon(icon_path, 22.0, icon_color));

        if active {
            item = item.child(
                div()
                    .absolute()
                    .left_0()
                    .top_0()
                    .w(px(2.0))
                    .h_full()
                    .bg(rgba_color(theme.activity_bar_active_border)),
            );
        }

        if let Some(count) = badge_count {
            let label = if count > 99 {
                "99+".to_owned()
            } else {
                count.to_string()
            };
            item = item.child(
                div()
                    .absolute()
                    .right(px(6.0))
                    .bottom(px(7.0))
                    .min_w(px(16.0))
                    .h(px(16.0))
                    .px(px(4.0))
                    .rounded(px(8.0))
                    .bg(rgba_color(ColorRgba::from_rgb(BADGE_BLUE)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(px(9.5))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(gpui::rgb(0xFFFFFF))
                    .child(SharedString::from(label)),
            );
        }

        item
    }
}
