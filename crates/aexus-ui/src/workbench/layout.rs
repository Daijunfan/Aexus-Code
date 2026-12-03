//! 4-zone GPUI [`Render`] layout for [`super::AexusWorkbench`].
//!
//! Enforces:
//! - Restored `48px` vertical Left Activity Bar (`self.activity_bar`)
//! - Hard mode-branched Right Sidebar separation (`AdeActiveSessionsView` vs `IdeSessionsLauncherView`)
//! - Main Area mounting `EditorView`, `AgentPtyTabHost`, `MultibufferView`, `CloudHostsView`, `SurfaceView`
//! - Snap-collapse & panel-hide focus rescue + window active/blur dimming
//! - Live bounds recording on major containers (`workbench-root`, `left-sidebar-container`,
//!   `right-panel-container`, `bottom-panel-container`).

use aexus_contract::{CenterViewKind, EngineKind, PanelId, ThemeKind, WorkbenchMode, WorkspaceId};
use aexus_design::geometry::{STATUS_STRIP_HEIGHT_PX, TAB_BAR_HEIGHT_PX, TITLEBAR_HEIGHT_PX};
use aexus_design::{clamp_bottom_panel_height_zoomed, resolve_effective_sidebar_widths};
use gpui::prelude::*;
use gpui::{Context, FocusHandle, Window, div, px};

use super::{AexusWorkbench, DragTarget};
use crate::actions::{AddProject, OpenNewNativeAgentTab};
use crate::agent_pty_tab::{AGENT_CONTEXT_STRIP_HEIGHT, CODEX_MIN_VIEWPORT_HEIGHT};
use crate::chrome::bounds_probe;
use crate::state::{
    FocusTarget, OverlaySlot, WebviewViewportPayload, WorkbenchOverlay,
};
use crate::theme::{ThemePalette, ui_font};

