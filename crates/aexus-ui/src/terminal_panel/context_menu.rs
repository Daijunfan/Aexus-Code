//! Clamped VS Code context menus for terminal cells, shell sidebar rows, and header `⋯` overflow
//! using [`crate::components::ContextMenuSpec`].

use aexus_contract::TerminalId;
use aexus_design::geometry::DesktopPlatform;
use gpui::{AnyElement, Context, Pixels, Point, Window};

use crate::assets::icon;
use crate::components::{ContextMenuSpec, menu_action_disabled, render_context_menu};
use crate::state::BottomPanelTab;
use crate::theme::zoom_from_window;

use super::TerminalGridView;
use super::header::{
    HEADER_SHOW_COMPACT_SECONDARY_W, HEADER_SHOW_MAXIMIZE_W, HEADER_SHOW_NEW_BTN_W,
};
use super::tabs_sidebar::terminal_tab_label;

#[derive(Clone, Debug)]
pub(super) enum TerminalContextMenuKind {
    Cell {
        cell_index: usize,
        terminal_id: TerminalId,
        has_selection: bool,
    },
    Session(TerminalId),
    HeaderMore,
}

#[derive(Clone, Debug)]
pub(super) struct TerminalContextMenu {
    pub(super) kind: TerminalContextMenuKind,
    pub(super) position: Point<Pixels>,
}

