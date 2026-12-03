//! Modular Primary Left Sidebar (`sidebar/`) — unified native VS Code IDE Sidebar
//! (`EXPLORER` / `SEARCH` / `SOURCE CONTROL`) and ADE Projects Deck (`PROJECTS` + `+ Add Project`
//! + Live Running Sessions + Rename / Soft-Remove+Restore / Confirmed Permanent Delete).
//!
//! Eliminates the former 17,137-line `sidebar.rs` monolith, stacked double header (VIS-01),
//! `opacity(0.0)` click-traps (VIS-03), custom tooltip (`SidebarTooltip`), custom regex/IME
//! copies, UI-thread symbol extraction (PERF-01), and sequential remote `ls` (PERF-07).

pub mod ade_projects;
mod context_menus;
pub mod explorer;
mod helpers;
mod overlays;
pub mod scm;
pub mod search;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use aexus_contract::{ResourceId, WorkbenchMode};
use gpui::prelude::*;
use gpui::{
    App, AsyncApp, Bounds, Context, FocusHandle, Focusable, KeyDownEvent, PathPromptOptions,
    Pixels, SharedString, Subscription, Window, canvas, div,
};

use crate::actions::{
    AddProject, AddRemoteProject, DeleteSelectedSession, HideSelectedSession,
    RenameSelectedSession, RestoreHiddenSessions,
};
use crate::components::{ContextMenuNav, ModalNav};
use crate::event_bridge::{spawn_notify_listener, spawn_ui_event_listener};
use crate::state::{
    FocusTarget, LeftIdeView, OverlaySlot, UiRefreshEvent, WorkbenchContext, WorkbenchOverlay,
};
use crate::theme::{rgba_color, ui_font};

use ade_projects::AdeProjectsState;
use explorer::ExplorerState;
use helpers::{
    AddProjectMenuState, EnginePickerPopoverState, SidebarConfirmModal, SidebarContextMenu,
};
use scm::ScmState;
use search::SearchState;

/// Primary Left Sidebar GPUI view rendered directly beside the 48px Left Activity Bar.
pub struct SidebarView {
    pub(crate) ctx: Arc<WorkbenchContext>,
    pub(crate) focus_handle: FocusHandle,
    pub(crate) menu_nav: ContextMenuNav,
    pub(crate) modal_nav: ModalNav,
    pub(crate) explorer: ExplorerState,
    pub(crate) search: SearchState,
    pub(crate) scm: ScmState,
    pub(crate) ade: AdeProjectsState,
    pub(crate) context_menu: Option<SidebarContextMenu>,
    pub(crate) confirm_modal: Option<SidebarConfirmModal>,
    pub(crate) add_project_menu: Option<AddProjectMenuState>,
    pub(crate) engine_picker_popover: Option<EnginePickerPopoverState>,
    pub(crate) sidebar_width_px: f32,
    pub(crate) width_tracker: Arc<Mutex<f32>>,
    pub(crate) pending_add_project: Option<bool>,
    pub(crate) last_focus_explorer_seq: u64,
    pub(crate) last_focus_search_seq: u64,
    pub(crate) last_focus_scm_seq: u64,
    pub(crate) _subs: Vec<Subscription>,
}

