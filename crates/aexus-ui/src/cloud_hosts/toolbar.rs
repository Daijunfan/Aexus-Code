//! Header actions, search, and display controls for the SSH host catalog.

use std::cell::Cell;
use std::rc::Rc;

use aexus_design::{ColorRgba, Radii, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, Div, FontWeight, MouseButton, SharedString, Stateful, canvas, div, point,
    px,
};

use super::CloudHostsView;
use super::host_card::elided_label;
use super::model::{FleetKpis, OsFilter, SortOrder, StatusFilter, ViewMode};
use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::chrome::bounds_probe;
use crate::theme::{ICON_ROW_PX, hsla_color, rgba_color, sp, sp_px, zoom_from_window};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ToolbarMenu {
    Filter,
    Sort,
}

impl CloudHostsView {
    pub(crate) fn render_header(
        &self,
        visible: usize,
        kpis: &FleetKpis,
        logical_width: f32,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let mut counts = vec![match (visible, kpis.total) {
            (1, 1) => "1 host".to_owned(),
            (visible, total) if visible != total => format!("{visible} of {total} hosts"),
            (_, total) => format!("{total} hosts"),
        }];
        if visible == kpis.total {
            for (count, label) in [
                (kpis.online, "online"),
                (kpis.offline, "offline"),
                (kpis.probing, "checking"),
            ] {
                if count > 0 {
                    counts.push(format!("{count} {label}"));
                }
            }
        }
        let summary = counts.join(" · ");
        if kpis.ssh_config_count > 0 {
            counts.push(format!("{} from SSH config", kpis.ssh_config_count));
        }
        if let (Some(avg), Some(p95)) = (kpis.avg_latency_ms, kpis.p95_latency_ms) {
            counts.push(format!("Latency {avg} ms avg, {p95} ms p95"));
        }

        let white = ColorRgba::from_rgb(0xFFFFFF);
        div()
            .id("cloud-hosts-header")
            .flex_shrink_0()
            .w_full()
            .px(sp(12.0))
            .py(sp(8.0))
            .flex()
            .items_center()
            .gap(sp(8.0))
            .child(
                div()
                    .id("cloud-hosts-count")
                    .min_w_0()
                    .flex_1()
                    .overflow_hidden()
                    .text_size(sp(12.0))
                    .text_color(rgba_color(theme.text_secondary))
                    .when(!self.tooltips_suppressed(), |el| {
                        el.tooltip(chrome_tooltip_live(
                            counts.join(" · "),
                            None,
                            self.ctx.clone(),
                        ))
                    })
                    .when(kpis.total > 0, |el| el.child(elided_label(summary, 17.0))),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(sp(3.0))
                    .child(
                        self.toolbar_button(
                            "cloud-hosts-open-all-grid-btn",
                            icon::GRID_VIEW,
                            None,
                            "Open all hosts in Terminal Grid",
                            false,
                            theme,
                        )
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| {
                                this.open_all_cloud_hosts_in_terminal_grid(cx);
                            }),
                        ),
                    )
                    .child(
                        self.toolbar_button(
                            "cloud-hosts-probe-all-btn",
                            icon::PULSE,
                            None,
                            if self.probing_all {
                                "Checking connections…"
                            } else {
                                "Probe all connections"
                            },
                            self.probing_all,
                            theme,
                        )
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| {
                                this.probe_all_hosts(cx);
                            }),
                        ),
                    )
                    .child(
                        self.toolbar_button(
                            "cloud-hosts-import-ssh-btn",
                            icon::REFRESH,
                            (logical_width >= 520.0).then_some("Import SSH config"),
                            "Import hosts from ~/.ssh/config",
                            false,
                            theme,
                        )
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _, _, cx| {
                                this.import_ssh_config(cx);
                            }),
                        ),
                    )
                    .child(
                        div()
                            .id("cloud-hosts-add-btn")
                            .debug_selector(|| "cloud-hosts-add-btn".to_owned())
                            .relative()
                            .cursor_pointer()
                            .whitespace_nowrap()
                            .h(sp(26.0))
                            .px(sp(7.0))
                            .rounded(px(Radii::SM))
                            .bg(rgba_color(theme.button_bg))
                            .hover(|s| s.bg(rgba_color(theme.button_hover_bg)))
                            .flex()
                            .items_center()
                            .gap(sp(4.0))
                            .text_size(sp(12.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(rgba_color(white))
                            .when(!self.tooltips_suppressed(), |el| {
                                el.tooltip(chrome_tooltip_live(
                                    "New SSH host",
                                    Some("N".to_owned()),
                                    self.ctx.clone(),
                                ))
                            })
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, window, cx| {
                                    this.open_add_host_drawer(window, cx);
                                }),
                            )
                            .child(codicon(icon::ADD, ICON_ROW_PX, hsla_color(white)))
                            .when(logical_width >= 240.0, |el| el.child("New Host"))
                            .child(bounds_probe(
                                "cloud-hosts-add-btn",
                                &self.ctx.bounds_registry,
                            )),
                    ),
            )
            .into_any_element()
    }

    pub(crate) fn render_toolbar(
        &self,
        logical_width: f32,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let show_labels = logical_width >= 346.0;
        let filter_active =
            self.os_filter != OsFilter::All || self.status_filter != StatusFilter::All;
        let filters = [self.os_filter.label(), self.status_filter.label()].join(" · ");
        let filter_tip = if filter_active {
            format!("Filter hosts · {filters}")
        } else {
            "Filter by OS or connection status".to_owned()
        };
        let sort_tip = format!("Sort by {}", self.sort_order.label());
        let controls = [
            (
                "cloud-hosts-filter-btn",
                icon::FILTER,
                "Filter",
                filter_tip.as_str(),
                ToolbarMenu::Filter,
                filter_active,
            ),
            (
                "cloud-hosts-sort-btn",
                icon::ARROW_SWAP,
                "Sort",
                sort_tip.as_str(),
                ToolbarMenu::Sort,
                self.sort_order != SortOrder::Name,
            ),
        ];

        let mut actions = div().flex_shrink_0().flex().items_center().gap(sp(3.0));
        for (id, glyph, label, tip, menu, active) in controls {
            let anchor = Rc::new(Cell::new(point(px(0.0), px(0.0))));
            let measured_anchor = Rc::clone(&anchor);
            actions = actions.child(
                self.toolbar_button(
                    id,
                    glyph,
                    show_labels.then_some(label),
                    tip,
                    active || self.toolbar_menu.is_some_and(|(open, _)| open == menu),
                    theme,
                )
                .relative()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.context_menu = None;
                        this.toolbar_menu = Some((menu, anchor.get()));
                        cx.notify();
                    }),
                )
                .child(
                    canvas(
                        move |bounds, window, _| {
                            measured_anchor.set(
                                bounds.bottom_right()
                                    + point(px(0.0), sp_px(3.0, zoom_from_window(window))),
                            );
                        },
                        |_, _, _, _| {},
                    )
                    .absolute()
                    .inset_0(),
                ),
            );
        }

        let actions = actions
            .child(
                div()
                    .mx(sp(3.0))
                    .w(px(1.0))
                    .h(sp(15.0))
                    .bg(rgba_color(theme.border_subtle)),
            )
            .children(
                [
                    (
                        "cloud-hosts-grid-mode-btn",
                        icon::GRID_VIEW,
                        "Grid view",
                        ViewMode::Grid,
                    ),
                    (
                        "cloud-hosts-list-mode-btn",
                        icon::LIST_FLAT,
                        "List view",
                        ViewMode::List,
                    ),
                ]
                .map(|(id, glyph, tip, mode)| {
                    self.toolbar_button(id, glyph, None, tip, self.view_mode == mode, theme)
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, _, cx| {
                                if this.view_mode != mode {
                                    this.view_mode = mode;
                                    this.persist_view_mode();
                                    cx.notify();
                                }
                            }),
                        )
                }),
            );

        div()
            .id("cloud-hosts-toolbar")
            .debug_selector(|| "cloud-hosts-toolbar".to_owned())
            .flex_shrink_0()
            .w_full()
            .px(sp(12.0))
            .pb(sp(8.0))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .gap(sp(8.0))
            .items_center()
            .when(logical_width < 240.0, |el| el.flex_col().items_start())
            .child(
                div().min_w_0().w_full().flex_1().child(
                    div()
                        .w_full()
                        .max_w(sp(440.0))
                        .child(self.search_input.clone()),
                ),
            )
            .child(actions)
            .into_any_element()
    }

    pub(crate) fn toolbar_button(
        &self,
        id: impl Into<SharedString>,
        glyph: &'static str,
        label: Option<&'static str>,
        tip: &str,
        active: bool,
        theme: &ThemeTokens,
    ) -> Stateful<Div> {
        let id = id.into();
        let selector = id.to_string();
        let active_eff_bg = theme.mode_ade_active_bg.blend_over(theme.editor_bg);
        let fg = if active {
            theme.mode_ade_active_fg.ensure_min_contrast(active_eff_bg, 4.8)
        } else {
            theme.text_secondary
        };
        div()
            .id(id)
            .debug_selector(move || selector.clone())
            .flex_shrink_0()
            .cursor_pointer()
            .whitespace_nowrap()
            .h(sp(26.0))
            .rounded(px(Radii::SM))
            .flex()
            .items_center()
            .justify_center()
            .gap(sp(4.0))
            .text_size(sp(12.0))
            .font_weight(if active { FontWeight::MEDIUM } else { FontWeight::NORMAL })
            .text_color(rgba_color(fg))
            .when(active, |el| {
                el.bg(rgba_color(theme.mode_ade_active_bg))
                    .border_1()
                    .border_color(rgba_color(theme.mode_ade_active_border.with_alpha(0.65)))
            })
            .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
            .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
            .when(!self.tooltips_suppressed(), |el| {
                el.tooltip(chrome_tooltip_live(tip, None, self.ctx.clone()))
            })
            .child(codicon(glyph, ICON_ROW_PX, hsla_color(fg)))
            .when_some(label, |el, label| el.px(sp(6.0)).child(label))
            .when(label.is_none(), |el| el.w(sp(26.0)))
    }
}