impl AexusWorkbench {
    fn flush_deferred_window_signals(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.pending_open_omnijump {
            self.pending_open_omnijump = false;
            self.tab_context_menu = None;
            self.editor_more_menu = None;
            self.project_switcher_open = false;
            self.omni_jump.update(cx, |oj, cx| oj.open_overlay("", window, cx));
        }
        if let Some(remote) = self.pending_add_project.take() {
            if remote {
                self.ctx.open_workbench_overlay(WorkbenchOverlay::AddRemoteProjectModal);
            } else {
                self.on_add_project(&AddProject, window, cx);
            }
        }
        if let Some(ws_opt) = self.ctx.take_pending_restore_hidden_workspace() {
            let (ws_id, ws_name) = match ws_opt.and_then(|wid| {
                self.ctx
                    .workspaces()
                    .into_iter()
                    .find(|w| w.id == wid)
                    .map(|w| (w.id, w.name))
            }) {
                Some((id, name)) => (id, name),
                None => (WorkspaceId::new(""), "All Projects".to_owned()),
            };
            self.ctx.open_workbench_overlay(
                WorkbenchOverlay::RestoreHiddenSessionsModal {
                    workspace_id: ws_id,
                    workspace_name: ws_name,
                },
            );
        }

        // Sync workbench overlay state right away so any newly opened modal captures focus
        // before panel/editor/PTY focus drains below.
        let active_overlay = self.ctx.workbench_overlay();
        self.sync_workbench_overlay_state(active_overlay.as_ref(), window, cx);
        let modal_open = self.has_modal_or_overlay_open(cx);

        if self.pending_sync_active_doc {
            self.pending_sync_active_doc = false;
            self.editor_view.update(cx, |e, cx| e.sync_active_doc(window, cx));
        }
        if self.pending_focus_active_sessions {
            self.pending_focus_active_sessions = false;
            if !modal_open {
                self.ctx.set_panel_open(PanelId::Right, true);
                match self.ctx.mode() {
                    WorkbenchMode::Ade => {
                        self.ade_active_sessions_view.update(cx, |v, cx| v.refresh(cx));
                    }
                    WorkbenchMode::Ide => {
                        self.ide_sessions_launcher_view.update(cx, |v, cx| v.refresh(cx));
                    }
                }
                let fh = self.active_right_sidebar_focus_handle(cx);
                window.focus(&fh);
                self.ctx.set_focused_target(FocusTarget::RightSidebar);
            }
        }

        let ex_seq = self.ctx.focus_explorer_seq();
        if ex_seq != self.last_focus_explorer_seq {
            self.last_focus_explorer_seq = ex_seq;
            if !modal_open {
                self.ctx.set_panel_open(PanelId::Left, true);
                self.sidebar.update(cx, |s, cx| s.focus_explorer(window, cx));
                self.ctx.set_focused_target(FocusTarget::LeftSidebar);
            }
        }
        let srch_seq = self.ctx.focus_search_seq();
        if srch_seq != self.last_focus_search_seq {
            self.last_focus_search_seq = srch_seq;
            if !modal_open {
                self.ctx.set_panel_open(PanelId::Left, true);
                self.sidebar.update(cx, |s, cx| s.focus_search(window, cx));
                self.ctx.set_focused_target(FocusTarget::LeftSidebar);
            }
        }
        let scm_seq = self.ctx.focus_scm_seq();
        if scm_seq != self.last_focus_scm_seq {
            self.last_focus_scm_seq = scm_seq;
            if !modal_open {
                self.ctx.set_panel_open(PanelId::Left, true);
                self.sidebar.update(cx, |s, cx| s.focus_scm(window, cx));
                self.ctx.set_focused_target(FocusTarget::LeftSidebar);
            }
        }
        let term_seq = self.ctx.focus_terminal_seq();
        if term_seq != self.last_focus_terminal_seq {
            self.last_focus_terminal_seq = term_seq;
            if !modal_open {
                self.ctx.set_panel_open(PanelId::Bottom, true);
                self.terminal_grid.update(cx, |t, cx| t.focus_active_terminal(window, cx));
                self.ctx.set_focused_target(FocusTarget::BottomPanel);
            }
        }
        let ed_seq = self.ctx.focus_editor_seq();
        if ed_seq != self.last_focus_editor_seq {
            self.last_focus_editor_seq = ed_seq;
            if !modal_open {
                self.restore_primary_focus(window, cx);
            }
        }
        let pty_seq = self.ctx.focus_agent_pty_seq();
        if pty_seq != self.last_focus_agent_pty_seq {
            self.last_focus_agent_pty_seq = pty_seq;
            if !modal_open
                && matches!(self.ctx.active_center_view(), CenterViewKind::Session { .. })
            {
                self.agent_pty_host.update(cx, |host, cx| {
                    host.focus_active_pty(window, cx);
                });
                self.ctx.set_focused_target(FocusTarget::AgentPtyTab);
            }
            self.last_focus_agent_pty_seq = self.ctx.focus_agent_pty_seq();
        }
        let gtl_seq = self.ctx.go_to_line_seq();
        if gtl_seq != self.last_go_to_line_seq {
            self.last_go_to_line_seq = gtl_seq;
            self.editor_view.update(cx, |e, cx| e.open_go_to_line(window, cx));
        }
        let ns_seq = self.ctx.new_session_seq();
        if ns_seq != self.last_new_session_seq {
            self.last_new_session_seq = ns_seq;
            self.on_open_new_native_agent_tab(&OpenNewNativeAgentTab, window, cx);
        }
    }
    fn reconcile_occlusion_slots(&self, cx: &gpui::App) {
        let occ = &self.ctx.occlusion;
        occ.set_slot(
            OverlaySlot::WorkbenchOverlay,
            self.ctx.workbench_overlay().is_some(),
        );
        occ.set_slot(OverlaySlot::OmniJump, self.omni_jump.read(cx).is_open());
        occ.set_slot(
            OverlaySlot::DirtyCloseModal,
            self.pending_dirty_close.is_some(),
        );
        occ.set_slot(OverlaySlot::TabContextMenu, self.tab_context_menu.is_some());
        occ.set_slot(OverlaySlot::EditorMoreMenu, self.editor_more_menu.is_some());
        occ.set_slot(OverlaySlot::ProjectSwitcher, self.project_switcher_open);
        occ.set_slot(
            OverlaySlot::SettingsMenu,
            self.activity_bar.read(cx).is_settings_menu_open(),
        );
    }

