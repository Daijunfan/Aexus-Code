//! 2D multi-pane terminal grid, pane headers, exited-shell recovery bar, and drag/swap drop
//! targets (`grid.rs`).

use std::path::Path;
use std::sync::Arc;

use aexus_contract::{HostId, TerminalSummary};
use gpui::prelude::*;
use gpui::{AnyElement, Context, MouseButton, MouseDownEvent, SharedString, div, px, rgb};

use crate::assets::{chrome_tooltip_live, codicon, color_svg_icon, icon, os_icon_path};
use crate::components::status_dot;
use crate::theme::{ICON_ROW_PX, hsla_color, rgba_color, sp};

use super::tabs_sidebar::{DragTerminalItem, DragTerminalItemGhost};
use super::{TerminalGridView, record_bounds_overlay};

impl TerminalGridView {
    pub(super) fn render_grid_container(&self, cx: &mut Context<Self>) -> AnyElement {
        let snap = &self.projection.snapshot;
        let rows = snap.grid.rows;
        let cols = snap.grid.cols;
        let is_multi_pane = self.projection.is_multi_pane;
        let total_cells = snap.grid.cell_count();
        let active_zoomed = self
            .maximized_cell
            .filter(|&idx| is_multi_pane && idx < total_cells);

        let mut grid_el = div()
            .id("terminal-grid-matrix")
            .flex_1()
            .h_full()
            .min_w_0()
            .min_h_0()
            .flex()
            .flex_col()
            .when(is_multi_pane && active_zoomed.is_none(), |el| {
                el.gap(px(1.0))
            });

        if let Some(cell_idx) = active_zoomed {
            grid_el = grid_el.child(self.render_grid_cell(cell_idx, true, cx));
        } else {
            for r in 0..(rows as usize) {
                let mut row_el = div()
                    .flex_1()
                    .w_full()
                    .min_h_0()
                    .flex()
                    .flex_row()
                    .when(is_multi_pane, |el| el.gap(px(1.0)));
                for c in 0..(cols as usize) {
                    let cell_idx = r * (cols as usize) + c;
                    row_el = row_el.child(self.render_grid_cell(cell_idx, is_multi_pane, cx));
                }
                grid_el = grid_el.child(row_el);
            }
        }

        let bounds_reg = self.ctx.bounds_registry.clone();
        let mut wrap = div()
            .id("terminal-grid-container")
            .debug_selector(|| "terminal-grid-container".to_owned())
            .relative()
            .flex_1()
            .min_w_0()
            .h_full()
            .min_h_0()
            .flex()
            .child(record_bounds_overlay(bounds_reg, "terminal-grid-container"))
            .child(grid_el);

        if self.find.open {
            wrap = wrap.child(self.render_find_bar(cx));
        }

        wrap.into_any_element()
    }

