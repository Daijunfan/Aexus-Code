//! Panel-level action handlers, shortcut routing, context-menu anchoring, canvas clipboard
//! delegation for [`TerminalGridView`].

use aexus_contract::TerminalId;
use gpui::{Context, KeyDownEvent, Pixels, Point, Window, point, px};

use crate::actions::{ClearTerminal, NewTerminal};
use crate::theme::zoom_from_window;

use super::TerminalGridView;
use super::context_menu::{TerminalContextMenu, TerminalContextMenuKind};

impl TerminalGridView {
    pub(super) fn copy_focused_canvas_selection(&self, cx: &mut Context<Self>) {
        if let Some(tid) = self.focused_terminal_id()
            && let Some(slot) = self.canvases.get(&tid)
        {
            slot.entity.update(cx, |c, c_cx| {
                let _ = c.copy_selection(c_cx);
            });
        }
    }

    pub(super) fn paste_into_focused_canvas(&self, cx: &mut Context<Self>) {
        if let Some(tid) = self.focused_terminal_id()
            && let Some(slot) = self.canvases.get(&tid)
        {
            slot.entity.update(cx, |c, c_cx| c.paste_clipboard(c_cx));
        }
    }

    pub(super) fn select_all_in_focused_canvas(&self, cx: &mut Context<Self>) {
        if let Some(tid) = self.focused_terminal_id()
            && let Some(slot) = self.canvases.get(&tid)
        {
            slot.entity.update(cx, |c, c_cx| c.select_all(c_cx));
        }
    }

    pub(super) fn local_menu_position(&self, window_pos: Point<Pixels>) -> Point<Pixels> {
        let Some(root) = self.root_bounds.lock().ok().and_then(|g| *g) else {
            return point(px(16.0), px(40.0));
        };
        point(
            (window_pos.x - root.origin.x).max(px(4.0)),
            (window_pos.y - root.origin.y).max(px(4.0)),
        )
    }

    pub(super) fn open_cell_context_menu(
        &mut self,
        cell_index: usize,
        terminal_id: TerminalId,
        has_selection: bool,
        position: Point<Pixels>,
        cx: &mut Context<Self>,
    ) {
        self.focused_cell = cell_index;
        self.grid_menu_open = false;
        self.context_menu = Some(TerminalContextMenu {
            kind: TerminalContextMenuKind::Cell {
                cell_index,
                terminal_id,
                has_selection,
            },
            position: self.local_menu_position(position),
        });
        cx.notify();
    }

    /// A context menu may outlive a grid assignment. Validate the original
    /// terminal identity before any action that edits, writes, or kills it.
    pub(super) fn prepare_cell_menu_action(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(TerminalContextMenu {
            kind: TerminalContextMenuKind::Cell { cell_index, terminal_id, .. },
            ..
        }) = self.context_menu.clone()
        else {
            return false;
        };
        self.context_menu = None;
        self.sync_projection(window, cx);
        if self.is_terminal_surface_visible()
            && self.projection.snapshot.shell_at_cell(cell_index)
                .is_some_and(|s| s.id == terminal_id)
        {
            self.focused_cell = cell_index;
            true
        } else {
            self.ctx.set_status_notice("Terminal pane changed; reopen the context menu.".to_owned(), true);
            cx.notify();
            false
        }
    }

    pub(super) fn open_session_context_menu(
        &mut self,
        terminal_id: TerminalId,
        position: Point<Pixels>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.grid_menu_open = false;
        self.context_menu = Some(TerminalContextMenu {
            kind: TerminalContextMenuKind::Session(terminal_id),
            position: self.local_menu_position(position),
        });
        cx.notify();
    }

    pub(super) fn toggle_header_more_menu(
        &mut self,
        click_pos: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.grid_menu_open = false;
        if matches!(
            self.context_menu,
            Some(TerminalContextMenu {
                kind: TerminalContextMenuKind::HeaderMore,
                ..
            })
        ) {
            self.context_menu = None;
        } else {
            let zoom = zoom_from_window(window).clamp(0.5, 3.0);
            let anchor = point(click_pos.x, click_pos.y + px(12.0 * zoom));
            self.context_menu = Some(TerminalContextMenu {
                kind: TerminalContextMenuKind::HeaderMore,
                position: self.local_menu_position(anchor),
            });
        }
        cx.notify();
    }

    pub(super) fn on_action_clear(
        &mut self,
        _: &ClearTerminal,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.ctx.bottom_panel_tab() == crate::state::BottomPanelTab::Terminal {
            self.clear_active_terminal(cx);
        } else {
            cx.propagate();
        }
    }

    pub(super) fn on_action_new_terminal(
        &mut self,
        _: &NewTerminal,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.spawn_new_shell(window, cx);
    }

    pub(super) fn handle_panel_key_down(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mods = ev.keystroke.modifiers;
        let key = ev.keystroke.key.as_str();

        if key == "escape" {
            if self.context_menu.is_some() || self.grid_menu_open {
                cx.stop_propagation();
                self.context_menu = None;
                self.grid_menu_open = false;
                self.matrix_hover = None;
                self.focus_active_terminal(window, cx);
                cx.notify();
                return;
            }
            if self.find.open {
                cx.stop_propagation();
                self.close_find_bar(window, cx);
                return;
            }
        }

        // Do not route terminal shortcuts from Output/Problems to hidden PTYs.
        if self.ctx.bottom_panel_tab() != crate::state::BottomPanelTab::Terminal {
            return;
        }
        if mods.platform {
            match key {
                "f" if !mods.shift && !mods.alt => {
                    cx.stop_propagation();
                    self.open_find(window, cx);
                }
                "\\" => {
                    cx.stop_propagation();
                    self.split_terminal_direction(mods.alt, window, cx);
                }
                "[" if !mods.shift && !mods.alt => {
                    cx.stop_propagation();
                    self.cycle_focused_pane(-1, window, cx);
                }
                "]" if !mods.shift && !mods.alt => {
                    cx.stop_propagation();
                    self.cycle_focused_pane(1, window, cx);
                }
                "g" if mods.alt && !mods.shift => {
                    cx.stop_propagation();
                    self.toggle_grid_menu(cx);
                }
                "enter" if mods.alt && !mods.shift && self.projection.is_multi_pane => {
                    cx.stop_propagation();
                    self.toggle_maximize_cell(self.focused_cell, cx);
                    self.focus_active_terminal(window, cx);
                }
                _ => {}
            }
        } else {
            #[cfg(not(target_os = "macos"))]
            if mods.control && !mods.shift && !mods.alt && !mods.platform && key == "f" {
                cx.stop_propagation();
                self.open_find(window, cx);
            }
        }
    }

}