    fn sync_webview_visibility_for_center_view(
        &mut self,
        active_center: &CenterViewKind,
        zoom: f32,
        cx: &gpui::App,
    ) {
        let is_webview_session = match active_center {
            CenterViewKind::Session { session_id } => self.ctx.is_session_using_webview(session_id),
            _ => false,
        };
        if is_webview_session {
            self.webview_hidden_for_non_session = false;
            return;
        }
        if !self.webview_hidden_for_non_session {
            self.webview_hidden_for_non_session = true;
            self.agent_pty_host.read(cx).clear_cached_webview_viewport();
            if let Some(bridge) = self.ctx.webview_bridge() {
                for sid in bridge.active_webview_session_ids() {
                    bridge.sync_viewport(WebviewViewportPayload {
                        session_id: sid,
                        x: 0.0,
                        y: 0.0,
                        width: 0.0,
                        height: 0.0,
                        zoom,
                        visible: false,
                    });
                }
            }
        }
    }
}

impl Render for AexusWorkbench {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let zoom = self.ctx.zoom_level();
        if (self.applied_zoom - zoom).abs() > 0.001 {
            if self.applied_zoom > 0.01 {
                let prev = self.applied_zoom;
                self.apply_zoom_transition(prev, zoom, window);
            } else {
                window.set_rem_size(px(16.0 * zoom));
                self.applied_zoom = zoom;
            }
        }

        if !self.window_activation_subscribed {
            self.window_activation_subscribed = true;
            let sub = cx.observe_window_activation(window, |this, window, cx| {
                if !window.is_window_active() {
                    this.finish_sash_drag(window, cx);
                }
                this.activity_bar.update(cx, |_, cx| cx.notify());
                this.titlebar.update(cx, |_, cx| cx.notify());
                this.status_bar.update(cx, |_, cx| cx.notify());
                cx.notify();
            });
            let eg_fh = self.editor_group_focus_handle.clone();
            let focus_in = cx.on_focus_in(&eg_fh, window, |_, _, cx| cx.notify());
            let focus_out = cx.on_focus_out(&eg_fh, window, |_, _, _, cx| cx.notify());
            self._subscriptions.extend([sub, focus_in, focus_out]);
        }

        let _ = self.sync_external_layout_state(cx);
        if self.ctx.doc_store.active_document().as_ref() != self.mru_tab_order.first() {
            self.record_active_doc_mru();
        }
        self.flush_deferred_window_signals(window, cx);
        self.reconcile_empty_editor_center_view();

        let theme = self.ctx.theme();
        let palette = ThemePalette::from_tokens(theme);
        let layout = self.ctx.layout_state();
        let mode = layout.mode;
        let is_dark = layout.theme == ThemeKind::Dark;
        let mem = layout.active_memory().clone();

        // Focus rescue whenever a focused panel collapses or active center view changes
        let modal_or_overlay_open = self.has_modal_or_overlay_open(cx);
        self.reconcile_occlusion_slots(cx);
        let now_occluded = self.ctx.occlusion.is_occluded();
        if self.last_occluded != now_occluded {
            self.last_occluded = now_occluded;
            if matches!(mem.active_center_view, CenterViewKind::Session { .. }) {
                self.agent_pty_host.update(cx, |host, cx| {
                    host.clear_cached_webview_viewport();
                    cx.notify();
                });
            }
        }
        self.sync_webview_visibility_for_center_view(&mem.active_center_view, zoom, cx);
        if !modal_or_overlay_open {
            let left_hidden = !mem.left_open
                && self.sidebar.read(cx).focus_handle().contains_focused(window, cx);
            let bottom_hidden = !mem.bottom_open
                && self.terminal_grid.read(cx).focus_handle().contains_focused(window, cx);
            let right_hidden = !mem.right_open
                && (self.ade_active_sessions_view.read(cx).focus_handle().contains_focused(window, cx)
                    || self.ide_sessions_launcher_view.read(cx).focus_handle().contains_focused(window, cx));
            if left_hidden || bottom_hidden || right_hidden {
                self.restore_primary_focus(window, cx);
            }
        }
        if self.last_center_view.as_ref() != Some(&mem.active_center_view) {
            let had_prev = self.last_center_view.is_some();
            let switched_to_special = !matches!(mem.active_center_view, CenterViewKind::Editor);
            self.last_center_view = Some(mem.active_center_view.clone());
            // Explicit center focus requests have already been drained above.
            // Keep keyboard focus in a still-visible panel for passive center
            // changes; a background session selection must not steal its input.
            let visible_panel_focused = (mem.left_open
                && self.sidebar.read(cx).focus_handle().contains_focused(window, cx))
                || (mem.bottom_open
                    && self.terminal_grid.read(cx).focus_handle().contains_focused(window, cx))
                || (mem.right_open
                    && self.active_right_sidebar_focus_handle(cx).contains_focused(window, cx));
            if (had_prev || switched_to_special)
                && !modal_or_overlay_open
                && !visible_panel_focused
            {
                self.restore_primary_focus(window, cx);
            }
        }

