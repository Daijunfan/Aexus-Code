//! IDE Search & Replace renderer:
//! - Single crisp `35px` `SEARCH` header
//! - `NativeTextInput` for Query / Replace / Include / Exclude
//! - Official VS Code `inputOption.active*` Case (`Aa`) / Whole Word (`Ab`) / Regex (`.*`) toggles
//! - Virtualized `uniform_list` results with official VS Code match count badges (`#616161` / `#C4C4C4`)
//!   and 100% WCAG high-contrast selected rows (`#04395E` Dark / `#0060C0` Light, `#75BEFF` highlight).

use std::ops::Range;
use std::sync::Arc;

use aexus_design::ColorRgba;
use aexus_design::geometry::{EXPLORER_ROW_HEIGHT, SIDEBAR_HEADER_HEIGHT};
use gpui::prelude::*;
use gpui::{
    AnyElement, Bounds, Context, FontWeight, HighlightStyle, MouseButton, Pixels, SharedString,
    StyledText, Window, canvas, div, px, rgb, uniform_list,
};

use super::FlatSearchItem;
use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::components::scrollbar::render_scrollbar_for_uniform_list;
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::{SidebarSelectedColors, live_icon_button, render_vscode_badge};
use crate::state::FocusTarget;
use crate::theme::{
    ICON_BADGE_PX, ICON_ROW_PX, ICON_TOOLBAR_PX, hsla_color, mono_font, rgba_color, sp, ui_font,
    zoom_from_window,
};
use crate::ui_utils::file_icon_spec;

impl SidebarView {
    pub(crate) fn render_search(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let suppress_tips = self.suppress_tooltips();
        let zoom = zoom_from_window(window);
        let has_query = !self.search.query_input.read(cx).text().trim().is_empty();
        let can_replace = !self.search.is_searching && !self.search.is_replacing
            && has_query && !self.search.raw_matches.is_empty();

        let header = div()
            .id("ide-search-header")
            .w_full()
            .h(sp(SIDEBAR_HEADER_HEIGHT))
            .pl(sp(20.0))
            .pr(sp(8.0))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .text_size(sp(11.0))
                    .font_weight(FontWeight::NORMAL)
                    .text_color(rgba_color(t.text_primary))
                    .child("SEARCH"),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(sp(2.0))
                    .child(live_icon_button(
                        "search-refresh-btn",
                        icon::REFRESH,
                        ICON_TOOLBAR_PX,
                        22.0,
                        t.text_primary,
                        "Refresh Search",
                        None,
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(|this, _, _, cx| this.trigger_search(cx)),
                    ))
                    .child(live_icon_button(
                        "search-clear-btn",
                        icon::CLEAR_ALL,
                        ICON_TOOLBAR_PX,
                        22.0,
                        t.text_primary,
                        "Clear Search Results",
                        None,
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(|this, _, _, cx| {
                            this.search.query_input.update(cx, |i, cx| i.clear(cx));
                            this.search.replace_input.update(cx, |i, cx| i.clear(cx));
                            // NativeTextInput::clear is programmatic and doesn't
                            // emit Changed; explicitly cancel old generations.
                            this.trigger_search(cx);
                        }),
                    ))
                    .child(live_icon_button(
                        "search-collapse-btn",
                        icon::COLLAPSE_ALL,
                        ICON_TOOLBAR_PX,
                        22.0,
                        t.text_primary,
                        "Collapse / Expand All Results",
                        None,
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(|this, _, _, cx| {
                            if this.search.collapsed_files.is_empty() {
                                for m in &this.search.raw_matches {
                                    this.search.collapsed_files.insert(m.resource.path.clone());
                                }
                            } else {
                                this.search.collapsed_files.clear();
                            }
                            this.rebuild_search_items(cx);
                            cx.notify();
                        }),
                    )),
            );

