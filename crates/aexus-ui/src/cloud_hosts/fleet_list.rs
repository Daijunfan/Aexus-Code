//! PERF-06 Virtualized `uniform_list` host fleet renderer supporting BOTH Grid row chunks
//! and compact List rows without eagerly mounting every host card every frame.

use std::collections::HashMap;
use std::sync::Arc;

use aexus_contract::{HostId, HostSpec};
use aexus_design::ThemeTokens;
use gpui::prelude::*;
use gpui::{AnyElement, Context, FontWeight, MouseButton, div, uniform_list};

use super::CloudHostsView;
use super::model::{GRID_ROW_HEIGHT_PX, LIST_ROW_HEIGHT_PX, OsFilter, StatusFilter, ViewMode};
use crate::assets::icon;
use crate::theme::{rgba_color, sp};

impl CloudHostsView {
    pub(crate) fn render_fleet_area(
        &self,
        all_count: usize,
        visible_hosts: Arc<[HostSpec]>,
        mounted_projects: Arc<HashMap<HostId, Vec<String>>>,
        logical_width: f32,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if all_count == 0 {
            return self.render_empty_fleet(false, theme, cx);
        }
        if visible_hosts.is_empty() {
            return self.render_empty_fleet(true, theme, cx);
        }

        let theme_copy = *theme;
        match self.view_mode {
            ViewMode::Grid => {
                let cols = self.grid_cols.max(1);
                let card_width = (logical_width - 24.0 - 10.0 * (cols - 1) as f32) / cols as f32;
                let row_count = visible_hosts.len().div_ceil(cols);
                let hosts_for_list = Arc::clone(&visible_hosts);
                let mounted_for_list = Arc::clone(&mounted_projects);

                let list = uniform_list(
                    "cloud-hosts-grid-list",
                    row_count,
                    cx.processor(move |this, range: std::ops::Range<usize>, _window, cx| {
                        let mut out = Vec::with_capacity(range.len());
                        for row_idx in range {
                            let start = row_idx * cols;
                            let end = (start + cols).min(hosts_for_list.len());
                            let mut row = div()
                                .flex_shrink_0()
                                .w_full()
                                .h(sp(GRID_ROW_HEIGHT_PX))
                                .px(sp(12.0))
                                .pb(sp(10.0))
                                .flex()
                                .gap(sp(10.0));
                            for host in &hosts_for_list[start..end] {
                                let projects = mounted_for_list
                                    .get(&host.id)
                                    .map(Vec::as_slice)
                                    .unwrap_or(&[]);
                                row = row.child(this.render_host_card(
                                    host,
                                    projects,
                                    card_width,
                                    &theme_copy,
                                    cx,
                                ));
                            }
                            let missing = cols.saturating_sub(end - start);
                            for _ in 0..missing {
                                row = row.child(div().flex_1().min_w_0());
                            }
                            out.push(row.into_any_element());
                        }
                        out
                    }),
                )
                .track_scroll(self.grid_scroll_handle.clone())
                .flex_1()
                .min_h_0()
                .w_full();

                div()
                    .id("cloud-hosts-grid-container")
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .pt(sp(10.0))
                    .overflow_hidden()
                    .flex()
                    .flex_col()
                    .child(list)
                    .into_any_element()
            }
            ViewMode::List => {
                let hosts_for_list = Arc::clone(&visible_hosts);
                let mounted_for_list = Arc::clone(&mounted_projects);

                let list = uniform_list(
                    "cloud-hosts-flat-list",
                    hosts_for_list.len(),
                    cx.processor(move |this, range: std::ops::Range<usize>, _window, cx| {
                        let mut out = Vec::with_capacity(range.len());
                        for idx in range {
                            if let Some(host) = hosts_for_list.get(idx) {
                                let projects = mounted_for_list
                                    .get(&host.id)
                                    .map(Vec::as_slice)
                                    .unwrap_or(&[]);
                                out.push(
                                    div()
                                        .flex_shrink_0()
                                        .w_full()
                                        .h(sp(LIST_ROW_HEIGHT_PX))
                                        .px(sp(12.0))
                                        .child(this.render_host_list_row(
                                            host,
                                            projects,
                                            logical_width,
                                            &theme_copy,
                                            cx,
                                        ))
                                        .into_any_element(),
                                );
                            }
                        }
                        out
                    }),
                )
                .track_scroll(self.list_scroll_handle.clone())
                .flex_1()
                .min_h_0()
                .w_full();

                div()
                    .id("cloud-hosts-list-container")
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .pt(sp(4.0))
                    .overflow_hidden()
                    .flex()
                    .flex_col()
                    .child(list)
                    .into_any_element()
            }
        }
    }

    fn render_empty_fleet(
        &self,
        filtered: bool,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        div()
            .flex_1()
            .min_h_0()
            .w_full()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(sp(8.0))
            .px(sp(18.0))
            .overflow_hidden()
            .child(
                div()
                    .text_center()
                    .text_size(sp(13.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgba_color(theme.text_primary))
                    .child(if filtered {
                        "No matching hosts"
                    } else {
                        "No SSH hosts yet"
                    }),
            )
            .when(filtered, |el| {
                el.child(
                    self.toolbar_button(
                        "cloud-hosts-clear-filters-btn",
                        icon::CLOSE,
                        Some("Clear filters"),
                        "Clear search and filters",
                        false,
                        theme,
                    )
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _, cx| {
                            this.os_filter = OsFilter::All;
                            this.status_filter = StatusFilter::All;
                            this.search_query.clear();
                            this.search_input.update(cx, |input, cx| input.clear(cx));
                            this.refresh_visible_hosts(cx);
                        }),
                    ),
                )
            })
            .when(!filtered, |el| {
                el.child(
                    div()
                        .text_center()
                        .text_size(sp(12.0))
                        .text_color(rgba_color(theme.text_muted))
                        .child("Add a host or import your SSH config."),
                )
            })
            .into_any_element()
    }
}
