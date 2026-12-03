//! Native VS Code 35px bottom panel header (**VIS-13**).
//!
//! Enforces strict VS Code Modern visual craft:
//! - Exact `35px` header height (`panel_bg`, `1px` top border `border_subtle`).
//! - Left tabs (`11.5px` uppercase, `2px` `#0078D4`/`#005FB8` active bottom underline):
//!   `TERMINAL`, `PROBLEMS` (with count), `OUTPUT`.
//! - Fixed non-clipping right action cluster (`22×22px` buttons, `16px` Codicons, `4px` hover bg,
//!   live-themed `chrome_tooltip_live`, ZERO `overflow_x_scroll` silent clipping, ZERO `999px` pills!).
//! - Responsive folding of secondary controls into `⋯` at narrow panel widths.

use std::sync::Arc;

use aexus_design::ColorRgba;
use aexus_design::geometry::{DesktopPlatform, PANEL_HEADER_HEIGHT_PX};
use gpui::prelude::*;
use gpui::{
    AnyElement, ClickEvent, Context, FontWeight, MouseButton, MouseDownEvent, Window, div, px,
};

use crate::assets::{chrome_tooltip_live, codicon, color_svg_icon, icon, os_icon_path};
use crate::state::BottomPanelTab;
use crate::theme::{ICON_ROW_PX, ICON_TOOLBAR_PX, hsla_color, rgba_color, sp, zoom_from_window};

use super::context_menu::{TerminalContextMenu, TerminalContextMenuKind};
use super::tabs_sidebar::terminal_tab_label;
use super::{TerminalGridView, record_bounds_overlay};

pub(super) const HEADER_SHOW_NEW_BTN_W: f32 = 310.0;
pub(super) const HEADER_SHOW_MAXIMIZE_W: f32 = 345.0;
pub(super) const HEADER_SHOW_COMPACT_SECONDARY_W: f32 = 460.0;
const HEADER_NARROW_TABS_W: f32 = 460.0;
const HEADER_ULTRA_NARROW_W: f32 = 295.0;