impl Focusable for SidebarView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl SidebarView {
    pub fn new(ctx: Arc<WorkbenchContext>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus_handle = cx.focus_handle();
        let menu_nav = ContextMenuNav::new(cx);
        let modal_nav = ModalNav::new(cx);
        let search = SearchState::new(&ctx, cx);
        let scm = ScmState::new(&ctx, cx);
        let ade = AdeProjectsState::new(&ctx, cx);
        let last_focus_explorer_seq = ctx.focus_explorer_seq();
        let last_focus_search_seq = ctx.focus_search_seq();
        let last_focus_scm_seq = ctx.focus_scm_seq();

        let mut view = Self {
            ctx: Arc::clone(&ctx),
            focus_handle,
            menu_nav,
            modal_nav,
            explorer: ExplorerState::default(),
            search,
            scm,
            ade,
            context_menu: None,
            confirm_modal: None,
            add_project_menu: None,
            engine_picker_popover: None,
            sidebar_width_px: 280.0,
            width_tracker: Arc::new(Mutex::new(280.0)),
            pending_add_project: None,
            last_focus_explorer_seq,
            last_focus_search_seq,
            last_focus_scm_seq,
            _subs: Vec::new(),
        };

        view.bind_search_input_subscriptions(window, cx);
        view.bind_scm_input_subscription(window, cx);
        view.bind_ade_filter_subscription(window, cx);

        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::WorkspaceSelectionChanged
                        | UiRefreshEvent::EditorChanged
                        | UiRefreshEvent::ReviewChanged
                        | UiRefreshEvent::HostsChanged
                        | UiRefreshEvent::SessionChanged
                        | UiRefreshEvent::SessionLifecycleChanged { .. }
                        | UiRefreshEvent::ActiveSessionsChanged
                        | UiRefreshEvent::AgentPtyChanged(_)
                        | UiRefreshEvent::ActivityBarChanged
                        | UiRefreshEvent::AddProjectRequested { .. }
                        | UiRefreshEvent::ZoomChanged(_)
                )
            },
            |this, batch, cx| {
                let mut need_tree = false;
                let mut need_scm = false;
                let mut need_ade_refresh = false;
                let mut need_ade_rebuild = false;
                let mut need_outline = false;

                for ev in batch {
                    match ev {
                        UiRefreshEvent::ActivityBarChanged => {
                            match this.ctx.ide_left_view() {
                                LeftIdeView::Explorer => {
                                    need_tree = true;
                                    need_outline = true;
                                }
                                LeftIdeView::SourceControl => {
                                    need_scm = true;
                                }
                                LeftIdeView::Search => {}
                            }
                            need_ade_rebuild = true;
                        }
                        UiRefreshEvent::LayoutChanged => {
                            need_ade_rebuild = true;
                        }
                        UiRefreshEvent::WorkspaceChanged | UiRefreshEvent::HostsChanged => {
                            need_tree = true;
                            need_scm = true;
                            need_ade_refresh = true;
                            need_ade_rebuild = true;
                        }
                        UiRefreshEvent::EditorChanged => {
                            need_outline = true;
                        }
                        UiRefreshEvent::ReviewChanged => {
                            need_scm = true;
                            need_tree = true;
                        }
                        UiRefreshEvent::SessionChanged
                        | UiRefreshEvent::SessionLifecycleChanged { .. } => {
                            need_ade_refresh = true;
                            need_ade_rebuild = true;
                        }
                        UiRefreshEvent::WorkspaceSelectionChanged => {
                            need_ade_rebuild = true;
                        }
                        UiRefreshEvent::ActiveSessionsChanged => {
                            if this.ade_needs_catalog_sync() {
                                need_ade_refresh = true;
                            }
                            need_ade_rebuild = true;
                        }
                        UiRefreshEvent::AgentPtyChanged(_) => {
                            need_ade_rebuild = true;
                        }
                        UiRefreshEvent::AddProjectRequested { remote } => {
                            this.pending_add_project = Some(*remote);
                        }
                        _ => {}
                    }
                }

                if need_outline {
                    this.sync_outline_symbols();
                }
                if need_tree {
                    this.refresh_tree(cx);
                }
                if need_scm {
                    this.refresh_scm(cx);
                }
                if need_ade_rebuild || need_ade_refresh {
                    // Always rebuild synchronously first so collapse / IPC / live Running state
                    // updates on the very next frame without waiting for background rescans (`C-11`).
                    this.rebuild_ade_items_with_cx(cx);
                }
                if need_ade_refresh {
                    this.refresh_ade_data(cx);
                }
                this.sync_ade_live_ticker(cx);
                cx.notify();
            },
        );

        // PERF-01: Wake Explorer Outline when off-thread `SymbolIndex` finishes extraction.
        let sym_notify = ctx.doc_store.symbol_index().notify();
        spawn_notify_listener(sym_notify, Some(Duration::from_millis(80)), cx, |this, cx| {
            this.sync_outline_symbols();
            cx.notify();
        });

        view.sync_outline_symbols();
        view.refresh_all(cx);
        view
    }

    pub fn focus_handle(&self) -> FocusHandle {
        self.focus_handle.clone()
    }

    pub fn focus_explorer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.ctx.set_ide_left_view(LeftIdeView::Explorer);
        self.ctx.set_focused_target(FocusTarget::LeftSidebar);
        window.focus(&self.focus_handle);
        self.refresh_tree(cx);
        cx.notify();
    }

    pub fn focus_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.ctx.set_ide_left_view(LeftIdeView::Search);
        self.ctx.set_focused_target(FocusTarget::LeftSidebar);
        self.search.query_input.read(cx).focus(window);
        self.search.query_input.update(cx, |inp, cx| inp.select_all(cx));
        cx.notify();
    }

    pub fn focus_scm(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.ctx.set_ide_left_view(LeftIdeView::SourceControl);
        self.ctx.set_focused_target(FocusTarget::LeftSidebar);
        self.scm.commit_input.read(cx).focus(window);
        self.refresh_scm(cx);
        let input = self.scm.commit_input.clone();
        let ctx_ref = Arc::clone(&self.ctx);
        window.defer(cx, move |window, cx| {
            if ctx_ref.mode() == WorkbenchMode::Ide
                && ctx_ref.ide_left_view() == LeftIdeView::SourceControl
            {
                let fh = input.read(cx).focus_handle(cx);
                window.focus(&fh);
                ctx_ref.set_focused_target(FocusTarget::LeftSidebar);
            }
        });
        cx.notify();
    }

    /// Triggers native macOS / OS folder picker (`cx.prompt_for_paths`) and adds the selected
    /// folder via `ctx.add_project(ResourceId::local(...), None)`.
    pub fn trigger_add_project_local(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.add_project_menu = None;
        self.context_menu = None;
        let rx = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some(SharedString::from("Add Project Folder")),
        });
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            if let Ok(Ok(Some(paths))) = rx.await
                && let Some(folder) = paths.into_iter().next()
            {
                let _ = this.update(cx, |view, cx| {
                    let res = ResourceId::local(folder.to_string_lossy().into_owned());
                    if let Err(err) = view.ctx.add_project(res, None) {
                        view.ctx.set_status_notice(format!("Add project failed: {err}"), true);
                    }
                    view.refresh_all(cx);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /// Opens the full-workbench Remote SSH Project modal centered over `AexusWorkbench` (`C-2`).
    pub fn trigger_add_project_remote(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.add_project_menu = None;
        self.context_menu = None;
        self.engine_picker_popover = None;
        self.ctx.open_workbench_overlay(WorkbenchOverlay::AddRemoteProjectModal);
        cx.notify();
    }

    /// Opens the full-workbench scrollable `Restore Hidden Sessions` modal (`C-3`).
    pub fn trigger_restore_hidden_modal(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.open_restore_hidden_modal(None, "All Projects".to_owned(), cx);
    }

    /// Returns `true` whenever a sidebar popover, context menu, confirm modal, or workbench-root
    /// overlay is open so hover tooltips never collide with floating UI (`C-9`).
    pub(crate) fn suppress_tooltips(&self) -> bool {
        self.add_project_menu.is_some()
            || self.engine_picker_popover.is_some()
            || self.context_menu.is_some()
            || self.confirm_modal.is_some()
            || self.ctx.workbench_overlay().is_some()
    }

    /// Refreshes Explorer tree, Source Control status, ADE sessions & worktrees, and active Outline.
    pub fn refresh_all(&mut self, cx: &mut Context<Self>) {
        self.sync_outline_symbols();
        self.refresh_tree(cx);
        self.refresh_scm(cx);
        self.refresh_ade_data(cx);
        self.rebuild_explorer_items();
        self.rebuild_ade_items_with_cx(cx);
        self.sync_ade_live_ticker(cx);
        cx.notify();
    }

    fn drain_cross_view_signals(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(remote) = self.pending_add_project.take() {
            if remote {
                self.trigger_add_project_remote(window, cx);
            } else {
                self.trigger_add_project_local(window, cx);
            }
        }
        if let Some(folder_rel) = self.ctx.take_pending_find_in_folder() {
            self.apply_find_in_folder(folder_rel, window, cx);
        }
        if let Some(reveal_path) = self.ctx.take_pending_reveal_in_explorer() {
            self.reveal_path_in_explorer(&reveal_path, cx);
        }
        if let Some(ws_opt) = self.ctx.take_pending_restore_hidden_workspace() {
            let ws_name = ws_opt
                .as_ref()
                .and_then(|wid| self.workspace_by_id(wid))
                .map(|w| w.name)
                .unwrap_or_else(|| "All Projects".to_owned());
            self.open_restore_hidden_modal(ws_opt, ws_name, cx);
        }
        if let Some((sid, ws_opt)) = self.ctx.take_pending_ade_session_assignment() {
            let _ = self.ctx.assign_session_workspace(&sid, ws_opt);
            self.rebuild_ade_items_with_cx(cx);
        }

        let f_exp = self.ctx.focus_explorer_seq();
        if f_exp != self.last_focus_explorer_seq {
            self.last_focus_explorer_seq = f_exp;
            window.focus(&self.focus_handle);
        }
        let f_srch = self.ctx.focus_search_seq();
        if f_srch != self.last_focus_search_seq {
            self.last_focus_search_seq = f_srch;
            self.search.query_input.read(cx).focus(window);
            self.search.query_input.update(cx, |inp, cx| inp.select_all(cx));
        }
        let f_scm = self.ctx.focus_scm_seq();
        if f_scm != self.last_focus_scm_seq {
            self.last_focus_scm_seq = f_scm;
            self.scm.commit_input.read(cx).focus(window);
        }

        // Deferred focus for mounted inline rename / create inputs (`C-4`): runs after GPUI
        // finishes mounting `NativeTextInput` inside the virtualized list frame!
        if self.ade.pending_focus_rename {
            self.ade.pending_focus_rename = false;
            if let Some(ref ren) = self.ade.inline_rename {
                let input = ren.input.clone();
                let ctx_ref = Arc::clone(&self.ctx);
                let sidebar_ent = cx.entity().clone();
                window.defer(cx, move |window, cx| {
                    let still_active = sidebar_ent
                        .read(cx)
                        .ade
                        .inline_rename
                        .as_ref()
                        .is_some_and(|r| r.input == input);
                    if still_active {
                        let fh = input.read(cx).focus_handle(cx);
                        window.focus(&fh);
                        input.update(cx, |inp, cx| inp.select_all(cx));
                        ctx_ref.set_focused_target(FocusTarget::LeftSidebar);
                        if fh.is_focused(window) {
                            sidebar_ent.update(cx, |this, _| {
                                this.ade.rename_focus_acquired = true;
                            });
                        }
                    }
                });
            }
        }
        if self.ade.pending_focus_worktree {
            self.ade.pending_focus_worktree = false;
            if let Some(ref cw) = self.ade.create_worktree {
                let input = cw.input.clone();
                let ctx_ref = Arc::clone(&self.ctx);
                let sidebar_ent = cx.entity().clone();
                window.defer(cx, move |window, cx| {
                    let still_active = sidebar_ent
                        .read(cx)
                        .ade
                        .create_worktree
                        .as_ref()
                        .is_some_and(|c| c.input == input);
                    if still_active {
                        let fh = input.read(cx).focus_handle(cx);
                        window.focus(&fh);
                        ctx_ref.set_focused_target(FocusTarget::LeftSidebar);
                        if fh.is_focused(window) {
                            sidebar_ent.update(cx, |this, _| {
                                this.ade.worktree_focus_acquired = true;
                            });
                        }
                    }
                });
            }
        }
        if self.explorer.pending_focus_inline {
            self.explorer.pending_focus_inline = false;
            if let Some(ref edit) = self.explorer.inline_edit {
                let input = edit.input.clone();
                let select_all = edit.kind == explorer::InlineEditKind::Rename;
                let ctx_ref = Arc::clone(&self.ctx);
                let sidebar_ent = cx.entity().clone();
                window.defer(cx, move |window, cx| {
                    let still_active = sidebar_ent
                        .read(cx)
                        .explorer
                        .inline_edit
                        .as_ref()
                        .is_some_and(|e| e.input == input);
                    if still_active {
                        let fh = input.read(cx).focus_handle(cx);
                        window.focus(&fh);
                        if select_all {
                            input.update(cx, |inp, cx| inp.select_all(cx));
                        }
                        ctx_ref.set_focused_target(FocusTarget::LeftSidebar);
                        if fh.is_focused(window) {
                            sidebar_ent.update(cx, |this, _| {
                                this.explorer.inline_focus_acquired = true;
                            });
                        }
                    }
                });
            }
        }
    }
}

impl Render for SidebarView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.drain_cross_view_signals(window, cx);
        if let Ok(w) = self.width_tracker.lock()
            && *w > 10.0
        {
            self.sidebar_width_px = *w;
        }

        let t = self.ctx.theme();
        let mode = self.ctx.mode();
        let is_ade = mode == WorkbenchMode::Ade;

        if is_ade {
            self.sync_ade_collapsed_state_if_needed(cx);
            self.sync_ade_live_ticker(cx);
        }

        let content = if is_ade {
            self.render_ade_projects(window, cx)
        } else {
            match self.ctx.ide_left_view() {
                LeftIdeView::Explorer => self.render_explorer(window, cx),
                LeftIdeView::Search => self.render_search(window, cx),
                LeftIdeView::SourceControl => self.render_scm(window, cx),
            }
        };

        let bounds_reg = self.ctx.bounds_registry.clone();
        let width_cell = Arc::clone(&self.width_tracker);
        let root_weak = cx.entity().downgrade();
        let root_tracker = canvas(
            move |bounds: Bounds<Pixels>, window, cx| {
                bounds_reg.record_bounds("left-sidebar-root", bounds);
                let new_w = f32::from(bounds.size.width);
                let changed = width_cell.lock().ok().is_some_and(|mut g| {
                    let prev = *g;
                    *g = new_w;
                    (prev - new_w).abs() > 2.0
                });
                if changed {
                    let weak = root_weak.clone();
                    window.defer(cx, move |_w, cx| {
                        let _ = weak.update(cx, |_, cx| cx.notify());
                    });
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0();

        let add_menu_el = self
            .add_project_menu
            .clone()
            .map(|st| self.render_add_project_popover(&st, cx));
        let eng_menu_el = self
            .engine_picker_popover
            .clone()
            .map(|st| self.render_engine_picker_popover(&st, cx));
        let ctx_menu_el = self
            .context_menu
            .clone()
            .map(|m| self.render_active_context_menu(m, window, cx));
        let modal_el = self
            .confirm_modal
            .clone()
            .map(|m| self.render_active_confirm_modal(m, window, cx));

        if ctx_menu_el.is_none() {
            self.menu_nav.mark_closed();
        }
        if modal_el.is_none() {
            self.modal_nav.mark_closed();
        }
        self.ctx.occlusion.set_slot(
            OverlaySlot::SidebarPopover,
            add_menu_el.is_some() || eng_menu_el.is_some() || modal_el.is_some(),
        );

        div()
            .id("left-sidebar-root")
            .debug_selector(|| "left-sidebar-root".to_owned())
            .key_context(if is_ade { "AdeSidebar" } else { "ExplorerSidebar" })
            .track_focus(&self.focus_handle)
            .relative()
            .w_full()
            .h_full()
            .bg(rgba_color(t.sidebar_bg))
            .font(ui_font())
            .flex()
            .flex_col()
            .overflow_hidden()
            .on_action(cx.listener(|this, _: &AddProject, window, cx| {
                this.trigger_add_project_local(window, cx);
            }))
            .on_action(cx.listener(|this, _: &AddRemoteProject, window, cx| {
                this.trigger_add_project_remote(window, cx);
            }))
            .on_action(cx.listener(|this, _: &RenameSelectedSession, window, cx| {
                this.rename_selected_ade_session(window, cx);
            }))
            .on_action(cx.listener(|this, _: &HideSelectedSession, _, cx| {
                this.hide_selected_ade_session(cx);
            }))
            .on_action(cx.listener(|this, _: &RestoreHiddenSessions, window, cx| {
                this.trigger_restore_hidden_modal(window, cx);
            }))
            .on_action(cx.listener(|this, _: &DeleteSelectedSession, _, cx| {
                this.delete_ade_selection(cx);
            }))
            .on_key_down(cx.listener(move |this, ev: &KeyDownEvent, window, cx| {
                if ev.keystroke.key == "escape"
                    && (this.add_project_menu.take().is_some()
                        || this.engine_picker_popover.take().is_some())
                {
                    cx.stop_propagation();
                    cx.notify();
                    return;
                }
                if is_ade {
                    this.handle_ade_key_down(ev, window, cx);
                } else if this.ctx.ide_left_view() == LeftIdeView::Explorer {
                    this.handle_explorer_key_down(ev, window, cx);
                } else if this.ctx.ide_left_view() == LeftIdeView::Search {
                    this.handle_search_key_down(ev, window, cx);
                }
            }))
            .child(content)
            .child(root_tracker)
            .when_some(add_menu_el, |el, ov| el.child(ov))
            .when_some(eng_menu_el, |el, ov| el.child(gpui::deferred(ov)))
            .when_some(ctx_menu_el, |el, ov| el.child(gpui::deferred(ov)))
            .when_some(modal_el, |el, ov| el.child(ov))
    }
}

impl Drop for SidebarView {
    fn drop(&mut self) {
        self.ctx
            .occlusion
            .set_slot(OverlaySlot::SidebarPopover, false);
    }
}