        // Sync chrome tooltip suppression cleanly with open menus / popovers / overlays (`C-9`).
        self.titlebar
            .update(cx, |tb, cx| tb.set_suppress_tooltips(modal_or_overlay_open, cx));
        self.activity_bar
            .update(cx, |ab, cx| ab.set_suppress_tooltips(modal_or_overlay_open, cx));
        self.status_bar
            .update(cx, |sb, cx| sb.set_suppress_tooltips(modal_or_overlay_open, cx));

        // Clear stale sash hover states when panel open state changes
        let cur_open = (mem.left_open, mem.bottom_open, mem.right_open);
        if let Some((pl, pb, pr)) = self.last_panel_open_state {
            for (changed, panel) in [
                (pl != mem.left_open, PanelId::Left),
                (pb != mem.bottom_open, PanelId::Bottom),
                (pr != mem.right_open, PanelId::Right),
            ] {
                if changed {
                    if self.hovered_sash == Some(panel) { self.hovered_sash = None; }
                    if self.sash_hover_visible == Some(panel) { self.sash_hover_visible = None; }
                    self.sash_hover_seq = self.sash_hover_seq.wrapping_add(1);
                }
            }
        }
        self.last_panel_open_state = Some(cur_open);

        let win_w: f32 = window.bounds().size.width.into();
        let win_h: f32 = window.bounds().size.height.into();
        if (win_w - self.last_reported_window_size.0).abs() > 0.5
            || (win_h - self.last_reported_window_size.1).abs() > 0.5
        {
            self.last_reported_window_size = (win_w, win_h);
            self.ctx.report_window_size(win_w, win_h);
        }

        let (eff_left_w, eff_right_w) = resolve_effective_sidebar_widths(
            win_w,
            zoom,
            mem.left_open,
            mem.left_width,
            mem.right_open,
            mem.right_width,
        );
        let mut eff_bottom_h = if self.dragging.is_some() {
            mem.bottom_height
        } else {
            clamp_bottom_panel_height_zoomed(mem.bottom_height, win_h, zoom)
        };
        if mem.bottom_open
            && let CenterViewKind::Session { session_id } = &mem.active_center_view
            && !self.terminal_grid.read(cx).is_panel_maximized(window)
            && self.ctx.cached_sessions().iter().any(|session| {
                &session.id == session_id && session.engine == EngineKind::Codex && session.host.is_local()
            })
            && self.ctx.is_session_using_webview(session_id)
        {
            let available = (win_h
                - (TITLEBAR_HEIGHT_PX * zoom).max(34.0)
                - (STATUS_STRIP_HEIGHT_PX * zoom).max(20.0)
                - (TAB_BAR_HEIGHT_PX + AGENT_CONTEXT_STRIP_HEIGHT) * zoom
                - 1.0).max(0.0);
            let compact_terminal_h = (available / 4.0).min(110.0);
            eff_bottom_h = eff_bottom_h.min(
                (available - CODEX_MIN_VIEWPORT_HEIGHT * zoom).max(compact_terminal_h),
            );
        }

        let ab_w = if self.ctx.activity_bar_visible() {
            aexus_design::geometry::ACTIVITY_BAR_WIDTH * zoom
        } else {
            0.0
        };
        let center_w_px = (win_w - ab_w - eff_left_w - eff_right_w).max(160.0);
        let center_h_px = win_h
            - zoom * (aexus_design::geometry::TITLEBAR_HEIGHT + aexus_design::geometry::STATUS_BAR_HEIGHT + aexus_design::geometry::TAB_BAR_HEIGHT)
            - if mem.bottom_open { eff_bottom_h } else { 0.0 };