    fn render_grid_cell(
        &self,
        cell_index: usize,
        is_multi_pane: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let snap = &self.projection.snapshot;
        let broadcast = snap.grid.broadcast_input;
        let summary = snap.shell_at_cell(cell_index);
        let occupant_id = summary.map(|s| s.id.clone());
        let is_focused_cell = cell_index == self.focused_cell;

        let drop_accent = rgba_color(t.border_focus);
        let drop_tint = rgba_color(t.border_focus.with_alpha(if is_dark { 0.14 } else { 0.10 }));
        let drop_occ = occupant_id.clone();

        let mut cell = div()
            .id(SharedString::from(format!("term-cell-{cell_index}")))
            .flex_1()
            .h_full()
            .min_w(sp(60.0))
            .min_h(sp(48.0))
            .overflow_hidden()
            .flex()
            .flex_col()
            .bg(rgba_color(t.panel_bg))
            .when(is_multi_pane, |el| {
                el.border_1().border_color(rgba_color(if is_focused_cell {
                    t.border_focus
                } else {
                    t.border_subtle
                }))
            })
            .drag_over::<DragTerminalItem>(move |style, drag, _window, _cx| {
                if drag.source_cell != Some(cell_index)
                    && drop_occ.as_ref() != Some(&drag.terminal_id)
                {
                    style.border_2().border_color(drop_accent).bg(drop_tint)
                } else {
                    style
                }
            })
            .on_drop(cx.listener(
                move |this, drag: &DragTerminalItem, window, cx| {
                    this.handle_terminal_drop_on_cell(drag, cell_index, window, cx);
                },
            ))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _, _w, cx| {
                    if this.focused_cell != cell_index {
                        this.focused_cell = cell_index;
                        cx.notify();
                    }
                }),
            );

        if is_multi_pane {
            cell = cell.child(self.render_pane_header(
                cell_index,
                broadcast,
                is_focused_cell,
                summary,
                cx,
            ));
        }

        if let Some(sum) = summary {
            if let Some(slot) = self.canvases.get(&sum.id) {
                cell = cell.child(
                    div()
                        .flex_1()
                        .w_full()
                        .min_h_0()
                        .overflow_hidden()
                        .child(slot.entity.clone()),
                );
            }
            if !sum.running {
                cell = cell.child(self.render_exited_banner(cell_index, sum, cx));
            }
        } else {
            cell = cell.child(self.render_empty_cell_placeholder(cell_index, cx));
        }

        cell.into_any_element()
    }

    fn render_pane_header(
        &self,
        cell_index: usize,
        broadcast: bool,
        is_focused_cell: bool,
        summary: Option<&TerminalSummary>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let suppress_tips = self.tooltips_suppressed();
        let hover_bg = rgba_color(t.toolbar_hover_bg);
        let os_kind = summary
            .map(|s| self.ctx.resolve_os_icon_for_host(&s.host))
            .unwrap_or_else(|| self.ctx.resolve_os_icon_for_host(&HostId::local()));
        let is_running = summary.is_none_or(|s| s.running);
        let is_cell_zoomed = self.maximized_cell == Some(cell_index);
        let header_title = summary
            .map(|s| {
                if s.host.is_local() {
                    s.title.clone()
                } else {
                    format!("{} · {}", s.title, s.host.as_str())
                }
            })
            .unwrap_or_else(|| format!("Pane #{}", cell_index + 1));
        let cwd_badge = summary.and_then(|s| {
            let trimmed = s.cwd.trim();
            if trimmed.is_empty() {
                None
            } else if trimmed == "/" || trimmed == "~" {
                Some(trimmed.to_owned())
            } else {
                Path::new(trimmed)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|n| !n.is_empty())
                    .map(ToOwned::to_owned)
            }
        });
        let pane_kill_id = summary.map(|s| s.id.clone());
        let pane_drag = summary.map(|s| DragTerminalItem {
            terminal_id: s.id.clone(),
            title: header_title.clone(),
            source_cell: Some(cell_index),
            is_dark,
        });

        let mut hdr = div()
            .id(SharedString::from(format!("term-pane-hdr-{cell_index}")))
            .relative()
            .h(sp(24.0))
            .w_full()
            .px(sp(6.0))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(4.0))
            .bg(rgba_color(if is_focused_cell {
                t.surface_1
            } else {
                t.panel_bg
            }))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    if ev.click_count == 2 {
                        cx.stop_propagation();
                        this.toggle_maximize_cell(cell_index, cx);
                        this.focus_active_terminal(window, cx);
                    }
                }),
            );

        if let Some(drag_payload) = pane_drag {
            hdr = hdr.cursor_grab().on_drag(
                drag_payload,
                move |drag: &DragTerminalItem, _offset, _window, cx| {
                    let title = SharedString::from(drag.title.clone());
                    let is_dark = drag.is_dark;
                    cx.new(|_| DragTerminalItemGhost { title, is_dark })
                },
            );
        }

        if is_focused_cell || broadcast {
            hdr = hdr.child(
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .right_0()
                    .h(px(2.0))
                    .bg(rgba_color(t.border_focus)),
            );
        }

        hdr.child(
            div()
                .id(SharedString::from(format!("pane-host-btn-{cell_index}")))
                .min_w_0()
                .flex_1()
                .h(sp(20.0))
                .px(sp(4.0))
                .rounded(px(4.0))
                .flex()
                .items_center()
                .gap(sp(5.0))
                .cursor_pointer()
                .hover(move |s| s.bg(hover_bg))
                .when(!suppress_tips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        "Switch Pane Host / Grid",
                        None,
                        Arc::clone(&self.ctx),
                    ))
                })
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, ev: &MouseDownEvent, _w, cx| {
                        if ev.click_count == 1 {
                            cx.stop_propagation();
                            this.focused_cell = cell_index;
                            this.toggle_grid_menu(cx);
                        }
                    }),
                )
                .text_size(sp(12.0))
                .text_color(rgba_color(if is_focused_cell {
                    t.text_strong
                } else {
                    t.text_muted
                }))
                .child(color_svg_icon(os_icon_path(os_kind, is_dark), ICON_ROW_PX))
                .child(div().min_w_0().overflow_hidden().whitespace_nowrap().truncate().child(header_title))
                .when_some(cwd_badge, |el, folder| {
                    el.child(
                        div()
                            .min_w_0()
                            .max_w(sp(96.0))
                            .px(sp(5.0))
                            .rounded(px(3.0))
                            .bg(rgba_color(t.surface_2))
                            .text_size(sp(11.0))
                            .text_color(rgba_color(t.text_muted))
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .truncate()
                            .child(folder),
                    )
                })
                .child(status_dot(
                    if is_running { t.status_idle } else { t.text_muted },
                    6.0,
                )),
        )
        .child(
            div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(sp(2.0))
                .child(
                    div()
                        .id(SharedString::from(format!("pane-zoom-{cell_index}")))
                        .size(sp(20.0))
                        .rounded(px(4.0))
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover_bg))
                        .when(!suppress_tips, |el| {
                            el.tooltip(chrome_tooltip_live(
                                if is_cell_zoomed {
                                    "Restore Grid"
                                } else {
                                    "Maximize Pane"
                                },
                                Some("⌥⌘↵".to_owned()),
                                Arc::clone(&self.ctx),
                            ))
                        })
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, window, cx| {
                                cx.stop_propagation();
                                this.toggle_maximize_cell(cell_index, cx);
                                this.focus_active_terminal(window, cx);
                            }),
                        )
                        .child(codicon(
                            if is_cell_zoomed {
                                icon::ZOOM_OUT
                            } else {
                                icon::ZOOM_IN
                            },
                            ICON_ROW_PX,
                            hsla_color(if is_cell_zoomed {
                                t.accent
                            } else {
                                t.text_muted
                            }),
                        )),
                )
                .when_some(pane_kill_id, |el, kill_tid| {
                    el.child(
                        div()
                            .id(SharedString::from(format!("pane-kill-{cell_index}")))
                            .size(sp(20.0))
                            .rounded(px(4.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_bg))
                            .when(!suppress_tips, |el| {
                                el.tooltip(chrome_tooltip_live(
                                    "Kill Terminal",
                                    None,
                                    Arc::clone(&self.ctx),
                                ))
                            })
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _, _w, cx| {
                                    cx.stop_propagation();
                                    this.kill_session(kill_tid.clone(), cx);
                                }),
                            )
                            .child(codicon(icon::CLOSE, ICON_ROW_PX, hsla_color(t.text_muted))),
                    )
                }),
        )
        .into_any_element()
    }

    fn render_exited_banner(
        &self,
        cell_index: usize,
        sum: &TerminalSummary,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let old_tid = sum.id.clone();
        let kill_tid = sum.id.clone();
        let target_host = sum.host.clone();
        let target_cwd = Some(sum.cwd.clone());
        let code_text = match sum.exit_code {
            Some(code) => format!("Shell exited (code {code})"),
            None => "Shell process exited".to_owned(),
        };
        let btn_hover = rgba_color(t.button_hover_bg);
        let sec_hover = rgba_color(t.toolbar_hover_bg);

        div()
            .id(SharedString::from(format!("term-exited-bar-{cell_index}")))
            .h(sp(32.0))
            .w_full()
            .flex_shrink_0()
            .px(sp(12.0))
            .bg(rgba_color(t.surface_1))
            .border_t_1()
            .border_color(rgba_color(t.border_subtle))
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(8.0))
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .truncate()
                    .text_size(sp(12.0))
                    .text_color(rgba_color(t.text_muted))
                    .child(code_text),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .child(
                        div()
                            .id(SharedString::from(format!("term-restart-{cell_index}")))
                            .h(sp(22.0))
                            .px(sp(8.0))
                            .rounded(px(4.0))
                            .bg(rgba_color(t.button_bg))
                            .hover(move |s| s.bg(btn_hover))
                            .flex()
                            .items_center()
                            .cursor_pointer()
                            .text_size(sp(12.0))
                            .text_color(rgb(0xFFFFFF))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _, window, cx| {
                                    cx.stop_propagation();
                                    this.reconnect_exited_cell(
                                        cell_index,
                                        old_tid.clone(),
                                        target_host.clone(),
                                        target_cwd.clone(),
                                        window,
                                        cx,
                                    );
                                }),
                            )
                            .child("Restart Shell"),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("term-exited-close-{cell_index}")))
                            .h(sp(22.0))
                            .px(sp(8.0))
                            .rounded(px(4.0))
                            .bg(rgba_color(t.button_sec_bg))
                            .hover(move |s| s.bg(sec_hover))
                            .flex()
                            .items_center()
                            .cursor_pointer()
                            .text_size(sp(12.0))
                            .text_color(rgba_color(t.text_primary))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _, _w, cx| {
                                    cx.stop_propagation();
                                    this.kill_session(kill_tid.clone(), cx);
                                }),
                            )
                            .child("Close"),
                    ),
            )
            .into_any_element()
    }

    fn render_empty_cell_placeholder(
        &self,
        cell_index: usize,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let sec_hover = rgba_color(t.toolbar_hover_bg);
        div()
            .flex_1()
            .w_full()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(sp(6.0))
            .child(
                div()
                    .text_size(sp(12.0))
                    .text_color(rgba_color(t.text_muted))
                    .child(format!("Empty Pane #{}", cell_index + 1)),
            )
            .child(
                div()
                    .id(SharedString::from(format!("term-empty-spawn-{cell_index}")))
                    .h(sp(24.0))
                    .px(sp(10.0))
                    .rounded(px(4.0))
                    .bg(rgba_color(t.button_sec_bg))
                    .hover(move |s| s.bg(sec_hover))
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .cursor_pointer()
                    .text_size(sp(12.0))
                    .text_color(rgba_color(t.text_primary))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            this.spawn_smart_terminal_in_cell(Some(cell_index), true, window, cx);
                        }),
                    )
                    .child(codicon(icon::ADD, ICON_ROW_PX, hsla_color(t.text_primary)))
                    .child("New Shell"),
            )
            .into_any_element()
    }
}
