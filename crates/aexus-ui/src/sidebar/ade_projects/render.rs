//! ADE Left Sidebar container renderer:
//! - Single crisp `35px` borderless `PROJECTS` header (`pl(20px)`, `11px`, `FontWeight::NORMAL`)
//!   with native VS Code monochrome `+` (`ade-add-project-btn`) + `⋯` icon buttons
//! - Clean empty state CTA (`[+ Add Local Project]` + `[+ Add Remote SSH Project]`)
//! - Variable-height virtualized `gpui::list` delegating rows to `rows::render_ade_item`.

use std::sync::Arc;

use aexus_design::ColorRgba;
use aexus_design::geometry::SIDEBAR_HEADER_HEIGHT;
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, FontWeight, MouseButton, MouseDownEvent, Window, div, list, px, rgb,
};

use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::components::scrollbar::render_scrollbar_for_list;
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::{
    AddProjectMenuState, SidebarContextMenu, SidebarMenuTarget, bounds_canvas, live_icon_button,
};
use crate::state::FocusTarget;
use crate::theme::{
    ICON_BADGE_PX, ICON_ROW_PX, ICON_TOOLBAR_PX, hsla_color, rgba_color, sp, ui_font,
};

impl SidebarView {
    pub(crate) fn render_ade_projects(
        &mut self,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let project_count = self.ctx.workspaces().len();
        let suppress_tips = self.suppress_tooltips();
        let ctx_add_tip = Arc::clone(&self.ctx);
        let hover_bg = rgba_color(t.toolbar_hover_bg);
        let active_bg = rgba_color(t.toolbar_active_bg);

        let add_project_btn = div()
            .id("ade-add-project-btn")
            .debug_selector(|| "ade-add-project-btn".to_owned())
            .relative()
            .size(sp(22.0))
            .rounded(px(4.0))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .hover(move |s| s.bg(hover_bg))
            .active(move |s| s.bg(active_bg))
            .when(!suppress_tips, move |el| {
                el.tooltip(chrome_tooltip_live(
                    "Add Project (Local Folder or Remote SSH)",
                    Some(if cfg!(target_os = "macos") { "⇧⌘A".into() } else { "Ctrl+Shift+A".into() }),
                    ctx_add_tip,
                ))
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    if ev.modifiers.shift {
                        this.add_project_menu = None;
                        this.trigger_add_project_local(window, cx);
                    } else if this.add_project_menu.is_some() {
                        this.add_project_menu = None;
                        cx.notify();
                    } else {
                        this.context_menu = None;
                        this.engine_picker_popover = None;
                        this.add_project_menu = Some(AddProjectMenuState {
                            anchor_y: SIDEBAR_HEADER_HEIGHT + 2.0,
                        });
                        window.focus(&this.focus_handle);
                        this.ctx.set_focused_target(FocusTarget::LeftSidebar);
                        cx.notify();
                    }
                }),
            )
            .child(codicon(icon::ADD, ICON_TOOLBAR_PX, hsla_color(t.text_primary)))
            .child(bounds_canvas(self.ctx.bounds_registry.clone(), "ade-add-project-btn"));

        let more_btn = div()
            .relative()
            .child(live_icon_button(
                "ade-projects-more-btn",
                icon::ELLIPSIS,
                ICON_TOOLBAR_PX,
                22.0,
                t.text_primary,
                "More Project & Session Actions...",
                None,
                &t,
                &self.ctx,
                suppress_tips,
                cx.listener(|this, _, _, cx| {
                    this.add_project_menu = None;
                    this.context_menu = Some(SidebarContextMenu {
                        anchor_x: (this.sidebar_width_px - 20.0).max(16.0),
                        anchor_y: SIDEBAR_HEADER_HEIGHT + 2.0,
                        target: SidebarMenuTarget::AdeHeaderMore,
                    });
                    cx.notify();
                }),
            ))
            .child(bounds_canvas(self.ctx.bounds_registry.clone(), "ade-projects-more-btn"));

        let header = div()
            .id("ade-projects-header")
            .w_full()
            .h(sp(SIDEBAR_HEADER_HEIGHT))
            .pl(sp(10.0))
            .pr(sp(8.0))
            .flex_shrink_0()
            .overflow_hidden()
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(6.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(sp(11.0))
                    .font_weight(FontWeight::NORMAL)
                    .text_color(rgba_color(t.text_primary))
                    .child("PROJECTS"),
            )
            .child(div().flex_shrink_0().flex().items_center().gap(sp(2.0)).child(add_project_btn).child(more_btn));

        let filter_bar = div()
            .w_full()
            .px(sp(8.0))
            .py(sp(5.0))
            .flex_shrink_0()
            .child(self.ade.filter_input.clone());