        // Main Area mounting: Editor / Welcome, Native Agent PTY Tab Host, Multibuffer, CloudHosts, Surface
        let has_open_doc = self.ctx.doc_store.active_document().is_some();
        let center_main = match &mem.active_center_view {
            CenterViewKind::Editor => {
                if has_open_doc {
                    self.editor_view.clone().into_any_element()
                } else {
                    self.render_empty_editor_watermark(&theme, is_dark, center_w_px, center_h_px, zoom, cx)
                }
            }
            CenterViewKind::Session { .. } => self.agent_pty_host.clone().into_any_element(),
            CenterViewKind::Multibuffer | CenterViewKind::MultiDiff => {
                self.multibuffer_view.clone().into_any_element()
            }
            CenterViewKind::CloudHosts => self.cloud_hosts_view.clone().into_any_element(),
            CenterViewKind::Surface { .. } => self.surface_view.clone().into_any_element(),
        };

        let is_focused = |fh: &FocusHandle| fh.is_focused(window) || fh.contains_focused(window, cx);
        let center_focused = match &mem.active_center_view {
            CenterViewKind::Editor => {
                is_focused(&self.editor_view.read(cx).focus_handle())
                    || (!has_open_doc && self.focus_handle.is_focused(window))
            }
            CenterViewKind::Session { .. } => is_focused(&self.agent_pty_host.read(cx).focus_handle()),
            CenterViewKind::Multibuffer | CenterViewKind::MultiDiff => {
                is_focused(&self.multibuffer_view.read(cx).focus_handle())
            }
            CenterViewKind::CloudHosts => is_focused(&self.cloud_hosts_view.read(cx).focus_handle()),
            CenterViewKind::Surface { .. } => is_focused(&self.surface_view.read(cx).focus_handle()),
        };
        let editor_group_active = window.is_window_active()
            && (is_focused(&self.editor_group_focus_handle) || center_focused);
        self.last_editor_group_active = editor_group_active;

        let mut editor_group = div()
            .track_focus(&self.editor_group_focus_handle)
            .flex_1()
            .w_full()
            .min_h_0()
            .min_w_0()
            .flex()
            .flex_col()
            .overflow_hidden()
            .bg(palette.editor_bg());
        if let Some(tab_bar) = self.render_center_tab_bar(
            &theme,
            is_dark,
            editor_group_active,
            &mem.active_center_view,
            center_w_px / zoom,
            window,
            cx,
        ) {
            editor_group = editor_group.child(tab_bar);
        }
        editor_group = editor_group.child(
            div().flex_1().w_full().min_h_0().min_w_0().overflow_hidden().child(center_main),
        );

        let mut center_col = div()
            .relative()
            .flex_1()
            .h_full()
            .min_w_0()
            .flex()
            .flex_col()
            .overflow_hidden()
            .child(editor_group);

        if mem.bottom_open {
            center_col = center_col
                .child(div().id("sash-bottom").w_full().h(px(1.0)).flex_shrink_0().bg(palette.border_subtle()))
                .child(
                    div()
                        .id("bottom-panel-container")
                        .debug_selector(|| "bottom-panel-container".to_owned())
                        .relative()
                        .w_full()
                        .h(px(eff_bottom_h))
                        .flex_shrink_0()
                        .overflow_hidden()
                        .child(bounds_probe("bottom-panel-container", &self.ctx.bounds_registry))
                        .child(self.terminal_grid.clone()),
                );
        } else {
            self.ctx.bounds_registry.remove_bounds("bottom-panel-container");
        }
        center_col = center_col.child(
            self.render_bottom_sash_overlay(mem.bottom_open, eff_bottom_h, palette, zoom, cx),
        );

        // Middle 4-zone body row: [ActivityBar] [LeftSidebar] [CenterCol] [RightSidebar] + Sashes
        let mut body_row = div()
            .relative()
            .flex_1()
            .w_full()
            .min_h_0()
            .flex()
            .flex_row()
            .overflow_hidden()
            .child(self.activity_bar.clone());

        if mem.left_open {
            body_row = body_row
                .child(
                    div()
                        .id("left-sidebar-container")
                        .debug_selector(|| "left-sidebar-container".to_owned())
                        .relative()
                        .w(px(eff_left_w))
                        .h_full()
                        .flex_shrink_0()
                        .overflow_hidden()
                        .child(bounds_probe("left-sidebar-container", &self.ctx.bounds_registry))
                        .child(self.sidebar.clone()),
                )
                .child(div().id("sash-left").w(px(1.0)).h_full().flex_shrink_0().bg(palette.border_subtle()));
        } else {
            self.ctx.bounds_registry.remove_bounds("left-sidebar-container");
        }

