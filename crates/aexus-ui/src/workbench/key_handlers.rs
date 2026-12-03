//! Global GPUI action handlers & keyboard routing for [`super::AexusWorkbench`].
//!
//! Wires all 90+ GPUI actions (zoom, tabs, panels, IDE/ADE mode, Add Project, Native Agent PTY
//! launch, Active Sessions focus, Activity Bar toggle, OmniJump, and scoped editor/multibuffer
//! forwarding) calling ONLY the locked Wave 3 child view methods.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use aexus_contract::{CenterViewKind, EngineKind, HostId, PanelId, WorkbenchMode, WorkspaceId};
use aexus_design::{
    clamp_bottom_panel_height_zoomed, clamp_left_sidebar_width_zoomed,
    clamp_right_panel_manual_width_zoomed,
};
use aexus_fs::omni_jump::OmniPrefix;
use gpui::prelude::*;
use gpui::{
    ClipboardItem, Context, Div, KeyDownEvent, PathPromptOptions, Stateful, Window, px,
};

use super::AexusWorkbench;
use crate::actions::*;
use crate::components::platform_open::reveal_in_file_manager;
use crate::state::{
    BottomPanelTab, CenterTabEntry, FocusTarget, LeftIdeView, UiRefreshEvent, WorkbenchOverlay,
};

