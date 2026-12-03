//! Connection feedback and keyboard-navigable catalog menus.

use std::rc::Rc;

use aexus_design::{Radii, ThemeTokens};
use gpui::prelude::*;
use gpui::{AnyElement, Context, MouseButton, Window, div, px};

use super::CloudHostsView;
use super::host_card::elided_label;
use super::model::{BannerKind, OsFilter, SortOrder, StatusFilter};
use super::toolbar::ToolbarMenu;
use crate::assets::{codicon, icon};
use crate::components::{ContextMenuItem, ContextMenuSpec};
use crate::theme::{
    ICON_BADGE_PX, ICON_ROW_PX, hsla_color, rgba_color, sp, sp_px, zoom_from_window,
};

impl CloudHostsView {
    pub(crate) fn render_status_banner(
        &self,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let banner = self.banner.as_ref()?;
        let (icon_path, accent) = match banner.kind {
            BannerKind::Success => (icon::CHECK, theme.status_idle),
            BannerKind::Error => (icon::ERROR, theme.status_error),
            BannerKind::Info => (icon::INFO, theme.accent),
        };
        Some(
            div()
                .flex_shrink_0()
                .w_full()
                .px(sp(12.0))
                .py(sp(6.0))
                .bg(rgba_color(theme.sidebar_bg))
                .border_b_1()
                .border_color(rgba_color(theme.border_subtle))
                .flex()
                .items_center()
                .justify_between()
                .gap(sp(8.0))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .flex()
                        .items_center()
                        .gap(sp(6.0))
                        .child(codicon(icon_path, ICON_ROW_PX, hsla_color(accent)))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .overflow_hidden()
                                .text_size(sp(12.0))
                                .text_color(rgba_color(theme.text_primary))
                                .child(elided_label(banner.message.clone(), 17.0)),
                        ),
                )
                .child(
                    div()
                        .id("cloud-hosts-banner-dismiss")
                        .cursor_pointer()
                        .w(sp(20.0))
                        .h(sp(20.0))
                        .rounded(px(Radii::SM))
                        .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                        .flex()
                        .items_center()
                        .justify_center()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _ev, _w, cx| {
                                this.banner = None;
                                cx.notify();
                            }),
                        )
                        .child(codicon(
                            icon::CLOSE,
                            ICON_BADGE_PX,
                            hsla_color(theme.text_muted),
                        )),
                )
                .into_any_element(),
        )
    }

    pub(crate) fn render_toolbar_menu(
        &self,
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let (menu, anchor) = self.toolbar_menu?;
        let (ox, oy) = self
            .root_origin
            .lock()
            .map(|origin| *origin)
            .unwrap_or_default();
        let (id, width) = match menu {
            ToolbarMenu::Filter => ("cloud-hosts-filter-menu", 190.0),
            ToolbarMenu::Sort => ("cloud-hosts-sort-menu", 152.0),
        };
        let zoom = zoom_from_window(window);
        let x = f32::from(anchor.x - sp_px(width, zoom)) - ox;
        let y = f32::from(anchor.y) - oy;
        let mut spec = ContextMenuSpec::new(
            id,
            x.max(6.0),
            y,
            cx.listener(|this, _, _, cx| {
                this.toolbar_menu = None;
                cx.notify();
            }),
        )
        .min_width(width)
        .max_width(Some(width))
        .restore_focus(Some(self.focus_handle.clone()));

        match menu {
            ToolbarMenu::Filter => {
                spec = spec.header("Operating system");
                for os in OsFilter::ALL {
                    spec = spec.item(ContextMenuItem::Action {
                        id: format!("os-filter-{os:?}").into(),
                        label: os.label().into(),
                        icon: (self.os_filter == os).then_some(icon::CHECK),
                        shortcut: None,
                        disabled: false,
                        on_click: Rc::new(cx.listener(move |this, _, _, cx| {
                            this.os_filter = os;
                            this.toolbar_menu = None;
                            this.refresh_visible_hosts(cx);
                        })),
                    });
                }
                spec = spec.separator().header("Connection status");
                for status in StatusFilter::ALL {
                    spec = spec.item(ContextMenuItem::Action {
                        id: format!("status-filter-{status:?}").into(),
                        label: status.label().into(),
                        icon: (self.status_filter == status).then_some(icon::CHECK),
                        shortcut: None,
                        disabled: false,
                        on_click: Rc::new(cx.listener(move |this, _, _, cx| {
                            this.status_filter = status;
                            this.toolbar_menu = None;
                            this.refresh_visible_hosts(cx);
                        })),
                    });
                }
            }
            ToolbarMenu::Sort => {
                for order in SortOrder::ALL {
                    spec = spec.item(ContextMenuItem::Action {
                        id: format!("sort-opt-{order:?}").into(),
                        label: order.label().into(),
                        icon: (self.sort_order == order).then_some(icon::CHECK),
                        shortcut: None,
                        disabled: false,
                        on_click: Rc::new(cx.listener(move |this, _, _, cx| {
                            this.sort_order = order;
                            this.toolbar_menu = None;
                            this.persist_sort_order();
                            this.refresh_visible_hosts(cx);
                        })),
                    });
                }
            }
        }

        Some(self.render_catalog_menu(spec, theme, window, cx))
    }
}