        let main_body: AnyElement = if project_count == 0 && self.ade.flat_items.is_empty() {
            self.render_ade_empty_state(cx)
        } else if self.ade.flat_items.is_empty() {
            div().flex_1().w_full().px(sp(12.0)).flex().items_center().justify_center()
                .child(div().text_size(sp(12.5)).text_color(rgba_color(t.text_muted))
                    .child("No matching projects or sessions."))
                .into_any_element()
        } else {
            let entity = cx.entity().clone();
            let list_el = list(self.ade.list_state.clone(), move |ix, window, cx| {
                entity.update(cx, |this, cx| this.render_ade_item(ix, window, cx))
            })
            .size_full()
            .flex_1()
            .min_h_0();

            let list_wrap = div()
                .relative()
                .min_h_0()
                .flex_1()
                .w_full()
                .flex()
                .flex_col()
                .overflow_hidden()
                .child(list_el)
                .child(render_scrollbar_for_list(t, &self.ade.list_state));

            let wrap = div()
                .id("ade-projects-tree")
                .relative()
                .min_h_0()
                .flex_1()
                .w_full()
                .flex()
                .flex_col()
                .overflow_hidden();

            wrap.child(list_wrap)
                .child(bounds_canvas(self.ctx.bounds_registry.clone(), "ade-projects-tree"))
                .into_any_element()
        };

        div()
            .id("ade-projects-view")
            .w_full()
            .h_full()
            .bg(rgba_color(t.sidebar_bg))
            .font(ui_font())
            .flex()
            .flex_col()
            .overflow_hidden()
            .child(header)
            .child(filter_bar)
            .when_some(self.ade.status_banner.clone(), |el, (msg, is_err)| {
                el.child(
                    div()
                        .px(sp(10.0))
                        .py(sp(3.0))
                        .text_size(sp(11.0))
                        .text_color(rgba_color(if is_err { t.status_error } else { t.status_idle }))
                        .child(msg),
                )
            })
            .child(main_body)
            .into_any_element()
    }

    fn render_ade_empty_state(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let t = self.ctx.theme();
        div()
            .id("ade-projects-empty")
            .flex_1()
            .w_full()
            .px(sp(16.0))
            .py(sp(28.0))
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(sp(10.0))
            .child(div().text_size(sp(12.5)).font_weight(FontWeight::MEDIUM).text_color(rgba_color(t.text_strong)).child("No projects added yet"))
            .child(div().text_size(sp(11.5)).text_color(rgba_color(t.text_muted)).child("Add a local folder or remote SSH project, then add or start coding agent sessions inside it."))
            .child(
                div()
                    .id("ade-empty-add-local-btn")
                    .debug_selector(|| "ade-empty-add-local-btn".to_owned())
                    .relative()
                    .w_full()
                    .h(sp(28.0))
                    .px(sp(12.0))
                    .rounded(px(4.0))
                    .bg(rgba_color(t.button_bg))
                    .hover(|s| s.bg(rgba_color(t.button_hover_bg)))
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .justify_center()
                    .gap(sp(6.0))
                    .text_size(sp(12.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(0xFFFFFF))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _, window, cx| this.trigger_add_project_local(window, cx)))
                    .child(codicon(icon::ADD, ICON_BADGE_PX, rgb(0xFFFFFF)))
                    .child("Add Local Project")
                    .child(bounds_canvas(self.ctx.bounds_registry.clone(), "ade-empty-add-local-btn")),
            )
            .child(
                div()
                    .id("ade-empty-add-remote-btn")
                    .debug_selector(|| "ade-empty-add-remote-btn".to_owned())
                    .relative()
                    .w_full()
                    .h(sp(28.0))
                    .px(sp(12.0))
                    .rounded(px(4.0))
                    .bg(rgba_color(if t.button_sec_bg.a() == 0 {
                        ColorRgba::from_rgb(0x313131)
                    } else {
                        t.button_sec_bg
                    }))
                    .border_1()
                    .border_color(rgba_color(t.border_subtle))
                    .hover(move |s| {
                        s.bg(rgba_color(if t.appearance.is_dark() {
                            ColorRgba::from_rgb(0x3C3C3C)
                        } else {
                            ColorRgba::from_rgb(0xCCCCCC)
                        }))
                    })
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .justify_center()
                    .gap(sp(6.0))
                    .text_size(sp(12.0))
                    .text_color(rgba_color(t.text_primary))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _, window, cx| this.trigger_add_project_remote(window, cx)))
                    .child(codicon(icon::CLOUD, ICON_ROW_PX, hsla_color(t.text_muted)))
                    .child("Add Remote SSH Project")
                    .child(bounds_canvas(self.ctx.bounds_registry.clone(), "ade-empty-add-remote-btn")),
            )
            .into_any_element()
    }
}