impl TerminalGridView {
    pub(super) fn render_terminal_context_menu(
        &self,
        menu: &TerminalContextMenu,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let is_mac = matches!(DesktopPlatform::current(), DesktopPlatform::MacOs);
        let snap = &self.projection.snapshot;
        let broadcast = snap.grid.broadcast_input;
        let shell_count = snap.shells.len();
        let is_multi_pane = self.projection.is_multi_pane;
        let restore_fh = self
            .active_canvas_focus_handle(cx)
            .unwrap_or_else(|| self.focus_handle.clone());

        let (x, y) = (f32::from(menu.position.x), f32::from(menu.position.y));
        let mut spec = ContextMenuSpec::new(
            "terminal-context-menu-backdrop",
            x,
            y,
            cx.listener(|this, _, _w, cx| {
                this.context_menu = None;
                cx.notify();
            }),
        )
        .min_width(216.0)
        .restore_focus(Some(restore_fh));

        match &menu.kind {
            TerminalContextMenuKind::Cell {
                cell_index,
                has_selection,
                ..
            } => {
                let cell_idx = *cell_index;
                let is_zoomed = self.maximized_cell == Some(cell_idx);
                if *has_selection {
                    spec = spec.action(
                        "term-ctx-copy",
                        "Copy",
                        Some(if is_mac { "⌘C" } else { "Ctrl+Shift+C" }),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            if !this.prepare_cell_menu_action(window, cx) {
                                return;
                            }
                            this.copy_focused_canvas_selection(cx);
                            this.focus_active_terminal(window, cx);
                        }),
                    );
                } else {
                    spec = spec.item(menu_action_disabled(
                        "term-ctx-copy",
                        "Copy",
                        Some(if is_mac { "⌘C" } else { "Ctrl+Shift+C" }),
                    ));
                }
                spec = spec
                    .action(
                        "term-ctx-paste",
                        "Paste",
                        Some(if is_mac { "⌘V" } else { "Ctrl+Shift+V" }),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            if !this.prepare_cell_menu_action(window, cx) {
                                return;
                            }
                            this.paste_into_focused_canvas(cx);
                            this.focus_active_terminal(window, cx);
                        }),
                    )
                    .action(
                        "term-ctx-select-all",
                        "Select All",
                        Some(if is_mac { "⌘A" } else { "Ctrl+A" }),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            if !this.prepare_cell_menu_action(window, cx) {
                                return;
                            }
                            this.select_all_in_focused_canvas(cx);
                            this.focus_active_terminal(window, cx);
                        }),
                    )
                    .separator()
                    .action(
                        "term-ctx-find",
                        "Find in Terminal",
                        Some(if is_mac { "⌘F" } else { "Ctrl+F" }),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            if !this.prepare_cell_menu_action(window, cx) {
                                return;
                            }
                            this.open_find(window, cx);
                        }),
                    )
                    .action(
                        "term-ctx-clear",
                        "Clear Terminal",
                        Some(if is_mac { "⌘K" } else { "Ctrl+K" }),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            if !this.prepare_cell_menu_action(window, cx) {
                                return;
                            }
                            this.clear_active_terminal(cx);
                            this.focus_active_terminal(window, cx);
                        }),
                    )
                    .action(
                        "term-ctx-split-right",
                        "Split Terminal Right",
                        Some(if is_mac { "⌘\\" } else { "Ctrl+\\" }),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            if !this.prepare_cell_menu_action(window, cx) {
                                return;
                            }
                            this.split_terminal_direction(false, window, cx);
                        }),
                    )
                    .action(
                        "term-ctx-split-down",
                        "Split Terminal Down",
                        Some(if is_mac { "⌥⌘\\" } else { "Alt+Ctrl+\\" }),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            if !this.prepare_cell_menu_action(window, cx) {
                                return;
                            }
                            this.split_terminal_direction(true, window, cx);
                        }),
                    );
                if is_multi_pane {
                    spec = spec.action(
                        "term-ctx-zoom-pane",
                        if is_zoomed {
                            "Restore Terminal Grid"
                        } else {
                            "Maximize Terminal Pane"
                        },
                        Some(if is_mac { "⌥⌘↵" } else { "Alt+Ctrl+Enter" }),
                        cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            if !this.prepare_cell_menu_action(window, cx) {
                                return;
                            }
                            this.toggle_maximize_cell(cell_idx, cx);
                            this.focus_active_terminal(window, cx);
                        }),
                    );
                }
                spec = spec
                    .action(
                        "term-ctx-new",
                        "New Terminal",
                        Some("⌃~"),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.spawn_new_shell(window, cx);
                        }),
                    )
                    .separator()
                    .danger_with_icon(
                        "term-ctx-kill",
                        "Kill Terminal",
                        icon::TRASH,
                        None::<&str>,
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            if !this.prepare_cell_menu_action(window, cx) {
                                return;
                            }
                            this.kill_focused_terminal(cx);
                        }),
                    );
            }
            TerminalContextMenuKind::Session(target_tid) => {
                let focus_tid = target_tid.clone();
                let rename_tid = target_tid.clone();
                let clear_tid = target_tid.clone();
                let split_r_tid = target_tid.clone();
                let split_d_tid = target_tid.clone();
                let kill_tid = target_tid.clone();
                spec = spec
                    .action(
                        "term-tab-ctx-focus",
                        "Focus Terminal",
                        None::<&str>,
                        cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.assign_session_to_focused_cell(focus_tid.clone(), window, cx);
                        }),
                    )
                    .action_with_icon(
                        "term-tab-ctx-rename",
                        "Rename Terminal…",
                        icon::EDIT,
                        None::<&str>,
                        cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            this.begin_tab_rename(rename_tid.clone(), window, cx);
                        }),
                    )
                    .action(
                        "term-tab-ctx-clear",
                        "Clear Terminal",
                        Some(if is_mac { "⌘K" } else { "Ctrl+K" }),
                        cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            this.clear_session(&clear_tid, cx);
                            this.focus_active_terminal(window, cx);
                        }),
                    )
                    .action(
                        "term-tab-ctx-split-right",
                        "Split Terminal Right",
                        Some(if is_mac { "⌘\\" } else { "Ctrl+\\" }),
                        cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            this.assign_session_to_focused_cell(split_r_tid.clone(), window, cx);
                            this.split_terminal_direction(false, window, cx);
                        }),
                    )
                    .action(
                        "term-tab-ctx-split-down",
                        "Split Terminal Down",
                        Some(if is_mac { "⌥⌘\\" } else { "Alt+Ctrl+\\" }),
                        cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            this.assign_session_to_focused_cell(split_d_tid.clone(), window, cx);
                            this.split_terminal_direction(true, window, cx);
                        }),
                    )
                    .action(
                        "term-tab-ctx-new",
                        "New Terminal",
                        Some("⌃~"),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.spawn_new_shell(window, cx);
                        }),
                    )
                    .separator()
                    .danger_with_icon(
                        "term-tab-ctx-kill",
                        "Kill Terminal",
                        icon::TRASH,
                        None::<&str>,
                        cx.listener(move |this, _, _w, cx| {
                            cx.stop_propagation();
                            this.kill_session(kill_tid.clone(), cx);
                        }),
                    );
            }
            TerminalContextMenuKind::HeaderMore => {
                let zoom = zoom_from_window(window).clamp(0.5, 3.0);
                let logical_w = self.root_width_px() / zoom;
                let folded_new = logical_w < HEADER_SHOW_NEW_BTN_W;
                let folded_maximize = logical_w < HEADER_SHOW_MAXIMIZE_W;
                let folded_kill = logical_w < HEADER_SHOW_COMPACT_SECONDARY_W;
                let is_maximized = self.is_panel_maximized(window);
                spec = spec.min_width(240.0);
                let tab = self.ctx.bottom_panel_tab();
                if tab != BottomPanelTab::Terminal {
                    if folded_new {
                        match tab {
                            BottomPanelTab::Output => {
                                spec = spec.action(
                                    "output-more-clear", "Clear Output", None::<&str>,
                                    cx.listener(|this, _, _, cx| {
                                        this.context_menu = None;
                                        this.ctx.clear_output_logs();
                                        cx.notify();
                                    }),
                                );
                            }
                            BottomPanelTab::Problems if {
                                let (errors, warnings) = self.ctx.problem_counts();
                                errors + warnings > 0
                            } => {
                                spec = spec.action(
                                    "problems-more-clear", "Clear Problems", None::<&str>,
                                    cx.listener(|this, _, _, cx| {
                                        this.context_menu = None;
                                        this.ctx.clear_problems();
                                        cx.notify();
                                    }),
                                );
                            }
                            _ => {}
                        }
                    }
                    if folded_maximize {
                        spec = spec.action(
                            "term-more-maximize",
                            if is_maximized { "Restore Panel Size" } else { "Maximize Panel Size" },
                            None::<&str>,
                            cx.listener(|this, _, window, cx| {
                                this.context_menu = None;
                                this.toggle_maximize_panel(window, cx);
                            }),
                        );
                    }
                    return render_context_menu(spec, &t, &self.context_menu_nav, window, cx.entity_id());
                }
                if folded_new {
                    spec = spec.action(
                        "term-more-new",
                        "New Terminal",
                        Some("⌃~"),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.spawn_new_shell(window, cx);
                        }),
                    );
                }
                spec = spec
                    .action(
                        "term-more-split-right",
                        "Split Terminal Right",
                        Some(if is_mac { "⌘\\" } else { "Ctrl+\\" }),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.split_terminal_direction(false, window, cx);
                        }),
                    )
                    .action(
                        "term-more-split-down",
                        "Split Terminal Down",
                        Some(if is_mac { "⌥⌘\\" } else { "Alt+Ctrl+\\" }),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.split_terminal_direction(true, window, cx);
                        }),
                    )
                    .action(
                        "term-more-grid-layout",
                        "Configure Grid Layout…",
                        Some(if is_mac { "⌥⌘G" } else { "Alt+Ctrl+G" }),
                        cx.listener(|this, _, _w, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.toggle_grid_menu(cx);
                        }),
                    );
                spec = if broadcast {
                    spec.action_with_icon(
                        "term-more-broadcast",
                        "Broadcast Input",
                        icon::CHECK,
                        None::<&str>,
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.toggle_broadcast(cx);
                            this.focus_active_terminal(window, cx);
                        }),
                    )
                } else {
                    spec.action(
                        "term-more-broadcast",
                        "Broadcast Input",
                        None::<&str>,
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.toggle_broadcast(cx);
                            this.focus_active_terminal(window, cx);
                        }),
                    )
                };
                spec = spec
                    .separator()
                    .action(
                        "term-more-find",
                        "Find in Terminal",
                        Some(if is_mac { "⌘F" } else { "Ctrl+F" }),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.open_find(window, cx);
                        }),
                    )
                    .action(
                        "term-more-clear",
                        "Clear Terminal",
                        Some(if is_mac { "⌘K" } else { "Ctrl+K" }),
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.clear_active_terminal(cx);
                            this.focus_active_terminal(window, cx);
                        }),
                    );
                if folded_maximize {
                    spec = spec.action(
                        "term-more-maximize",
                        if is_maximized {
                            "Restore Panel Size"
                        } else {
                            "Maximize Panel Size"
                        },
                        None::<&str>,
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.toggle_maximize_panel(window, cx);
                        }),
                    );
                }
                if folded_kill && snap.shell_at_cell(self.focused_cell).is_some() {
                    spec = spec.danger_with_icon(
                        "term-more-kill",
                        "Kill Terminal",
                        icon::TRASH,
                        None::<&str>,
                        cx.listener(|this, _, _w, cx| {
                            cx.stop_propagation();
                            this.kill_focused_terminal(cx);
                        }),
                    );
                }
                if shell_count > 1 {
                    if logical_w < 420.0 {
                        spec = spec.separator();
                        let active_tid = snap.shell_at_cell(self.focused_cell).map(|s| s.id.clone());
                        for &idx in &self.projection.ordered_shell_indices {
                            let Some(sh) = snap.shells.get(idx) else { continue };
                            let tid = sh.id.clone();
                            let is_cur = active_tid.as_ref() == Some(&tid);
                            let label = terminal_tab_label(sh);
                            let label = if sh.host.is_local() { label } else {
                                format!("{} · {label}", sh.host.as_str())
                            };
                            let on_pick = cx.listener(move |this, _, window, cx| {
                                cx.stop_propagation();
                                this.context_menu = None;
                                this.assign_session_to_focused_cell(tid.clone(), window, cx);
                            });
                            spec = if is_cur {
                                spec.action_with_icon(
                                    format!("term-more-switch-{idx}"),
                                    label,
                                    icon::CHECK,
                                    None::<&str>,
                                    on_pick,
                                )
                            } else {
                                spec.action(
                                    format!("term-more-switch-{idx}"),
                                    label,
                                    None::<&str>,
                                    on_pick,
                                )
                            };
                        }
                    } else {
                        spec = spec.separator().action(
                            "term-more-toggle-list",
                            if self.tabs_sidebar_collapsed {
                                "Show Terminal List"
                            } else {
                                "Hide Terminal List"
                            },
                            None::<&str>,
                            cx.listener(|this, _, window, cx| {
                                cx.stop_propagation();
                                this.context_menu = None;
                                this.tabs_sidebar_collapsed = !this.tabs_sidebar_collapsed;
                                this.focus_active_terminal(window, cx);
                                cx.notify();
                            }),
                        );
                    }
                }
            }
        }

        render_context_menu(spec, &t, &self.context_menu_nav, window, cx.entity_id())
    }
}