impl TerminalGridView {
    pub(super) fn render_panel_header(
        &self,
        is_maximized: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let hover_bg = rgba_color(t.toolbar_hover_bg);
        let active_bg = rgba_color(t.toolbar_active_bg);
        let icon_color = hsla_color(t.text_primary);
        let muted_icon = hsla_color(t.text_muted);
        let is_mac = matches!(DesktopPlatform::current(), DesktopPlatform::MacOs);
        let suppress_tips = self.tooltips_suppressed();

        let snap = &self.projection.snapshot;
        let rows = snap.grid.rows;
        let cols = snap.grid.cols;
        let shells = &snap.shells;
        let has_focused_pty = snap.shell_at_cell(self.focused_cell).is_some();
        let active_panel_tab = self.ctx.bottom_panel_tab();
        let (err_cnt, warn_cnt) = self.ctx.problem_counts();
        let problem_total = err_cnt + warn_cnt;
        let is_more_open = matches!(
            self.context_menu,
            Some(TerminalContextMenu {
                kind: TerminalContextMenuKind::HeaderMore,
                ..
            })
        );

        let zoom = zoom_from_window(window).clamp(0.5, 3.0);
        let logical_panel_w = self.root_width_px() / zoom;
        let is_narrow = logical_panel_w < HEADER_NARROW_TABS_W;
        let is_ultra_narrow = logical_panel_w < HEADER_ULTRA_NARROW_W;
        let compact_tabs = logical_panel_w < 246.0;
        let show_new_btn = logical_panel_w >= HEADER_SHOW_NEW_BTN_W;
        let show_maximize_btn = logical_panel_w >= HEADER_SHOW_MAXIMIZE_W;
        let show_compact_secondary = logical_panel_w >= HEADER_SHOW_COMPACT_SECONDARY_W;

        let badge_bg = if is_dark {
            ColorRgba::from_rgb(0x616161)
        } else {
            ColorRgba::from_rgb(0xCCCCCC)
        };
        let badge_fg = if is_dark {
            ColorRgba::from_rgb(0xFFFFFF)
        } else {
            ColorRgba::from_rgb(0x333333)
        };

        let tab_px = if is_ultra_narrow {
            4.0
        } else if is_narrow {
            6.0
        } else {
            2.0
        };
        let tab_font_px = if is_ultra_narrow { 11.0 } else { 11.5 };

        let make_panel_tab = |selector: &'static str,
                              label: &'static str,
                              badge: Option<usize>,
                              tab: BottomPanelTab| {
            let is_active = active_panel_tab == tab;
            let icon_only = compact_tabs && !is_active;
            let bounds_reg = self.ctx.bounds_registry.clone();
            div()
                .id(selector)
                .debug_selector(move || selector.to_owned())
                .relative()
                .cursor_pointer()
                .h_full()
                .px(sp(tab_px))
                .min_w_0()
                .when(is_active, |el| el.flex_shrink_0())
                .whitespace_nowrap()
                .flex()
                .items_center()
                .gap(sp(4.0))
                .text_size(sp(tab_font_px))
                .font_weight(if is_active {
                    FontWeight::MEDIUM
                } else {
                    FontWeight::NORMAL
                })
                .text_color(rgba_color(if is_active {
                    t.text_strong
                } else {
                    t.text_muted
                }))
                .hover(move |s| s.text_color(rgba_color(t.text_strong)))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _ev, window, cx| {
                        cx.stop_propagation();
                        if this.ctx.bottom_panel_tab() != tab {
                            this.ctx.set_bottom_panel_tab(tab);
                            this.context_menu = None;
                            this.grid_menu_open = false;
                            this.matrix_hover = None;
                            if tab != BottomPanelTab::Terminal {
                                this.close_find_bar(window, cx);
                            }
                        }
                        this.focus_active_terminal(window, cx);
                        cx.notify();
                    }),
                )
                .child(record_bounds_overlay(bounds_reg, selector))
                .when(icon_only, |el| {
                    let glyph = match tab {
                        BottomPanelTab::Problems => icon::WARNING,
                        BottomPanelTab::Output => icon::LIST_FLAT,
                        BottomPanelTab::Terminal => icon::TERMINAL,
                    };
                    el.child(codicon(glyph, ICON_ROW_PX, muted_icon))
                        .when(!suppress_tips, |el| {
                            el.tooltip(chrome_tooltip_live(label, None, Arc::clone(&self.ctx)))
                        })
                })
                .when(!icon_only, |el| el.child(div().min_w_0().truncate().child(label)))
                .when_some(badge.filter(|&n| n > 0), |el, count| {
                    el.child(
                        div()
                            .flex_shrink_0()
                            .px(sp(4.5))
                            .h(sp(16.0))
                            .min_w(sp(16.0))
                            .rounded_full()
                            .bg(rgba_color(badge_bg))
                            .flex()
                            .items_center()
                            .justify_center()
                            .text_size(sp(11.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(rgba_color(badge_fg))
                            .child(format!("{count}")),
                    )
                })
                .when(is_active, |el| {
                    el.child(
                        div()
                            .absolute()
                            .left(sp(tab_px))
                            .right(sp(tab_px))
                            .bottom_0()
                            .h(px(2.0))
                            .bg(rgba_color(t.border_focus)),
                    )
                })
        };

        let mut left = div()
            .flex()
            .items_center()
            .gap(sp(if is_narrow { 0.0 } else { 12.0 }))
            .h_full()
            .min_w_0()
            .overflow_hidden()
            .child(make_panel_tab(
                "bottom-panel-tab-problems",
                "PROBLEMS",
                Some(problem_total),
                BottomPanelTab::Problems,
            ))
            .child(make_panel_tab(
                "bottom-panel-tab-output",
                "OUTPUT",
                None,
                BottomPanelTab::Output,
            ))
            .child(make_panel_tab(
                "bottom-panel-tab-terminal",
                "TERMINAL",
                None,
                BottomPanelTab::Terminal,
            ));

        let chip_bg = if is_dark {
            ColorRgba::from_rgb(0x2B2B2B)
        } else {
            ColorRgba::from_rgb(0xE5E5E5)
        };

        if active_panel_tab == BottomPanelTab::Terminal
            && (rows > 1 || cols > 1)
            && logical_panel_w >= 480.0
        {
            left = left.child(
                div()
                    .id("term-header-grid-badge")
                    .flex_shrink_0()
                    .px(sp(6.0))
                    .h(sp(19.0))
                    .rounded(px(4.0))
                    .bg(rgba_color(chip_bg))
                    .border_1()
                    .border_color(rgba_color(t.border_subtle))
                    .flex()
                    .items_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .active(move |s| s.bg(active_bg))
                    .text_size(sp(11.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgba_color(t.text_primary))
                    .when(!suppress_tips, |el| {
                        el.tooltip(chrome_tooltip_live(
                            "Configure Terminal Grid Layout",
                            None,
                            Arc::clone(&self.ctx),
                        ))
                    })
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.toggle_grid_menu(cx);
                    }))
                    .child(format!("{rows}×{cols}")),
            );
        }

        if active_panel_tab == BottomPanelTab::Terminal
            && shells.len() > 1
            && self.tabs_sidebar_collapsed
            && logical_panel_w >= 620.0
            && let Some(active_summary) = snap
                .shell_at_cell(self.focused_cell)
                .or_else(|| shells.first())
        {
            let tid_ctx = active_summary.id.clone();
            let os_kind = self.ctx.resolve_os_icon_for_host(&active_summary.host);
            let label = terminal_tab_label(active_summary);
            let label = if active_summary.host.is_local() { label } else {
                format!("{} · {label}", active_summary.host.as_str())
            };
            let total_n = shells.len();
            left = left.child(
                div()
                    .id("term-header-active-inline")
                    .min_w_0()
                    .max_w(sp(180.0))
                    .overflow_hidden()
                    .h(sp(22.0))
                    .px(sp(5.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .gap(sp(5.0))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .when(!suppress_tips, |el| {
                        el.tooltip(chrome_tooltip_live(
                            "Show Terminal Instances List",
                            None,
                            Arc::clone(&self.ctx),
                        ))
                    })
                    .on_mouse_down(MouseButton::Left, |_, _w, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.tabs_sidebar_collapsed = false;
                        this.focus_active_terminal(window, cx);
                        cx.notify();
                    }))
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                            cx.stop_propagation();
                            this.open_session_context_menu(
                                tid_ctx.clone(),
                                ev.position,
                                window,
                                cx,
                            );
                        }),
                    )
                    .child(color_svg_icon(os_icon_path(os_kind, is_dark), ICON_ROW_PX))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .text_size(sp(12.0))
                            .text_color(rgba_color(t.text_primary))
                            .child(label),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .px(sp(4.5))
                            .h(sp(16.0))
                            .rounded(px(3.0))
                            .bg(rgba_color(chip_bg))
                            .flex()
                            .items_center()
                            .text_size(sp(11.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(rgba_color(t.text_secondary))
                            .child(format!("{total_n}")),
                    ),
            );
        }

        // Fixed non-clipping right action cluster (folds secondary actions into `⋯` before tabs shrink).
        let ctx_tip_base = Arc::clone(&self.ctx);
        let icon_btn_shell = |id: &'static str,
                              tip: &'static str,
                              shortcut: Option<&'static str>,
                              icon_path: &'static str,
                              fg: gpui::Hsla,
                              highlighted: bool,
                              active_border: bool| {
            let tip_ctx = Arc::clone(&ctx_tip_base);
            div()
                .id(id)
                .debug_selector(move || id.to_owned())
                .size(sp(22.0))
                .rounded(px(4.0))
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .when(highlighted, |el| {
                    el.bg(rgba_color(t.border_focus.with_alpha(0.18)))
                })
                .when(active_border, |el| {
                    el.border_1().border_color(rgba_color(t.border_focus))
                })
                .hover(move |s| s.bg(hover_bg))
                .active(move |s| s.bg(active_bg))
                .when(!suppress_tips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        tip,
                        shortcut.map(ToOwned::to_owned),
                        tip_ctx,
                    ))
                })
                .child(codicon(icon_path, ICON_TOOLBAR_PX, fg))
        };

        let mut right = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(sp(if is_narrow { 2.0 } else { 3.0 }))
            .on_mouse_down(MouseButton::Left, |_, _w, cx| cx.stop_propagation());

        match active_panel_tab {
            BottomPanelTab::Terminal => {
                if show_new_btn {
                    let new_bounds_reg = self.ctx.bounds_registry.clone();
                    right = right.child(
                        icon_btn_shell(
                            "terminal-new-btn",
                            "New Terminal",
                            Some("⌃~"),
                            icon::ADD,
                            icon_color,
                            false,
                            false,
                        )
                        .relative()
                        .active(move |s| s.bg(active_bg))
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.spawn_new_shell(window, cx);
                        }))
                        .child(record_bounds_overlay(new_bounds_reg, "terminal-new-btn")),
                    );
                }

                if show_compact_secondary {
                    right = right
                        .child(
                            icon_btn_shell(
                                "term-header-split",
                                "Split Terminal",
                                Some(if is_mac { "⌘\\" } else { "Ctrl+\\" }),
                                icon::SPLIT_HORIZONTAL,
                                icon_color,
                                false,
                                false,
                            )
                            .on_click(cx.listener(|this, _, window, cx| {
                                this.split_terminal_direction(false, window, cx);
                            })),
                        )
                        .when(has_focused_pty, |el| el.child(
                            icon_btn_shell(
                                "term-header-kill",
                                "Kill Terminal",
                                None,
                                icon::TRASH,
                                icon_color,
                                false,
                                false,
                            )
                            .on_click(cx.listener(|this, _, _w, cx| {
                                this.kill_focused_terminal(cx);
                            })),
                        ));
                }

                right = right.child(
                    icon_btn_shell(
                        "term-header-more",
                        "Views and More Actions...",
                        None,
                        icon::ELLIPSIS,
                        icon_color,
                        false,
                        false,
                    )
                    .when(is_more_open, |el| el.bg(hover_bg))
                    .on_click(cx.listener(|this, ev: &ClickEvent, window, cx| {
                        this.toggle_header_more_menu(ev.position(), window, cx);
                    })),
                );
            }
            BottomPanelTab::Output => {
                if show_new_btn {
                    right = right.child(
                        icon_btn_shell(
                            "output-header-clear",
                            "Clear Output",
                            None,
                            icon::CLEAR_ALL,
                            icon_color,
                            false,
                            false,
                        )
                        .on_click(cx.listener(|this, _, _w, cx| {
                            this.ctx.clear_output_logs();
                            cx.notify();
                        })),
                    );
                }
            }
            BottomPanelTab::Problems => {
                if problem_total > 0 && show_new_btn {
                    right = right.child(
                        icon_btn_shell(
                            "problems-header-clear",
                            "Clear Problems",
                            None,
                            icon::CLEAR_ALL,
                            icon_color,
                            false,
                            false,
                        )
                        .on_click(cx.listener(|this, _, _w, cx| {
                            this.ctx.clear_problems();
                            cx.notify();
                        })),
                    );
                }
            }
        }

        // Output and Problems also need an overflow route at narrow widths.
        if active_panel_tab != BottomPanelTab::Terminal && !show_maximize_btn {
            right = right.child(
                icon_btn_shell(
                    "term-header-more",
                    "More Panel Actions…",
                    None,
                    icon::ELLIPSIS,
                    icon_color,
                    false,
                    false,
                )
                .when(is_more_open, |el| el.bg(hover_bg))
                .on_click(cx.listener(|this, ev: &ClickEvent, window, cx| {
                    this.toggle_header_more_menu(ev.position(), window, cx);
                })),
            );
        }

        // Maximize / Restore Panel Size (folds into `⋯` when ultra-narrow) + Close Panel always pinned rightmost.
        if show_maximize_btn {
            right = right.child(
                icon_btn_shell(
                    "term-header-maximize",
                    if is_maximized {
                        "Restore Panel Size"
                    } else {
                        "Maximize Panel Size"
                    },
                    None,
                    if is_maximized {
                        icon::CHEVRON_DOWN
                    } else {
                        icon::CHEVRON_UP
                    },
                    if is_maximized {
                        hsla_color(t.accent.ensure_min_contrast(t.panel_bg, 4.5))
                    } else {
                        icon_color
                    },
                    false,
                    false,
                )
                .on_click(cx.listener(|this, _, window, cx| {
                    this.toggle_maximize_panel(window, cx);
                })),
            );
        }

        right = right.child(
            icon_btn_shell(
                "term-header-close",
                "Close Panel",
                Some(if is_mac { "⌘J" } else { "Ctrl+J" }),
                icon::CLOSE,
                icon_color,
                false,
                false,
            )
            .on_click(cx.listener(|this, _, _w, cx| {
                this.close_bottom_panel(cx);
            })),
        );

        let header_bounds_reg = self.ctx.bounds_registry.clone();
        div()
            .id("bottom-panel-header")
            .debug_selector(|| "bottom-panel-header".to_owned())
            .relative()
            .h(sp(PANEL_HEADER_HEIGHT_PX))
            .w_full()
            .flex_shrink_0()
            .overflow_hidden()
            .pl(sp(if is_ultra_narrow {
                4.0
            } else if is_narrow {
                6.0
            } else {
                16.0
            }))
            .pr(sp(if is_ultra_narrow {
                4.0
            } else if is_narrow {
                6.0
            } else {
                8.0
            }))
            .bg(rgba_color(t.panel_bg))
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(if is_narrow { 4.0 } else { 8.0 }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                    if ev.click_count == 2 {
                        this.toggle_maximize_panel(window, cx);
                    }
                }),
            )
            .child(record_bounds_overlay(header_bounds_reg, "bottom-panel-header"))
            .child(left)
            .child(right)
            .into_any_element()
    }
}