impl AexusWorkbench {
    /// Attaches all global GPUI workbench action listeners to the root container.
    pub(super) fn attach_action_handlers(
        root: Stateful<Div>,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        root.on_action(cx.listener(|_, _: &QuitApp, _, cx| cx.quit()))
            .on_action(cx.listener(|this, _: &ZoomIn, w, cx| this.change_zoom(w, cx, |c| { let _ = c.zoom_in(); })))
            .on_action(cx.listener(|this, _: &ZoomOut, w, cx| this.change_zoom(w, cx, |c| { let _ = c.zoom_out(); })))
            .on_action(cx.listener(|this, _: &ZoomReset, w, cx| this.change_zoom(w, cx, |c| { let _ = c.reset_zoom(); })))
            .on_action(cx.listener(Self::on_toggle_mode))
            .on_action(cx.listener(|this, action: &CloseEditorTab, window, cx| {
                this.request_close_entries(vec![CenterTabEntry::Document(action.0.clone())], None, window, cx);
            }))
            .on_action(cx.listener(|this, _: &ToggleTheme, _, cx| { this.ctx.toggle_theme(); cx.notify(); }))
            .on_action(cx.listener(|this, _: &ToggleActivityBar, _, cx| { this.ctx.toggle_activity_bar(); cx.notify(); }))
            .on_action(cx.listener(Self::on_toggle_left))
            .on_action(cx.listener(Self::on_toggle_bottom))
            .on_action(cx.listener(|this, _: &ToggleProblemsPanel, w, cx| this.toggle_bottom_tab(BottomPanelTab::Problems, w, cx)))
            .on_action(cx.listener(|this, _: &ToggleOutputPanel, w, cx| this.toggle_bottom_tab(BottomPanelTab::Output, w, cx)))
            .on_action(cx.listener(Self::on_toggle_right))
            .on_action(cx.listener(Self::on_toggle_and_focus_terminal))
            .on_action(cx.listener(Self::on_new_terminal))
            .on_action(cx.listener(|this, _: &ClearTerminal, w, cx| {
                if this.has_modal_or_overlay_open(cx) { return; }
                if this.ctx.layout_state().active_memory().bottom_open
                    && this.ctx.bottom_panel_tab() == BottomPanelTab::Terminal
                    && this.terminal_grid.read(cx).focus_handle().contains_focused(w, cx)
                {
                    this.terminal_grid.update(cx, |t, cx| t.clear_active_terminal(cx));
                } else {
                    this.ctx.set_status_notice("Focus a terminal before clearing it", false);
                }
                cx.notify();
            }))
            .on_action(cx.listener(|this, _: &NewAiSession, w, cx| this.on_open_new_native_agent_tab(&OpenNewNativeAgentTab, w, cx)))
            .on_action(cx.listener(Self::on_open_new_native_agent_tab))
            .on_action(cx.listener(Self::on_next_pending_ai_session))
            .on_action(cx.listener(Self::on_focus_active_sessions))
            .on_action(cx.listener(Self::on_add_project))
            .on_action(cx.listener(Self::on_add_remote_project))
            .on_action(cx.listener(Self::on_restore_hidden_sessions))
            .on_action(cx.listener(Self::on_open_omnijump))
            .on_action(cx.listener(Self::on_open_quick_file))
            .on_action(cx.listener(Self::on_open_command_palette))
            .on_action(cx.listener(|this, _: &GoToSymbol, w, cx| this.open_omnijump_with("#", OmniPrefix::All, w, cx)))
            .on_action(cx.listener(Self::on_open_multidiff))
            .on_action(cx.listener(Self::on_open_cloud_hosts))
            .on_action(cx.listener(|this, _: &FocusExplorer, w, cx| this.focus_ide_sidebar_view(LeftIdeView::Explorer, w, cx)))
            .on_action(cx.listener(|this, _: &FocusSearch, w, cx| this.focus_ide_sidebar_view(LeftIdeView::Search, w, cx)))
            .on_action(cx.listener(|this, _: &FocusSourceControl, w, cx| this.focus_ide_sidebar_view(LeftIdeView::SourceControl, w, cx)))
            .on_action(cx.listener(Self::on_go_to_line))
            .on_action(cx.listener(|this, _: &NavigateBack, w, cx| if this.ctx.navigate_back() { this.restore_primary_focus(w, cx); cx.notify(); }))
            .on_action(cx.listener(|this, _: &NavigateForward, w, cx| if this.ctx.navigate_forward() { this.restore_primary_focus(w, cx); cx.notify(); }))
            .on_action(cx.listener(|this, _: &FocusCurrentProject, _, cx| if let Some(ws) = this.ctx.current_workspace() { this.ctx.focus_workspace(&ws.id); cx.notify(); }))
            .on_action(cx.listener(|this, _: &ProjectGoHome, _, cx| { this.ctx.unfocus_workspace(); cx.notify(); }))
            .on_action(cx.listener(|this, _: &ProjectGoForward, _, cx| { this.ctx.go_forward_workspace(); cx.notify(); }))
            .on_action(cx.listener(Self::on_new_untitled_file))
            .on_action(cx.listener(Self::on_open_file_or_folder))
            .on_action(cx.listener(Self::on_save_active_file))
            .on_action(cx.listener(Self::on_save_as))
            .on_action(cx.listener(|this, _: &SaveAllMultibuffer, _, cx| {
                this.multibuffer_view.update(cx, |m, cx| m.save_all_modified(cx));
                this.ctx.save_all_documents_async();
                cx.notify();
            }))
            .on_action(cx.listener(Self::on_reload_file_from_disk))
            .on_action(cx.listener(Self::on_copy_active_file_path))
            .on_action(cx.listener(Self::on_reveal_active_file_in_finder))
            .on_action(cx.listener(Self::on_close_active_tab))
            .on_action(cx.listener(Self::on_close_other_tabs))
            .on_action(cx.listener(Self::on_close_saved_tabs))
            .on_action(cx.listener(Self::on_close_all_tabs))
            .on_action(cx.listener(Self::on_pin_active_tab))
            .on_action(cx.listener(|this, _: &ReopenClosedTab, w, cx| if this.ctx.reopen_closed_tab() { this.restore_primary_focus(w, cx); cx.notify(); }))
            .on_action(cx.listener(|this, _: &NextTab, w, cx| if let Some(e) = this.ctx.activate_next_center_tab() { this.activate_tab_entry(&e, w, cx); }))
            .on_action(cx.listener(|this, _: &PrevTab, w, cx| if let Some(e) = this.ctx.activate_prev_center_tab() { this.activate_tab_entry(&e, w, cx); }))
            .on_action(cx.listener(Self::on_mru_next_tab))
            .on_action(cx.listener(Self::on_mru_prev_tab))
            .on_action(cx.listener(|this, _: &SelectTab1, w, cx| this.select_tab_by_number(1, w, cx)))
            .on_action(cx.listener(|this, _: &SelectTab2, w, cx| this.select_tab_by_number(2, w, cx)))
            .on_action(cx.listener(|this, _: &SelectTab3, w, cx| this.select_tab_by_number(3, w, cx)))
            .on_action(cx.listener(|this, _: &SelectTab4, w, cx| this.select_tab_by_number(4, w, cx)))
            .on_action(cx.listener(|this, _: &SelectTab5, w, cx| this.select_tab_by_number(5, w, cx)))
            .on_action(cx.listener(|this, _: &SelectTab6, w, cx| this.select_tab_by_number(6, w, cx)))
            .on_action(cx.listener(|this, _: &SelectTab7, w, cx| this.select_tab_by_number(7, w, cx)))
            .on_action(cx.listener(|this, _: &SelectTab8, w, cx| this.select_tab_by_number(8, w, cx)))
            .on_action(cx.listener(|this, _: &SelectTab9, w, cx| this.select_tab_by_number(9, w, cx)))
            .on_action(cx.listener(Self::on_editor_find))
            .on_action(cx.listener(Self::on_editor_find_replace))
            .on_action(cx.listener(|this, _: &ToggleWordWrap, _, cx| { this.ctx.toggle_word_wrap(); cx.notify(); }))
            .on_action(cx.listener(|this, _: &CycleIndentation, _, cx| { this.ctx.cycle_editor_indentation(); cx.notify(); }))
            .on_action(cx.listener(|this, a: &EditorUndo, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &EditorRedo, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &EditorCut, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &EditorCopy, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &EditorPaste, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &EditorSelectAll, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &ToggleLineComment, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &SelectLine, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &SelectNextOccurrence, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &MoveLineUp, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &MoveLineDown, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &DuplicateLineUp, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &DuplicateLineDown, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &DeleteLine, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &InsertLineBelow, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &InsertLineAbove, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &TrimTrailingWhitespace, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &SortLinesAscending, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &TransformToUppercase, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &TransformToLowercase, w, cx| this.forward_editor_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &NextDiffHunk, w, cx| this.forward_multibuffer_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &PrevDiffHunk, w, cx| this.forward_multibuffer_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &AddDiffReviewNote, w, cx| this.forward_multibuffer_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &SendDiffReviewBasket, w, cx| this.forward_multibuffer_action(a, w, cx)))
            .on_action(cx.listener(|this, a: &ManageDiffReviewBasket, w, cx| this.forward_multibuffer_action(a, w, cx)))
    }

