//! Interactive Grid Layout Preset (`1×1`..`4×4` + custom `20×20`, max `100` cells) and
//! Focused Pane Host Switcher popover for [`TerminalGridView`].

use aexus_contract::HostId;
use aexus_design::ColorRgba;
use aexus_design::geometry::PANEL_HEADER_HEIGHT_PX;
use aexus_terminal::TerminalGridPreset;
use gpui::prelude::*;
use gpui::{
    AnyElement, BoxShadow, Context, FontWeight, MouseButton, SharedString, Window, div, hsla, point, px, rgb,
};

use crate::assets::{codicon, color_svg_icon, icon, os_icon_path};
use crate::components::ClampedMenuBox;
use crate::theme::{ICON_ROW_PX, hsla_color, rgba_color, sp, ui_font, zoom_from_window};

use super::TerminalGridView;

impl TerminalGridView {
    pub(super) fn render_grid_popover(&self, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let hover_bg = rgba_color(t.list_hover_bg);
        let snap = &self.projection.snapshot;
        let (rows, cols) = (snap.grid.rows, snap.grid.cols);
        let broadcast = snap.grid.broadcast_input;
        let open_shell_count = snap.shells.len();
        let focused_host = snap
            .shell_at_cell(self.focused_cell)
            .map(|s| s.host.as_str().to_owned())
            .unwrap_or_else(|| "local".to_owned());
        let hosts = self.ctx.remote_service.list_hosts();
        let (preview_r, preview_c) = self.matrix_hover.unwrap_or((rows, cols));

        // Interactive 4×4 hover matrix
        let mut matrix_grid = div().flex().flex_col().gap(sp(3.0));
        for r in 1..=4u8 {
            let mut mrow = div().flex().items_center().gap(sp(3.0));
            for c in 1..=4u8 {
                let highlighted = r <= preview_r && c <= preview_c;
                let cell_bg = if self.matrix_hover.is_some() && highlighted {
                    rgba_color(t.border_focus)
                } else if highlighted {
                    rgba_color(t.border_focus.with_alpha(0.55))
                } else {
                    rgba_color(t.surface_sunken)
                };
                mrow = mrow.child(
                    div()
                        .id(SharedString::from(format!("grid-matrix-cell-{r}-{c}")))
                        .w(sp(18.0))
                        .h(sp(15.0))
                        .rounded(px(2.0))
                        .cursor_pointer()
                        .bg(cell_bg)
                        .border_1()
                        .border_color(rgba_color(if highlighted {
                            t.border_focus
                        } else {
                            t.border_subtle
                        }))
                        .on_mouse_move(cx.listener(move |this, _, _w, cx| {
                            if this.matrix_hover != Some((r, c)) {
                                this.matrix_hover = Some((r, c));
                                cx.notify();
                            }
                        }))
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.matrix_hover = None;
                            this.set_exact_grid_dims(r, c, cx);
                            this.grid_menu_open = false;
                            this.focus_active_terminal(window, cx);
                        })),
                );
            }
            matrix_grid = matrix_grid.child(mrow);
        }

        let sec_pill_bg = if is_dark {
            ColorRgba::from_rgb(0x313131)
        } else {
            t.button_sec_bg
        };

        // Preset buttons (`1×1`..`4×4`, `4px` radius)
        let mut preset_row = div().flex().flex_wrap().items_center().gap(sp(4.0));
        for preset in TerminalGridPreset::ALL {
            let active = preset.dims() == (rows, cols);
            let label = preset.label().replace('x', "×");
            preset_row = preset_row.child(
                div()
                    .id(SharedString::from(format!("grid-preset-{}", preset.label())))
                    .px(sp(6.5))
                    .h(sp(22.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(4.0))
                    .cursor_pointer()
                    .text_size(sp(11.0))
                    .font_weight(if active { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                    .bg(rgba_color(if active { t.button_bg } else { sec_pill_bg }))
                    .border_1()
                    .border_color(rgba_color(if active {
                        t.border_focus
                    } else {
                        t.border_subtle
                    }))
                    .hover(move |s| {
                        s.bg(rgba_color(if active {
                            t.button_hover_bg
                        } else {
                            t.toolbar_hover_bg
                        }))
                    })
                    .active(move |s| s.bg(rgba_color(t.toolbar_active_bg)))
                    .text_color(if active {
                        rgb(0xFFFFFF)
                    } else {
                        rgba_color(t.text_primary)
                    })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.apply_preset(preset, cx);
                        this.grid_menu_open = false;
                        this.focus_active_terminal(window, cx);
                    }))
                    .child(label),
            );
        }

        let steppers = div()
            .flex()
            .items_center()
            .justify_between()
            .text_size(sp(11.5))
            .child(
                div()
                    .text_color(rgba_color(t.text_muted))
                    .child("Custom (max 20×20, 100)"),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .px(sp(6.0))
                    .h(sp(22.0))
                    .rounded(px(4.0))
                    .bg(rgba_color(t.input_bg))
                    .border_1()
                    .border_color(rgba_color(t.input_border))
                    .child(
                        div()
                            .id("grid-rows-dec")
                            .px(sp(4.5))
                            .rounded(px(2.0))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_bg).text_color(rgba_color(t.text_primary)))
                            .active(move |s| s.bg(rgba_color(t.toolbar_active_bg)))
                            .text_color(rgba_color(t.text_muted))
                            .on_click(cx.listener(|this, _, _w, cx| {
                                this.adjust_grid_dim(-1, 0, cx);
                            }))
                            .child("-"),
                    )
                    .child(div().text_color(rgba_color(t.text_primary)).child(format!("R{rows}")))
                    .child(
                        div()
                            .id("grid-rows-inc")
                            .px(sp(4.5))
                            .rounded(px(2.0))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_bg).text_color(rgba_color(t.text_primary)))
                            .active(move |s| s.bg(rgba_color(t.toolbar_active_bg)))
                            .text_color(rgba_color(t.text_muted))
                            .on_click(cx.listener(|this, _, _w, cx| {
                                this.adjust_grid_dim(1, 0, cx);
                            }))
                            .child("+"),
                    )
                    .child(div().text_color(rgba_color(t.text_muted)).child("×"))
                    .child(
                        div()
                            .id("grid-cols-dec")
                            .px(sp(4.5))
                            .rounded(px(2.0))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_bg).text_color(rgba_color(t.text_primary)))
                            .active(move |s| s.bg(rgba_color(t.toolbar_active_bg)))
                            .text_color(rgba_color(t.text_muted))
                            .on_click(cx.listener(|this, _, _w, cx| {
                                this.adjust_grid_dim(0, -1, cx);
                            }))
                            .child("-"),
                    )
                    .child(div().text_color(rgba_color(t.text_primary)).child(format!("C{cols}")))
                    .child(
                        div()
                            .id("grid-cols-inc")
                            .px(sp(4.5))
                            .rounded(px(2.0))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_bg).text_color(rgba_color(t.text_primary)))
                            .active(move |s| s.bg(rgba_color(t.toolbar_active_bg)))
                            .text_color(rgba_color(t.text_muted))
                            .on_click(cx.listener(|this, _, _w, cx| {
                                this.adjust_grid_dim(0, 1, cx);
                            }))
                            .child("+"),
                    ),
            );

        let local_os = self.ctx.resolve_os_icon_for_host(&HostId::local());
        let is_local_cur = focused_host == "local";
        let mut host_btns = div().flex().flex_wrap().items_center().gap(sp(4.0));
        host_btns = host_btns.child(
            div()
                .id("switch-host-local")
                .h(sp(22.0))
                .px(sp(7.0))
                .rounded(px(4.0))
                .flex()
                .items_center()
                .gap(sp(4.0))
                .cursor_pointer()
                .text_size(sp(11.0))
                .font_weight(if is_local_cur { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                .bg(rgba_color(if is_local_cur {
                    t.list_active_selection_bg
                } else {
                    sec_pill_bg
                }))
                .border_1()
                .border_color(rgba_color(if is_local_cur {
                    t.border_focus
                } else {
                    t.border_subtle
                }))
                .when(!is_local_cur, |el| {
                    el.hover(move |s| s.bg(hover_bg))
                })
                .active(move |s| s.bg(rgba_color(t.toolbar_active_bg)))
                .text_color(rgba_color(if is_local_cur {
                    t.list_active_selection_fg
                } else {
                    t.text_primary
                }))
                .on_click(cx.listener(|this, _, window, cx| {
                    this.switch_focused_host(HostId::local(), cx);
                    this.focus_active_terminal(window, cx);
                }))
                .child(color_svg_icon(os_icon_path(local_os, is_dark), ICON_ROW_PX))
                .child("Local"),
        );

        let host_count = hosts.len();
        for host in hosts.into_iter().take(12) {
            let hid = host.id.clone();
            let os_kind = self.ctx.resolve_os_icon_for_host(&hid);
            let is_cur = focused_host == host.id.as_str();
            host_btns = host_btns.child(
                div()
                    .id(SharedString::from(format!("switch-host-{}", host.id.as_str())))
                    .h(sp(22.0))
                    .px(sp(7.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .cursor_pointer()
                    .text_size(sp(11.0))
                    .font_weight(if is_cur { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                    .bg(rgba_color(if is_cur {
                        t.list_active_selection_bg
                    } else {
                        sec_pill_bg
                    }))
                    .border_1()
                    .border_color(rgba_color(if is_cur {
                        t.border_focus
                    } else {
                        t.border_subtle
                    }))
                    .when(!is_cur, |el| el.hover(move |s| s.bg(hover_bg)))
                    .active(move |s| s.bg(rgba_color(t.toolbar_active_bg)))
                    .text_color(rgba_color(if is_cur {
                        t.list_active_selection_fg
                    } else {
                        t.text_primary
                    }))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.switch_focused_host(hid.clone(), cx);
                        this.focus_active_terminal(window, cx);
                    }))
                    .child(color_svg_icon(os_icon_path(os_kind, is_dark), ICON_ROW_PX))
                    .child(SharedString::from(host.alias)),
            );
        }

        let zoom = zoom_from_window(window).clamp(0.5, 3.0);
        let max_pop_h = (self.root_height_px() - PANEL_HEADER_HEIGHT_PX * zoom - 10.0)
            .max(96.0);

        let popover = div()
            .id("terminal-grid-popover")
            .debug_selector(|| "terminal-grid-popover".to_owned())
            .occlude()
            .w(sp(288.0))
            .max_h(px(max_pop_h))
            .overflow_y_scroll()
            .p(sp(10.0))
            .rounded(px(6.0))
            .bg(rgba_color(t.menu_bg))
            .border_1()
            .border_color(rgba_color(t.menu_border))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if is_dark { 0.38 } else { 0.16 }),
                offset: point(px(0.0), px(2.0)),
                blur_radius: px(10.0),
                spread_radius: px(0.0),
            }])
            .font(ui_font())
            .flex()
            .flex_col()
            .gap(sp(8.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_mouse_down_out(cx.listener(|this, _, _window, cx| {
                this.grid_menu_open = false;
                this.matrix_hover = None;
                cx.notify();
            }))
            .child(
                div()
                    .flex()
                    .items_start()
                    .gap(sp(10.0))
                    .child(matrix_grid)
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap(sp(5.0))
                            .child(
                                div()
                                    .text_size(sp(11.0))
                                    .text_color(rgba_color(t.text_secondary))
                                    .child(format!(
                                        "{preview_r} × {preview_c} ({} panes)",
                                        (preview_r as usize) * (preview_c as usize)
                                    )),
                            )
                            .child(preset_row),
                    ),
            )
            .child(steppers)
            .child(div().w_full().h(px(1.0)).bg(rgba_color(t.border_subtle)))
            .child(
                div()
                    .id("term-popover-broadcast")
                    .h(sp(24.0))
                    .px(sp(6.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .on_click(cx.listener(|this, _, _w, cx| this.toggle_broadcast(cx)))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(sp(6.0))
                            .text_size(sp(12.0))
                            .text_color(rgba_color(t.text_primary))
                            .child(codicon(
                                icon::BROADCAST,
                                ICON_ROW_PX,
                                hsla_color(if broadcast {
                                    t.accent.ensure_min_contrast(t.menu_bg, 4.5)
                                } else {
                                    t.text_muted
                                }),
                            ))
                            .child("Sync / Broadcast Input"),
                    )
                    .child(
                        div()
                            .text_size(sp(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .px(sp(5.5))
                            .h(sp(17.0))
                            .rounded(px(3.0))
                            .flex()
                            .items_center()
                            .bg(rgba_color(if broadcast {
                                t.mode_ade_active_bg
                            } else {
                                sec_pill_bg
                            }))
                            .border_1()
                            .border_color(rgba_color(if broadcast {
                                t.mode_ade_active_border.with_alpha(0.65)
                            } else {
                                t.border_subtle
                            }))
                            .text_color(rgba_color(if broadcast {
                                t.mode_ade_active_fg
                                    .ensure_min_contrast(t.mode_ade_active_bg.blend_over(t.menu_bg), 4.8)
                            } else {
                                t.text_muted
                            }))
                            .child(if broadcast { "ON" } else { "OFF" }),
                    ),
            )
            .child(
                div()
                    .id("term-popover-auto-assign")
                    .h(sp(24.0))
                    .px(sp(6.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .text_size(sp(12.0))
                    .text_color(rgba_color(t.text_primary))
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.auto_assign_open_terminals(cx);
                        this.grid_menu_open = false;
                    }))
                    .child(codicon(icon::TERMINAL, ICON_ROW_PX, hsla_color(t.text_secondary)))
                    .child(format!("Auto-Assign Open Shells ({open_shell_count})")),
            )
            .child(
                div()
                    .id("term-popover-all-hosts")
                    .h(sp(24.0))
                    .px(sp(6.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .text_size(sp(12.0))
                    .text_color(rgba_color(t.text_primary))
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.open_all_cloud_hosts(cx);
                    }))
                    .child(codicon(
                        icon::CLOUD,
                        ICON_ROW_PX,
                        hsla_color(t.accent.ensure_min_contrast(t.menu_bg, 4.5)),
                    ))
                    .child(format!("Open All Cloud Hosts ({host_count})")),
            )
            .child(div().w_full().h(px(1.0)).bg(rgba_color(t.border_subtle)))
            .child(
                div()
                    .text_size(sp(11.0))
                    .text_color(rgba_color(t.text_muted))
                    .child("Switch Focused Pane Host"),
            )
            .child(host_btns);

        let zoom = zoom_from_window(window).clamp(0.5, 3.0);
        let anchor_x = (self.root_width_px() - 298.0 * zoom).max(8.0);
        let anchor_y = PANEL_HEADER_HEIGHT_PX * zoom + 2.0;

        div()
            .id("terminal-grid-popover-backdrop")
            .absolute()
            .inset_0()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, window, cx| {
                    cx.stop_propagation();
                    this.grid_menu_open = false;
                    this.matrix_hover = None;
                    this.focus_active_terminal(window, cx);
                    cx.notify();
                }),
            )
            .child(ClampedMenuBox::new(anchor_x, anchor_y, popover.into_any_element()))
            .into_any_element()
    }
}