        type SearchToggleFn = Box<dyn Fn(&mut SidebarView, &mut Context<SidebarView>)>;
        let ctx_for_toggles = Arc::clone(&self.ctx);
        let toggle_btn = |id: &'static str, ic: &'static str, active: bool, tip: &'static str, on_click: SearchToggleFn| {
            // Official VS Code `inputOption.activeBackground` / `activeBorder` / `activeForeground`.
            let (active_bg, active_hover_bg, active_border, active_fg) = if is_dark {
                (
                    rgba_color(ColorRgba::from_rgba(0x24, 0x89, 0xDB, 130)),
                    rgba_color(ColorRgba::from_rgba(0x24, 0x89, 0xDB, 168)),
                    rgba_color(ColorRgba::from_rgb(0x2488DB)),
                    ColorRgba::from_rgb(0xFFFFFF),
                )
            } else {
                (
                    rgba_color(ColorRgba::from_rgb(0xBED6ED)),
                    rgba_color(ColorRgba::from_rgb(0xADC9E6)),
                    rgba_color(ColorRgba::from_rgb(0x005FB8)),
                    ColorRgba::from_rgb(0x000000),
                )
            };
            let hover_bg = rgba_color(t.toolbar_hover_bg);
            let pressed_bg = rgba_color(t.toolbar_active_bg);
            let ctx_tip = Arc::clone(&ctx_for_toggles);
            div()
                .id(id)
                .debug_selector(move || id.to_owned())
                .size(sp(20.0))
                .rounded(px(3.0))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .when(active, |el| {
                    el.bg(active_bg)
                        .border_1()
                        .border_color(active_border)
                        .hover(move |s| s.bg(active_hover_bg))
                })
                .when(!active, |el| {
                    el.hover(move |s| s.bg(hover_bg))
                        .active(move |s| s.bg(pressed_bg))
                })
                .when(!suppress_tips, move |el| {
                    el.tooltip(chrome_tooltip_live(tip, None, ctx_tip))
                })
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |this, _, _, cx| {
                    on_click(this, cx);
                }))
                .child(codicon(
                    ic,
                    ICON_ROW_PX,
                    hsla_color(if active { active_fg } else { t.text_muted }),
                ))
        };

        let case_btn = toggle_btn(
            "search-toggle-case",
            icon::CASE_SENSITIVE,
            self.search.case_sensitive,
            "Match Case",
            Box::new(|this, cx| {
                this.search.case_sensitive = !this.search.case_sensitive;
                this.trigger_search(cx);
            }),
        );
        let word_btn = toggle_btn(
            "search-toggle-word",
            icon::WHOLE_WORD,
            self.search.whole_word,
            "Match Whole Word",
            Box::new(|this, cx| {
                this.search.whole_word = !this.search.whole_word;
                this.trigger_search(cx);
            }),
        );
        let regex_btn = toggle_btn(
            "search-toggle-regex",
            icon::REGEX,
            self.search.is_regex,
            "Use Regular Expression",
            Box::new(|this, cx| {
                this.search.is_regex = !this.search.is_regex;
                this.trigger_search(cx);
            }),
        );

        let replace_chevron = if self.search.show_replace { icon::CHEVRON_DOWN } else { icon::CHEVRON_RIGHT };
        let mut inputs = div()
            .w_full()
            .px(sp(8.0))
            .py(sp(8.0))
            .flex_shrink_0()
            .flex()
            .flex_col()
            .gap(sp(5.0))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .child(
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .child(live_icon_button(
                        "search-toggle-replace",
                        replace_chevron,
                        ICON_ROW_PX,
                        20.0,
                        t.text_primary,
                        "Toggle Replace",
                        None,
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(|this, _, _, cx| {
                            this.search.show_replace = !this.search.show_replace;
                            cx.notify();
                        }),
                    ))
                    .child(div().min_w_0().flex_1().child(self.search.query_input.clone()))
                    .child(case_btn)
                    .child(word_btn)
                    .child(regex_btn),
            );

        if self.search.show_replace {
            inputs = inputs.child(
                div()
                    .w_full()
                    .pl(sp(24.0))
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .child(div().min_w_0().flex_1().child(self.search.replace_input.clone()))
                    .child(if can_replace {
                        live_icon_button(
                            "search-replace-all-btn",
                            icon::REPLACE_ALL,
                            ICON_ROW_PX,
                            22.0,
                            t.text_primary,
                            "Replace All",
                            None,
                            &t,
                            &self.ctx,
                            suppress_tips,
                            cx.listener(|this, _, _, cx| this.request_or_execute_replace_all(cx)),
                        ).into_any_element()
                    } else {
                        div().id("search-replace-all-btn").size(sp(22.0)).flex_shrink_0()
                            .flex().items_center().justify_center().opacity(0.45).cursor_default()
                            .child(codicon(icon::REPLACE_ALL, ICON_ROW_PX, hsla_color(t.text_muted)))
                            .into_any_element()
                    }),
            );
        }

        if let Some((ref q, matches_n, files_n)) = self.search.pending_replace_all.clone() {
            inputs = inputs.child(
                div()
                    .w_full()
                    .p(sp(6.0))
                    .rounded(px(4.0))
                    .bg(rgba_color(t.surface_2))
                    .border_1()
                    .border_color(rgba_color(t.border_focus))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(sp(6.0))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .text_size(sp(11.0))
                            .text_color(rgba_color(t.text_primary))
                            .child(format!("Replace all occurrences of '{q}' in {files_n} matched file(s) ({matches_n} matching lines shown)?")),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(sp(4.0))
                            .child(
                                div()
                                    .id("search-replace-confirm-btn")
                                    .px(sp(8.0))
                                    .h(sp(22.0))
                                    .rounded(px(4.0))
                                    .bg(rgba_color(t.button_bg))
                                    .hover(|s| s.bg(rgba_color(t.button_hover_bg)))
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .text_size(sp(11.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(rgb(0xFFFFFF))
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .on_click(cx.listener(|this, _, _, cx| this.request_or_execute_replace_all(cx)))
                                    .child("Replace"),
                            )
                            .child(
                                div()
                                    .id("search-replace-cancel-btn")
                                    .px(sp(8.0))
                                    .h(sp(22.0))
                                    .rounded(px(4.0))
                                    .bg(rgba_color(if t.button_sec_bg.a() == 0 {
                                        ColorRgba::from_rgb(0x313131)
                                    } else {
                                        t.button_sec_bg
                                    }))
                                    .hover(move |s| {
                                        s.bg(rgba_color(if is_dark {
                                            ColorRgba::from_rgb(0x3C3C3C)
                                        } else {
                                            ColorRgba::from_rgb(0xCCCCCC)
                                        }))
                                    })
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .text_size(sp(11.0))
                                    .text_color(rgba_color(t.text_primary))
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.search.pending_replace_all = None;
                                        cx.notify();
                                    }))
                                    .child("Cancel"),
                            ),
                    ),
            );
        }

        // Toggle details (files to include / exclude)
        inputs = inputs.child(
            div()
                .w_full()
                .flex()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .text_size(sp(11.0))
                        .text_color(rgba_color(t.text_muted))
                        .child(if self.search.is_replacing {
                            "Replacing…".to_owned()
                        } else if self.search.is_searching {
                            "Searching…".to_owned()
                        } else if !has_query {
                            "Type to search across workspace".to_owned()
                        } else {
                            let matches = self.search.raw_matches.len();
                            let files = self.search.file_count;
                            format!("{matches} {} in {files} {}",
                                if matches == 1 { "result" } else { "results" },
                                if files == 1 { "file" } else { "files" })
                        }),
                )
                .child(live_icon_button(
                    "search-toggle-details",
                    icon::ELLIPSIS,
                    ICON_ROW_PX,
                    20.0,
                    t.text_primary,
                    "Toggle Search Details (Include / Exclude)",
                    None,
                    &t,
                    &self.ctx,
                    suppress_tips,
                    cx.listener(|this, _, _, cx| {
                        this.search.show_details = !this.search.show_details;
                        cx.notify();
                    }),
                )),
        );

        if self.search.show_details {
            inputs = inputs
                .child(self.search.include_input.clone())
                .child(self.search.exclude_input.clone());
        }

        if let Some(ref err) = self.search.error_message {
            inputs = inputs.child(div().text_size(sp(11.0)).text_color(rgba_color(t.status_error)).child(err.clone()));
        } else if let Some(ref msg) = self.search.status_banner {
            inputs = inputs.child(div().text_size(sp(11.0)).text_color(rgba_color(t.status_idle)).child(msg.clone()));
        }

        let count = self.search.flat_items.len();
        let vp_h = self
            .search
            .viewport_height_px
            .lock()
            .map(|g| *g)
            .unwrap_or(400.0);
        let vp_cell = Arc::clone(&self.search.viewport_height_px);
        let results = uniform_list(
            "search-results-list",
            count,
            cx.processor(|this, range: Range<usize>, window, cx| this.render_search_range(range, window, cx)),
        )
        .track_scroll(self.search.scroll_handle.clone())
        .size_full()
        .flex_1()
        .min_h_0();

        let results_wrap = div()
            .relative()
            .min_h_0()
            .flex_1()
            .w_full()
            .flex()
            .flex_col()
            .overflow_hidden()
            .child(results)
            .child(render_scrollbar_for_uniform_list(
                t,
                &self.search.scroll_handle,
                count,
                EXPLORER_ROW_HEIGHT * zoom,
                vp_h,
            ))
            .child(
                canvas(
                    move |bounds: Bounds<Pixels>, _, _| {
                        if let Ok(mut g) = vp_cell.lock() {
                            *g = f32::from(bounds.size.height);
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .inset_0(),
            );

        div()
            .id("ide-search-view")
            .w_full()
            .h_full()
            .bg(rgba_color(t.sidebar_bg))
            .font(ui_font())
            .flex()
            .flex_col()
            .overflow_hidden()
            .child(header)
            .child(inputs)
            .child(results_wrap)
            .into_any_element()
    }

    fn render_search_range(
        &mut self,
        range: Range<usize>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let focused = self.focus_handle.is_focused(window)
            || (!window.is_window_active()
                && self.ctx.focused_target() == FocusTarget::LeftSidebar);
        let hover_bg = rgba_color(t.list_hover_bg);
        let hl_bg = if is_dark {
            ColorRgba::from_rgba(0xEA, 0x5C, 0x00, 96)
        } else {
            ColorRgba::from_rgba(0xEA, 0x5C, 0x00, 64)
        };
        let show_replace = self.search.show_replace && !self.search.is_searching && !self.search.is_replacing;
        let suppress_tips = self.suppress_tooltips();
        let mut out = Vec::with_capacity(range.len());

        for idx in range {
            let Some(item) = self.search.flat_items.get(idx).cloned() else {
                continue;
            };
            match item {
                FlatSearchItem::FileHeader { path_key, display_name, parent_dir, match_count, collapsed } => {
                    let (ic_path, ic_col) = file_icon_spec(&display_name, is_dark);
                    let chevron = if collapsed { icon::CHEVRON_RIGHT } else { icon::CHEVRON_DOWN };
                    let pk = path_key.clone();
                    out.push(
                        div()
                            .id(SharedString::from(format!("srch-file-{idx}")))
                            .w_full()
                            .h(sp(EXPLORER_ROW_HEIGHT))
                            .px(sp(8.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(sp(6.0))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_bg))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    if !this.search.collapsed_files.remove(&pk) {
                                        this.search.collapsed_files.insert(pk.clone());
                                    }
                                    this.rebuild_search_items(cx);
                                    cx.notify();
                                }),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .flex()
                                    .items_center()
                                    .gap(sp(5.0))
                                    .child(codicon(chevron, ICON_ROW_PX, hsla_color(t.text_primary)))
                                    .child(codicon(ic_path, ICON_ROW_PX, hsla_color(ic_col)))
                                    .child(
                                        div()
                                            .min_w_0()
                                            .flex_shrink_0()
                                            .max_w(sp(160.0))
                                            .overflow_hidden()
                                            .whitespace_nowrap()
                                            .text_size(sp(13.0))
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(rgba_color(t.text_strong))
                                            .child(display_name),
                                    )
                                    .when(!parent_dir.is_empty(), |el| {
                                        el.child(
                                            div()
                                                .min_w_0()
                                                .flex_1()
                                                .overflow_hidden()
                                                .whitespace_nowrap()
                                                .text_size(sp(11.0))
                                                .text_color(rgba_color(t.text_muted))
                                                .child(parent_dir),
                                        )
                                    }),
                            )
                            .child(render_vscode_badge(
                                match_count.to_string(),
                                is_dark,
                                false,
                            ))
                            .into_any_element(),
                    );
                }
                FlatSearchItem::MatchLine { path, line, column, trimmed_text, highlight_ranges } => {
                    let row_key = format!("srch:{}:{line}:{column}", path.display());
                    let is_hovered = self.search.hovered_key.as_deref() == Some(row_key.as_str());
                    let rk_h = row_key.clone();
                    let p_rep = path;
                    let is_selected = self.search.selected_match == Some(idx);
                    let sel_colors = SidebarSelectedColors::resolve(is_selected, focused, is_dark);

                    let (hl_style_bg, hl_style_fg, hl_weight) = if let Some(sel) = sel_colors
                        && sel.on_deep_selection
                    {
                        if is_dark {
                            (
                                ColorRgba::from_rgba(0x75, 0xBE, 0xFF, 52),
                                sel.highlight_fg, // `#75BEFF` on `#04395E`
                                Some(FontWeight::SEMIBOLD),
                            )
                        } else {
                            (
                                ColorRgba::from_rgba(255, 255, 255, 68),
                                sel.highlight_fg, // `#FFFFFF` on `#0060C0`
                                Some(FontWeight::BOLD),
                            )
                        }
                    } else {
                        (hl_bg, t.text_strong, Some(FontWeight::MEDIUM))
                    };

                    let highlights: Vec<(Range<usize>, HighlightStyle)> = highlight_ranges
                        .into_iter()
                        .map(|r| {
                            (
                                r,
                                HighlightStyle {
                                    background_color: Some(hsla_color(hl_style_bg)),
                                    color: Some(hsla_color(hl_style_fg)),
                                    font_weight: hl_weight,
                                    ..Default::default()
                                },
                            )
                        })
                        .collect();
                    let styled = StyledText::new(SharedString::from(trimmed_text)).with_highlights(highlights);

                    let line_num_col = sel_colors.map_or(t.text_muted, |c| c.secondary_fg);
                    let line_text_col = sel_colors.map_or(t.text_primary, |c| c.primary_fg);
                    let rep_btn_col = sel_colors.map_or(t.text_primary, |c| c.icon_fg);
                    let sel_bg = is_selected.then(|| {
                        rgba_color(if focused {
                            t.list_active_selection_bg
                        } else {
                            t.list_inactive_selection_bg
                        })
                    });

                    let mut row = div()
                        .id(SharedString::from(format!("srch-match-{idx}")))
                        .w_full()
                        .h(sp(EXPLORER_ROW_HEIGHT))
                        .pl(sp(26.0))
                        .pr(sp(8.0))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(sp(6.0))
                        .cursor_pointer()
                        .when_some(sel_bg, |el, bg| el.bg(bg))
                        .when(is_selected && focused && !is_dark, |el| el.border_1().border_color(rgba_color(t.border_focus)))
                        .when(!is_selected, |el| el.hover(move |s| s.bg(hover_bg)))
                        .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                            let next = hovered.then(|| rk_h.clone());
                            if this.search.hovered_key != next {
                                this.search.hovered_key = next;
                                cx.notify();
                            }
                        }))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, window, cx| {
                                cx.stop_propagation();
                                window.focus(&this.focus_handle);
                                this.ctx.set_focused_target(FocusTarget::LeftSidebar);
                                this.open_search_match(idx, cx);
                            }),
                        )
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .flex()
                                .items_center()
                                .gap(sp(6.0))
                                .child(
                                    div()
                                        .flex_shrink_0()
                                        .w(sp(32.0))
                                        .text_size(sp(11.0))
                                        .font(mono_font())
                                        .text_color(rgba_color(line_num_col))
                                        .child(line.to_string()),
                                )
                                .child(
                                    div()
                                        .min_w_0()
                                        .flex_1()
                                        .overflow_hidden()
                                        .whitespace_nowrap()
                                        .font(mono_font())
                                        .text_size(sp(12.0))
                                        .text_color(rgba_color(line_text_col))
                                        .child(styled),
                                ),
                        );

                    if is_hovered && show_replace {
                        row = row.child(live_icon_button(
                            format!("srch-rep-{idx}"),
                            icon::REPLACE,
                            ICON_BADGE_PX,
                            18.0,
                            rep_btn_col,
                            "Replace Occurrence",
                            None,
                            &t,
                            &self.ctx,
                            suppress_tips,
                            cx.listener(move |this, _, _, cx| {
                                this.replace_single_search_match(p_rep.clone(), line, column, cx);
                            }),
                        ));
                    }
                    out.push(row.into_any_element());
                }
            }
        }
        out
    }
}