        body_row = body_row.child(center_col);

        if mem.right_open {
            // HARD RIGHT-SIDEBAR SEPARATION (CRIT-03 fixed — ZERO mirroring!)
            let right_sidebar_view = match mode {
                WorkbenchMode::Ade => {
                    self.ctx
                        .bounds_registry
                        .remove_bounds("ide-right-sessions-launcher");
                    self.ade_active_sessions_view.clone().into_any_element()
                }
                WorkbenchMode::Ide => {
                    self.ctx
                        .bounds_registry
                        .remove_bounds("ade-right-active-sessions");
                    self.ide_sessions_launcher_view.clone().into_any_element()
                }
            };
            body_row = body_row
                .child(div().id("sash-right").w(px(1.0)).h_full().flex_shrink_0().bg(palette.border_subtle()))
                .child(
                    div()
                        .id("right-panel-container")
                        .debug_selector(|| "right-panel-container".to_owned())
                        .relative()
                        .w(px(eff_right_w))
                        .h_full()
                        .flex_shrink_0()
                        .overflow_hidden()
                        .child(bounds_probe("right-panel-container", &self.ctx.bounds_registry))
                        .child(right_sidebar_view),
                );
        } else {
            self.ctx.bounds_registry.remove_bounds("right-panel-container");
            self.ctx
                .bounds_registry
                .remove_bounds("ide-right-sessions-launcher");
            self.ctx
                .bounds_registry
                .remove_bounds("ade-right-active-sessions");
        }

        for sash in self.render_vertical_sash_overlays(
            (mem.left_open, eff_left_w),
            (mem.right_open, eff_right_w),
            palette,
            zoom,
            cx,
        ) {
            body_row = body_row.child(sash);
        }

        let mut root = Self::attach_action_handlers(
            div()
                .id("workbench-root")
                .debug_selector(|| "workbench-root".to_owned())
                .key_context("Workbench")
                .track_focus(&self.focus_handle)
                .on_key_down(cx.listener(Self::handle_root_key_down))
                .on_mouse_move(cx.listener(Self::handle_sash_mouse_move))
                .on_mouse_up(gpui::MouseButton::Left, cx.listener(Self::handle_sash_mouse_up))
                .on_mouse_up_out(gpui::MouseButton::Left, cx.listener(Self::handle_sash_mouse_up)),
            cx,
        )
        .relative()
        .when_some(self.dragging, |el, target| match target {
            DragTarget::Left
            | DragTarget::Right
            | DragTarget::LeftPullOut { .. }
            | DragTarget::RightPullOut { .. } => el.cursor_col_resize(),
            DragTarget::Bottom | DragTarget::BottomPullOut { .. } => el.cursor_row_resize(),
        })
        .font(ui_font())
        .size_full()
        .flex()
        .flex_col()
        .overflow_hidden()
        .bg(palette.window_bg())
        .text_color(palette.text_primary())
        .child(bounds_probe("workbench-root", &self.ctx.bounds_registry))
        .child(self.titlebar.clone())
        .child(body_row)
        .child(self.status_bar.clone())
        .child(self.omni_jump.clone());

        if let Some(menu) = &self.tab_context_menu {
            root = root.child(gpui::deferred(self.render_tab_context_menu(menu, &theme, window, cx)));
        } else {
            self.tab_context_menu_nav.mark_closed();
        }
        if let Some(anchor) = self.editor_more_menu {
            root = root.child(gpui::deferred(self.render_editor_more_menu(anchor, &theme, window, cx)));
        } else {
            self.editor_more_menu_nav.mark_closed();
        }
        if self.project_switcher_open {
            root = root.child(self.render_project_switcher_popover(&theme, cx));
        }
        if let Some(prompt) = &self.pending_dirty_close {
            root = root.child(gpui::deferred(self.render_dirty_close_modal(prompt, &theme, window, cx)));
        } else {
            self.dirty_modal_nav.mark_closed();
        }
        if let Some(overlay) = self.ctx.workbench_overlay() {
            root = root.child(gpui::deferred(
                self.render_workbench_overlay(overlay, &theme, window, cx),
            ));
        }

        root
    }
}