    pub(super) fn handle_root_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if ev.keystroke.key == "escape" {
            if self.ctx.workbench_overlay().is_some() {
                cx.stop_propagation();
                self.dismiss_workbench_overlay(window, cx);
                return;
            }
            // Clear all transient menu state even if more than one slot was set.
            let dismissed = self.tab_context_menu.take().is_some()
                | self.editor_more_menu.take().is_some()
                | std::mem::take(&mut self.project_switcher_open);
            if dismissed {
                cx.stop_propagation();
                self.tab_context_menu_nav.mark_closed();
                self.editor_more_menu_nav.mark_closed();
                self.restore_primary_focus(window, cx);
                cx.notify();
            }
        }
    }

    // --- Zoom & Mode ---

    pub(super) fn apply_zoom_transition(&mut self, prev: f32, next: f32, window: &mut Window) {
        window.set_rem_size(px(16.0 * next));
        let ratio = next / if prev > 0.01 { prev } else { 1.0 };
        if (ratio - 1.0).abs() > 0.001 {
            let (win_w, win_h): (f32, f32) = (window.bounds().size.width.into(), window.bounds().size.height.into());
            if let Ok(mut layout) = self.ctx.layout.write() {
                let layout = &mut *layout;
                for m in [&mut layout.ide, &mut layout.ade] {
                    m.left_width = clamp_left_sidebar_width_zoomed(m.left_width * ratio, win_w, next);
                    m.right_width = clamp_right_panel_manual_width_zoomed(m.right_width * ratio, win_w, next);
                    m.bottom_height = clamp_bottom_panel_height_zoomed(m.bottom_height * ratio, win_h, next);
                }
                layout.bump_epoch();
            }
            self.ctx.persist_layout();
        }
        self.applied_zoom = next;
    }

    fn change_zoom(&mut self, window: &mut Window, cx: &mut Context<Self>, f: impl FnOnce(&crate::state::WorkbenchContext)) {
        let prev = self.ctx.zoom_level();
        f(&self.ctx);
        let next = self.ctx.zoom_level();
        self.apply_zoom_transition(prev, next, window);
        cx.notify();
    }

    pub(super) fn on_toggle_mode(&mut self, _: &ToggleMode, window: &mut Window, cx: &mut Context<Self>) {
        let left_had = self.sidebar.read(cx).focus_handle().contains_focused(window, cx);
        let bottom_had = self.terminal_grid.read(cx).focus_handle().contains_focused(window, cx);
        let right_had = self.active_right_sidebar_focus_handle(cx).contains_focused(window, cx);
        self.ctx.toggle_mode();
        let layout = self.ctx.layout_state();
        let mem = layout.active_memory();
        if (left_had && !mem.left_open) || (bottom_had && !mem.bottom_open) || (right_had && !mem.right_open) {
            self.restore_primary_focus(window, cx);
        } else if right_had && mem.right_open {
            let fh = self.active_right_sidebar_focus_handle(cx);
            window.focus(&fh);
        }
        self.ade_active_sessions_view.update(cx, |v, cx| v.refresh(cx));
        self.ide_sessions_launcher_view.update(cx, |v, cx| v.refresh(cx));
        cx.notify();
    }

    // --- Panels & Terminals ---

    pub(super) fn on_toggle_left(&mut self, _: &ToggleLeftPanel, window: &mut Window, cx: &mut Context<Self>) {
        let had = self.sidebar.read(cx).focus_handle().contains_focused(window, cx);
        self.ctx.toggle_panel(PanelId::Left);
        if !self.ctx.layout_state().active_memory().left_open && had {
            self.restore_primary_focus(window, cx);
        }
        cx.notify();
    }

    pub(super) fn on_toggle_bottom(&mut self, _: &ToggleBottomPanel, window: &mut Window, cx: &mut Context<Self>) {
        let had = self.terminal_grid.read(cx).focus_handle().contains_focused(window, cx);
        self.ctx.toggle_panel(PanelId::Bottom);
        if self.ctx.layout_state().active_memory().bottom_open {
            self.terminal_grid.update(cx, |t, cx| t.focus_active_terminal(window, cx));
            self.ctx.set_focused_target(FocusTarget::BottomPanel);
        } else if had {
            self.restore_primary_focus(window, cx);
        }
        cx.notify();
    }

    fn toggle_bottom_tab(&mut self, tab: BottomPanelTab, window: &mut Window, cx: &mut Context<Self>) {
        let open = self.ctx.layout_state().active_memory().bottom_open;
        if open && self.ctx.bottom_panel_tab() == tab {
            self.ctx.set_panel_open(PanelId::Bottom, false);
            self.restore_primary_focus(window, cx);
        } else {
            self.ctx.set_bottom_panel_tab(tab);
            self.ctx.set_panel_open(PanelId::Bottom, true);
            let fh = self.terminal_grid.read(cx).focus_handle();
            window.focus(&fh);
        }
        cx.notify();
    }

    pub(super) fn on_toggle_right(&mut self, _: &ToggleRightPanel, window: &mut Window, cx: &mut Context<Self>) {
        let had = self.active_right_sidebar_focus_handle(cx).contains_focused(window, cx);
        self.ctx.toggle_panel(PanelId::Right);
        if self.ctx.layout_state().active_memory().right_open {
            let fh = self.active_right_sidebar_focus_handle(cx);
            window.focus(&fh);
            self.ctx.set_focused_target(FocusTarget::RightSidebar);
        } else if had {
            self.restore_primary_focus(window, cx);
        }
        cx.notify();
    }

    pub(super) fn on_toggle_and_focus_terminal(&mut self, _: &ToggleAndFocusTerminal, window: &mut Window, cx: &mut Context<Self>) {
        let focused = self.terminal_grid.read(cx).focus_handle().contains_focused(window, cx);
        let open = self.ctx.layout_state().active_memory().bottom_open;
        if open && focused && self.ctx.bottom_panel_tab() == BottomPanelTab::Terminal {
            self.ctx.set_panel_open(PanelId::Bottom, false);
            self.restore_primary_focus(window, cx);
        } else {
            self.ctx.set_bottom_panel_tab(BottomPanelTab::Terminal);
            self.ctx.set_panel_open(PanelId::Bottom, true);
            self.terminal_grid.update(cx, |t, cx| t.focus_active_terminal(window, cx));
            self.ctx.set_focused_target(FocusTarget::BottomPanel);
        }
        cx.notify();
    }

    fn on_new_terminal(&mut self, _: &NewTerminal, window: &mut Window, cx: &mut Context<Self>) {
        self.ctx.set_bottom_panel_tab(BottomPanelTab::Terminal);
        self.ctx.set_panel_open(PanelId::Bottom, true);
        self.terminal_grid.update(cx, |t, cx| t.spawn_new_shell(window, cx));
        self.ctx.set_focused_target(FocusTarget::BottomPanel);
        cx.notify();
    }

    // --- Projects & Native Agent Sessions ---

    pub(super) fn on_add_project(&mut self, _: &AddProject, window: &mut Window, cx: &mut Context<Self>) {
        self.project_switcher_open = false;
        self.sidebar.update(cx, |s, cx| s.trigger_add_project_local(window, cx));
        cx.notify();
    }

    pub(super) fn on_add_remote_project(&mut self, _: &AddRemoteProject, _window: &mut Window, cx: &mut Context<Self>) {
        self.project_switcher_open = false;
        self.ctx.open_workbench_overlay(WorkbenchOverlay::AddRemoteProjectModal);
        cx.notify();
    }

    fn on_restore_hidden_sessions(&mut self, _: &RestoreHiddenSessions, _window: &mut Window, cx: &mut Context<Self>) {
        let (workspace_id, workspace_name) = match self.ctx.current_workspace() {
            Some(ws) => (ws.id, ws.name),
            None => (WorkspaceId::new(""), "All Projects".to_owned()),
        };
        self.ctx.open_workbench_overlay(
            WorkbenchOverlay::RestoreHiddenSessionsModal {
                workspace_id,
                workspace_name,
            },
        );
        cx.notify();
    }

    pub(super) fn on_open_new_native_agent_tab(&mut self, _: &OpenNewNativeAgentTab, window: &mut Window, cx: &mut Context<Self>) {
        let (host, cwd, ws_id) = match self.ctx.current_workspace() {
            Some(w) => (w.root.host, w.root.path, Some(w.id)),
            None => {
                let fb = std::env::current_dir().or_else(|_| dirs::home_dir().ok_or(()))
                    .map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| "/tmp".to_owned());
                (HostId::local(), fb, None)
            }
        };
        match self.ctx.create_and_open_native_session(EngineKind::Claude, cwd, host, ws_id) {
            Ok(sid) => {
                self.agent_pty_host.update(cx, |host, cx| {
                    host.open_or_focus_session(sid, window, cx);
                    host.focus_active_pty(window, cx);
                });
                self.last_focus_agent_pty_seq = self.ctx.focus_agent_pty_seq();
            }
            Err(err) => self.ctx.set_status_notice(format!("Failed to launch native agent session: {err}"), true),
        }
        cx.notify();
    }

    fn on_next_pending_ai_session(&mut self, _: &NextPendingAiSession, window: &mut Window, cx: &mut Context<Self>) {
        let sessions = self.ctx.list_active_sessions();
        let next = sessions
            .iter()
            .find(|s| s.activity != aexus_contract::ActiveSessionActivity::Exited)
            .or_else(|| sessions.first());
        if let Some(first) = next {
            let sid = first.session_id.clone();
            self.agent_pty_host.update(cx, |host, cx| {
                host.open_or_focus_session(sid.clone(), window, cx);
                host.focus_active_pty(window, cx);
            });
            if self.ctx.active_center_session().as_ref() != Some(&sid) {
                self.ctx.open_session_in_center(sid);
            }
            self.last_focus_agent_pty_seq = self.ctx.focus_agent_pty_seq();
            cx.notify();
        }
    }

    pub(super) fn on_focus_active_sessions(&mut self, _: &FocusActiveSessions, window: &mut Window, cx: &mut Context<Self>) {
        if self.ctx.mode() != WorkbenchMode::Ade {
            self.ctx.set_mode(WorkbenchMode::Ade);
        }
        self.ctx.set_panel_open(PanelId::Right, true);
        self.ade_active_sessions_view.update(cx, |v, cx| v.refresh(cx));
        let fh = self.ade_active_sessions_view.read(cx).focus_handle();
        window.focus(&fh);
        self.ctx.set_focused_target(FocusTarget::RightSidebar);
        cx.notify();
    }

    // --- Navigation, OmniJump, Sidebar, Cloud, Diff ---

    fn open_omnijump_with(&mut self, prefix: &str, default_prefix: OmniPrefix, window: &mut Window, cx: &mut Context<Self>) {
        self.tab_context_menu = None;
        self.tab_context_menu_nav.mark_closed();
        self.editor_more_menu = None;
        self.editor_more_menu_nav.mark_closed();
        self.project_switcher_open = false;
        if self.ctx.workbench_overlay().is_some() {
            self.ctx.close_workbench_overlay();
        }
        self.omni_jump.update(cx, |oj, cx| oj.open_scoped_overlay(prefix, default_prefix, window, cx));
        cx.notify();
    }

    pub(super) fn on_open_omnijump(&mut self, _: &OpenOmniJump, window: &mut Window, cx: &mut Context<Self>) {
        self.open_omnijump_with("", OmniPrefix::All, window, cx);
    }

    pub(super) fn on_open_quick_file(&mut self, _: &OpenQuickFile, window: &mut Window, cx: &mut Context<Self>) {
        self.open_omnijump_with("", OmniPrefix::Files, window, cx);
    }

    pub(super) fn on_open_command_palette(&mut self, _: &OpenCommandPalette, window: &mut Window, cx: &mut Context<Self>) {
        self.open_omnijump_with(">", OmniPrefix::All, window, cx);
    }

    pub(super) fn on_open_multidiff(&mut self, _: &OpenMultiDiff, window: &mut Window, cx: &mut Context<Self>) {
        self.ctx.open_diff_tab();
        self.multibuffer_view.update(cx, |m, cx| m.refresh(cx));
        let fh = self.multibuffer_view.read(cx).focus_handle();
        window.focus(&fh);
        cx.notify();
    }

    pub(super) fn on_open_cloud_hosts(&mut self, _: &OpenCloudHosts, window: &mut Window, cx: &mut Context<Self>) {
        self.ctx.open_cloud_hosts_tab();
        self.cloud_hosts_view.update(cx, |c, cx| c.refresh(cx));
        let fh = self.cloud_hosts_view.read(cx).focus_handle();
        window.focus(&fh);
        cx.notify();
    }

    fn focus_ide_sidebar_view(&mut self, view: LeftIdeView, window: &mut Window, cx: &mut Context<Self>) {
        self.ctx.set_ide_left_view(view);
        self.ctx.set_panel_open(PanelId::Left, true);
        match view {
            LeftIdeView::Search => {
                self.sidebar.update(cx, |s, cx| s.focus_search(window, cx));
            }
            LeftIdeView::Explorer => {
                self.sidebar.update(cx, |s, cx| s.focus_explorer(window, cx));
            }
            LeftIdeView::SourceControl => {
                self.sidebar.update(cx, |s, cx| s.focus_scm(window, cx));
            }
        }
        self.ctx.set_focused_target(FocusTarget::LeftSidebar);
        cx.notify();
    }

    fn on_go_to_line(&mut self, _: &GoToLine, window: &mut Window, cx: &mut Context<Self>) {
        if self.ctx.doc_store.active_document().is_some() {
            self.ctx.activate_editor_view();
            self.editor_view.update(cx, |e, cx| e.open_go_to_line(window, cx));
        } else {
            self.omni_jump.update(cx, |oj, cx| oj.open_overlay(":", window, cx));
        }
        cx.notify();
    }

    // --- Files & Tabs ---

    pub(super) fn on_new_untitled_file(&mut self, _: &NewUntitledFile, window: &mut Window, cx: &mut Context<Self>) {
        let _ = self.ctx.open_untitled_tab();
        self.record_active_doc_mru();
        self.editor_view.update(cx, |e, cx| {
            e.sync_active_doc(window, cx);
            e.focus_editor(window, cx);
        });
        cx.notify();
    }

    fn on_open_file_or_folder(&mut self, _: &OpenFileOrFolder, _: &mut Window, cx: &mut Context<Self>) {
        let rx = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: true,
            multiple: false,
            prompt: Some("Open File or Project Folder".into()),
        });
        let ctx_clone = Arc::clone(&self.ctx);
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = rx.await && let Some(path) = paths.into_iter().next() {
                if path.is_dir() { let _ = ctx_clone.open_workspace_folder(&path); }
                else if path.is_file() { let _ = ctx_clone.open_file(&path); }
                let _ = this.update(cx, |_, cx| cx.notify());
            }
        })
        .detach();
    }

    fn on_save_active_file(&mut self, _: &SaveActiveFile, window: &mut Window, cx: &mut Context<Self>) {
        let Some(CenterTabEntry::Document(doc_id)) = self.ctx.active_center_tab() else { return };
        if self.ctx.doc_store.is_untitled(&doc_id) {
            self.on_save_as(&SaveAs, window, cx);
        } else {
            self.ctx.save_document_async(doc_id, false);
            cx.notify();
        }
    }

    fn on_save_as(&mut self, _: &SaveAs, _: &mut Window, cx: &mut Context<Self>) {
        let Some(CenterTabEntry::Document(doc_id)) = self.ctx.active_center_tab() else { return };
        let default_dir = self.ctx.current_workspace().filter(|w| w.root.is_local())
            .map(|w| PathBuf::from(w.root.path)).or_else(dirs::home_dir).unwrap_or_else(|| PathBuf::from("/tmp"));
        let suggested = self.ctx.doc_store.tabs_snapshot().iter()
            .find(|t| t.document_id == doc_id).map(|t| t.title.clone()).unwrap_or_else(|| "Untitled.txt".to_owned());
        let rx = cx.prompt_for_new_path(&default_dir, Some(&suggested));
        let ctx_clone = Arc::clone(&self.ctx);
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(path))) = rx.await && ctx_clone.doc_store.save_as_local(&doc_id, &path).is_ok() {
                ctx_clone.pin_tab(&doc_id);
                ctx_clone.notify_ui(UiRefreshEvent::EditorChanged);
                ctx_clone.notify_ui(UiRefreshEvent::WorkspaceChanged);
                let _ = this.update(cx, |_, cx| cx.notify());
            }
        })
        .detach();
    }

    fn on_reload_file_from_disk(&mut self, _: &ReloadFileFromDisk, _: &mut Window, cx: &mut Context<Self>) {
        let Some(CenterTabEntry::Document(doc_id)) = self.ctx.active_center_tab() else { return };
        if self.ctx.doc_store.is_untitled(&doc_id) {
            self.ctx.set_status_notice("Cannot reload an unsaved untitled buffer", false);
            return;
        }
        let Some(res) = self.ctx.doc_store.get(&doc_id).and_then(|b| b.read().ok().map(|g| g.resource().clone())) else { return };
        if !res.is_local() {
            self.ctx.open_remote_resource_at_line(res, None, None);
            return;
        }
        let (docs, ctx_clone, tokio_rt) = (Arc::clone(&self.ctx.doc_store), Arc::clone(&self.ctx), self.ctx.tokio_rt.clone());
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(changed)) = tokio_rt.spawn_blocking(move || docs.reload_local(&doc_id, true)).await {
                ctx_clone.set_status_notice(if changed { "Reloaded file from disk" } else { "File is already up to date" }, false);
                if changed { ctx_clone.notify_ui(UiRefreshEvent::EditorChanged); }
                let _ = this.update(cx, |_, cx| cx.notify());
            }
        })
        .detach();
    }

    fn on_copy_active_file_path(&mut self, _: &CopyActiveFilePath, _: &mut Window, cx: &mut Context<Self>) {
        if let Some(CenterTabEntry::Document(doc_id)) = self.ctx.active_center_tab()
            && let Some(b) = self.ctx.doc_store.get(&doc_id)
            && let Ok(buf) = b.read()
        {
            cx.write_to_clipboard(ClipboardItem::new_string(buf.resource().path.clone()));
            self.ctx.set_status_notice("Copied active file path", false);
            cx.notify();
        }
    }

    fn on_reveal_active_file_in_finder(&mut self, _: &RevealActiveFileInFinder, _: &mut Window, _: &mut Context<Self>) {
        if let Some(CenterTabEntry::Document(doc_id)) = self.ctx.active_center_tab()
            && !self.ctx.doc_store.is_untitled(&doc_id)
            && let Some(b) = self.ctx.doc_store.get(&doc_id)
            && let Ok(buf) = b.read()
            && buf.resource().is_local()
        {
            reveal_in_file_manager(Path::new(&buf.resource().path));
        }
    }

    fn on_close_active_tab(&mut self, _: &CloseActiveTab, window: &mut Window, cx: &mut Context<Self>) {
        self.tab_context_menu = None;
        if let Some(active) = self.ctx.active_center_tab() {
            self.request_close_entries(vec![active], None, window, cx);
        }
    }

    pub(super) fn on_close_other_tabs(&mut self, _: &CloseOtherTabs, window: &mut Window, cx: &mut Context<Self>) {
        self.tab_context_menu = None;
        let Some(active) = self.ctx.active_center_tab() else { return };
        let targets = self.ctx.center_tabs().into_iter().filter(|t| t != &active).collect();
        self.request_close_entries(targets, Some(active), window, cx);
    }

    pub(super) fn on_close_saved_tabs(&mut self, _: &CloseSavedTabs, window: &mut Window, cx: &mut Context<Self>) {
        self.tab_context_menu = None;
        let clean: Vec<_> = self.ctx.doc_store.tabs_snapshot().iter()
            .filter(|t| !t.dirty).map(|t| CenterTabEntry::Document(t.document_id.clone())).collect();
        for entry in clean { self.close_single_entry(&entry, cx); }
        self.record_active_doc_mru();
        self.restore_primary_focus(window, cx);
        cx.notify();
    }

    pub(super) fn on_close_all_tabs(&mut self, _: &CloseAllTabs, window: &mut Window, cx: &mut Context<Self>) {
        self.tab_context_menu = None;
        let targets = self.ctx.center_tabs();
        self.request_close_entries(targets, None, window, cx);
    }

    pub(super) fn on_pin_active_tab(&mut self, _: &PinActiveTab, window: &mut Window, cx: &mut Context<Self>) {
        let Some(CenterTabEntry::Document(doc_id)) = self.ctx.active_center_tab() else { return };
        let was_pinned = self.ctx.doc_store.tabs_snapshot().iter().any(|t| t.document_id == doc_id && t.pinned);
        if was_pinned { let _ = self.ctx.doc_store.set_pinned(&doc_id, false); } else { self.ctx.pin_tab(&doc_id); }
        self.restore_primary_focus(window, cx);
        cx.notify();
    }

    fn on_mru_next_tab(&mut self, _: &MruNextTab, window: &mut Window, cx: &mut Context<Self>) {
        self.record_active_doc_mru();
        if let Some(id) = self.mru_tab_order.get(1).or_else(|| self.mru_tab_order.first()).cloned() {
            self.activate_tab_entry(&CenterTabEntry::Document(id), window, cx);
        }
    }

    fn on_mru_prev_tab(&mut self, _: &MruPrevTab, window: &mut Window, cx: &mut Context<Self>) {
        self.record_active_doc_mru();
        if let Some(id) = self.mru_tab_order.last().cloned() {
            self.activate_tab_entry(&CenterTabEntry::Document(id), window, cx);
        }
    }

    fn select_tab_by_number(&mut self, one_based: usize, window: &mut Window, cx: &mut Context<Self>) {
        let tabs = self.ctx.center_tabs();
        if tabs.is_empty() { return; }
        let idx = if one_based == 9 { tabs.len() - 1 } else if (1..=tabs.len()).contains(&one_based) { one_based - 1 } else { return };
        if let Some(entry) = tabs.get(idx).cloned() { self.activate_tab_entry(&entry, window, cx); }
    }

    // --- Editor / Terminal / Multibuffer Forwarders ---

    // Root menu actions are a fallback only for the active editor. Focused
    // terminal canvases and text fields handle their own edit actions; never
    // switch to an inactive document merely because one remains in the store.
    fn can_forward_editor_action(&self, window: &Window, cx: &gpui::App) -> bool {
        if !matches!(self.ctx.active_center_view(), CenterViewKind::Editor)
            || self.ctx.doc_store.active_document().is_none()
            || self.has_modal_or_overlay_open(cx)
        {
            return false;
        }
        let mem = self.ctx.layout_state().active_memory().clone();
        !(mem.left_open && self.sidebar.read(cx).focus_handle().contains_focused(window, cx)
            || mem.right_open && self.active_right_sidebar_focus_handle(cx).contains_focused(window, cx)
            || mem.bottom_open && self.terminal_grid.read(cx).focus_handle().contains_focused(window, cx))
    }

    fn on_editor_find(&mut self, _: &EditorFind, window: &mut Window, cx: &mut Context<Self>) {
        if self.has_modal_or_overlay_open(cx) { return; }
        if self.ctx.layout_state().active_memory().bottom_open
            && self.terminal_grid.read(cx).focus_handle().contains_focused(window, cx)
        {
            // The Output/Problems tabs have no shell canvas; Find must not switch tabs.
            if self.ctx.bottom_panel_tab() == BottomPanelTab::Terminal {
                self.terminal_grid.update(cx, |t, cx| t.open_find(window, cx));
            }
        } else if self.can_forward_editor_action(window, cx) {
            self.editor_view.update(cx, |e, cx| e.open_find(false, window, cx));
        }
        cx.notify();
    }

    fn on_editor_find_replace(&mut self, _: &EditorFindReplace, window: &mut Window, cx: &mut Context<Self>) {
        if self.can_forward_editor_action(window, cx) {
            self.editor_view.update(cx, |e, cx| e.open_find(true, window, cx));
            cx.notify();
        }
    }

    fn forward_editor_action<A: gpui::Action + 'static>(&mut self, action: &A, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_forward_editor_action(window, cx) { return; }
        let fh = self.editor_view.read(cx).focus_handle();
        if fh.contains_focused(window, cx) { return; }
        window.focus(&fh);
        let boxed = action.boxed_clone();
        window.on_next_frame(move |w, cx| fh.dispatch_action(boxed.as_ref(), w, cx));
        cx.notify();
    }

    fn forward_multibuffer_action<A: gpui::Action + 'static>(&mut self, action: &A, window: &mut Window, cx: &mut Context<Self>) {
        if !matches!(self.ctx.active_center_view(), CenterViewKind::Multibuffer | CenterViewKind::MultiDiff) {
            self.ctx.open_diff_tab();
            self.multibuffer_view.update(cx, |m, cx| m.refresh(cx));
        }
        let fh = self.multibuffer_view.read(cx).focus_handle();
        if fh.contains_focused(window, cx) { return; }
        window.focus(&fh);
        let boxed = action.boxed_clone();
        window.on_next_frame(move |w, cx| fh.dispatch_action(boxed.as_ref(), w, cx));
        cx.notify();
    }
}
