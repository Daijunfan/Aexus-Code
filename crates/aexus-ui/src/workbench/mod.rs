//! Root [`AexusWorkbench`] 4-zone shell combining native VS Code chrome, mode-branched right
//! sidebars (`AdeActiveSessionsView` vs `IdeSessionsLauncherView`), unified drag-reorderable
//! center tabs (`tab_bar`), hairline sashes with focus rescue (`sashes`), zero-cascade event
//! dispatch (`dirty_dispatch`), global keyboard actions (`key_handlers`), and watermark (`welcome`).

mod dirty_dispatch;
mod key_handlers;
mod layout;
mod overlays;
mod overlays_restore;
mod sashes;
mod tab_bar;
mod welcome;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use aexus_contract::{
    CenterViewKind, DocumentId, PanelId, SessionId, SessionSummary, WorkbenchMode,
};
use aexus_design::geometry::TITLEBAR_HEIGHT;
use aexus_design::{Radii, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, App, BoxShadow, Context, Entity, FocusHandle, Focusable, FontWeight, MouseButton,
    ScrollHandle, SharedString, Subscription, Window, deferred, div, hsla, point, px,
};

use crate::actions::{AddProject, AddRemoteProject};
use crate::agent_pty_tab::AgentPtyTabHost;
use crate::assets::{codicon, color_svg_icon, icon, os_icon_path};
use crate::chrome::{ActivityBarView, StatusBarView, TitleBarEvent, TitleBarView};
use crate::cloud_hosts::CloudHostsView;
use crate::components::{
    ConfirmModalSpec, ContextMenuNav, ModalButton, ModalNav, ModalTone, render_confirm_modal,
};
use crate::editor::EditorView;
use crate::multibuffer::MultibufferView;
use crate::omni_jump::{OmniJumpEvent, OmniJumpView};
use crate::right_sidebar::{AdeActiveSessionsView, IdeSessionsLauncherView};
use crate::sidebar::SidebarView;
use crate::state::{
    CenterTabEntry, FocusTarget, OverlayOcclusionGlobal, UiRefreshEvent, WorkbenchContext,
};
use crate::surface_view::SurfaceView;
use crate::terminal_panel::TerminalGridView;
use crate::theme::{ICON_BADGE_PX, ICON_ROW_PX, ThemePalette, hsla_color, sp, ui_font};

pub(crate) use overlays::WorkbenchOverlayState;
pub(crate) use sashes::DragTarget;
pub(crate) use tab_bar::TabContextMenuState;

#[derive(Clone, Debug)]
pub(crate) struct PendingDirtyClosePrompt {
    pub dirty_doc_ids: Vec<DocumentId>,
    pub clean_entries: Vec<CenterTabEntry>,
    pub activate_after: Option<CenterTabEntry>,
}

/// Root GPUI workbench entity coordinating all views, chrome, sashes, focus recovery, and shortcuts.
pub struct AexusWorkbench {
    pub(crate) ctx: Arc<WorkbenchContext>,
    pub(crate) focus_handle: FocusHandle,
    pub(crate) editor_group_focus_handle: FocusHandle,

    // Chrome & overlays
    pub(crate) activity_bar: Entity<ActivityBarView>,
    pub(crate) titlebar: Entity<TitleBarView>,
    pub(crate) status_bar: Entity<StatusBarView>,
    pub(crate) omni_jump: Entity<OmniJumpView>,

    // Mode-branched & main-area child views (locked Wave 3 contracts)
    pub(crate) sidebar: Entity<SidebarView>,
    pub(crate) editor_view: Entity<EditorView>,
    pub(crate) agent_pty_host: Entity<AgentPtyTabHost>,
    pub(crate) multibuffer_view: Entity<MultibufferView>,
    pub(crate) cloud_hosts_view: Entity<CloudHostsView>,
    pub(crate) surface_view: Entity<SurfaceView>,
    pub(crate) terminal_grid: Entity<TerminalGridView>,
    pub(crate) ade_active_sessions_view: Entity<AdeActiveSessionsView>,
    pub(crate) ide_sessions_launcher_view: Entity<IdeSessionsLauncherView>,

    // Tabs, sessions & MRU tracking
    pub(crate) session_summaries: HashMap<SessionId, SessionSummary>,
    pub(crate) mru_tab_order: Vec<DocumentId>,
    pub(crate) tab_strip_scroll: ScrollHandle,
    pub(crate) last_active_tab_index: Option<usize>,
    pub(crate) last_tab_strip_layout: (usize, f32),
    pub(crate) hovered_tab: Option<usize>,
    pub(crate) hovered_close_tab: Option<usize>,

    // Sashes & resize state
    pub(crate) hovered_sash: Option<PanelId>,
    pub(crate) sash_hover_visible: Option<PanelId>,
    pub(crate) sash_hover_seq: u64,
    pub(crate) dragging: Option<DragTarget>,
    pub(crate) drag_panel_had_focus: bool,
    pub(crate) last_panel_open_state: Option<(bool, bool, bool)>,
    pub(crate) last_editor_group_active: bool,

    // Popovers, context menus & confirmation modals
    pub(crate) tab_context_menu: Option<TabContextMenuState>,
    pub(crate) tab_context_menu_nav: ContextMenuNav,
    pub(crate) editor_more_menu: Option<(f32, f32)>,
    pub(crate) editor_more_menu_nav: ContextMenuNav,
    pub(crate) project_switcher_open: bool,
    pub(crate) pending_dirty_close: Option<PendingDirtyClosePrompt>,
    pub(crate) dirty_modal_nav: ModalNav,
    pub(crate) overlay_state: WorkbenchOverlayState,

    // Deferred window-scoped commands & sequence trackers
    pub(crate) pending_open_omnijump: bool,
    pub(crate) pending_add_project: Option<bool>,
    pub(crate) pending_focus_active_sessions: bool,
    pub(crate) pending_sync_active_doc: bool,
    pub(crate) applied_zoom: f32,
    pub(crate) session_refresh_seq: u64,
    pub(crate) last_observed_mode: Option<WorkbenchMode>,
    pub(crate) last_reported_window_size: (f32, f32),
    pub(crate) last_center_view: Option<CenterViewKind>,
    pub(crate) webview_hidden_for_non_session: bool,
    pub(crate) last_occluded: bool,
    pub(crate) last_focus_editor_seq: u64,
    pub(crate) last_focus_explorer_seq: u64,
    pub(crate) last_focus_search_seq: u64,
    pub(crate) last_focus_scm_seq: u64,
    pub(crate) last_focus_terminal_seq: u64,
    pub(crate) last_focus_agent_pty_seq: u64,
    pub(crate) last_go_to_line_seq: u64,
    pub(crate) last_new_session_seq: u64,
    pub(crate) window_activation_subscribed: bool,
    pub(crate) _subscriptions: Vec<Subscription>,
}

impl Focusable for AexusWorkbench {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl AexusWorkbench {
    /// Creates a new root [`AexusWorkbench`], instantiating all chrome and child views cleanly.
    pub fn new(
        ctx: impl Into<Arc<WorkbenchContext>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let ctx = ctx.into();
        cx.set_global(OverlayOcclusionGlobal(Arc::clone(&ctx.occlusion)));
        let activity_bar = cx.new(|cx| ActivityBarView::new(Arc::clone(&ctx), window, cx));
        let titlebar = cx.new(|cx| TitleBarView::new(Arc::clone(&ctx), window, cx));
        let status_bar = cx.new(|cx| StatusBarView::new(Arc::clone(&ctx), window, cx));
        let omni_jump = cx.new(|cx| OmniJumpView::new(Arc::clone(&ctx), window, cx));
        let sidebar = cx.new(|cx| SidebarView::new(Arc::clone(&ctx), window, cx));
        let editor_view = cx.new(|cx| EditorView::new(Arc::clone(&ctx), window, cx));
        let agent_pty_host = cx.new(|cx| AgentPtyTabHost::new(Arc::clone(&ctx), window, cx));
        let multibuffer_view = cx.new(|cx| MultibufferView::new(Arc::clone(&ctx), window, cx));
        let cloud_hosts_view = cx.new(|cx| CloudHostsView::new(Arc::clone(&ctx), window, cx));
        let surface_view = cx.new(|cx| SurfaceView::new(Arc::clone(&ctx), window, cx));
        let terminal_grid = cx.new(|cx| TerminalGridView::new(Arc::clone(&ctx), window, cx));
        let ade_active_sessions_view =
            cx.new(|cx| AdeActiveSessionsView::new(Arc::clone(&ctx), window, cx));
        let ide_sessions_launcher_view =
            cx.new(|cx| IdeSessionsLauncherView::new(Arc::clone(&ctx), window, cx));

        let sub_titlebar = cx.subscribe_in(&titlebar, window, |this, _tb, ev: &TitleBarEvent, window, cx| match ev {
            TitleBarEvent::OpenOmniJump => {
                this.pending_open_omnijump = true;
                cx.notify();
            }
            TitleBarEvent::TogglePanel(_) => cx.notify(),
            TitleBarEvent::ToggleProjectSwitcher => {
                this.tab_context_menu = None;
                this.editor_more_menu = None;
                this.project_switcher_open = !this.project_switcher_open;
                if this.project_switcher_open {
                    window.focus(&this.focus_handle);
                }
                cx.notify();
            }
        });
        let sub_omni = cx.subscribe(&omni_jump, |_this, _oj, _ev: &OmniJumpEvent, cx| cx.notify());

        dirty_dispatch::spawn_workbench_event_bridge(&ctx, cx);
        let overlay_state = WorkbenchOverlayState::new(Arc::clone(&ctx), window, cx);

        let initial_seqs = (
            ctx.focus_editor_seq(),
            ctx.focus_explorer_seq(),
            ctx.focus_search_seq(),
            ctx.focus_scm_seq(),
            ctx.focus_terminal_seq(),
            ctx.focus_agent_pty_seq(),
            ctx.go_to_line_seq(),
            ctx.new_session_seq(),
        );
        let occlusion = Arc::clone(&ctx.occlusion);
        let mut wb = Self {
            ctx,
            focus_handle: cx.focus_handle(),
            editor_group_focus_handle: cx.focus_handle(),
            activity_bar, titlebar, status_bar, omni_jump, sidebar, editor_view,
            agent_pty_host, multibuffer_view, cloud_hosts_view, surface_view,
            terminal_grid, ade_active_sessions_view, ide_sessions_launcher_view,
            session_summaries: HashMap::new(), mru_tab_order: Vec::new(),
            tab_strip_scroll: ScrollHandle::new(), last_active_tab_index: None, last_tab_strip_layout: (0, 0.0),
            hovered_tab: None, hovered_close_tab: None, hovered_sash: None, sash_hover_visible: None,
            sash_hover_seq: 0, dragging: None, drag_panel_had_focus: false,
            last_panel_open_state: None, last_editor_group_active: false,
            tab_context_menu: None,
            tab_context_menu_nav: ContextMenuNav::new(cx).with_occlusion(Arc::clone(&occlusion)),
            editor_more_menu: None,
            editor_more_menu_nav: ContextMenuNav::new(cx).with_occlusion(Arc::clone(&occlusion)),
            project_switcher_open: false, pending_dirty_close: None,
            dirty_modal_nav: ModalNav::new(cx).with_occlusion(occlusion), overlay_state,
            pending_open_omnijump: false, pending_add_project: None,
            pending_focus_active_sessions: false, pending_sync_active_doc: false,
            applied_zoom: 0.0, session_refresh_seq: 0, last_observed_mode: None,
            last_reported_window_size: (0.0, 0.0), last_center_view: None,
            webview_hidden_for_non_session: false, last_occluded: false,
            last_focus_editor_seq: initial_seqs.0, last_focus_explorer_seq: initial_seqs.1,
            last_focus_search_seq: initial_seqs.2, last_focus_scm_seq: initial_seqs.3,
            last_focus_terminal_seq: initial_seqs.4, last_focus_agent_pty_seq: initial_seqs.5,
            last_go_to_line_seq: initial_seqs.6, last_new_session_seq: initial_seqs.7,
            window_activation_subscribed: false, _subscriptions: vec![sub_titlebar, sub_omni],
        };
        wb.sync_external_layout_state(cx);
        wb.record_active_doc_mru();
        wb.refresh_session_summaries(cx);
        wb
    }

    pub fn context(&self) -> Arc<WorkbenchContext> { Arc::clone(&self.ctx) }
    pub fn sidebar_entity(&self) -> Entity<SidebarView> { self.sidebar.clone() }
    pub fn editor_entity(&self) -> Entity<EditorView> { self.editor_view.clone() }
    pub fn terminal_grid_entity(&self) -> Entity<TerminalGridView> { self.terminal_grid.clone() }
    pub fn agent_pty_host_entity(&self) -> Entity<AgentPtyTabHost> { self.agent_pty_host.clone() }
    pub fn ade_active_sessions_entity(&self) -> Entity<AdeActiveSessionsView> { self.ade_active_sessions_view.clone() }
    pub fn ide_sessions_launcher_entity(&self) -> Entity<IdeSessionsLauncherView> { self.ide_sessions_launcher_view.clone() }
    pub fn cloud_hosts_entity(&self) -> Entity<CloudHostsView> { self.cloud_hosts_view.clone() }
    pub fn multibuffer_entity(&self) -> Entity<MultibufferView> { self.multibuffer_view.clone() }
    pub fn omni_jump_entity(&self) -> Entity<OmniJumpView> { self.omni_jump.clone() }
    pub fn activity_bar_entity(&self) -> Entity<ActivityBarView> { self.activity_bar.clone() }
    pub fn titlebar_entity(&self) -> Entity<TitleBarView> { self.titlebar.clone() }
    pub fn status_bar_entity(&self) -> Entity<StatusBarView> { self.status_bar.clone() }

    /// Returns the primary focus handle on initial window open (never dead null focus).
    pub fn initial_focus_handle(&self, cx: &App) -> FocusHandle {
        self.primary_focus_handle(cx)
    }

    pub(crate) fn active_right_sidebar_focus_handle(&self, cx: &App) -> FocusHandle {
        match self.ctx.mode() {
            WorkbenchMode::Ade => self.ade_active_sessions_view.read(cx).focus_handle(),
            WorkbenchMode::Ide => self.ide_sessions_launcher_view.read(cx).focus_handle(),
        }
    }

    pub(crate) fn primary_focus_handle(&self, cx: &App) -> FocusHandle {
        match self.ctx.active_center_view() {
            CenterViewKind::Editor if self.ctx.doc_store.active_document().is_some() => {
                self.editor_view.read(cx).focus_handle()
            }
            CenterViewKind::Session { .. } => self.agent_pty_host.read(cx).focus_handle(),
            CenterViewKind::Multibuffer | CenterViewKind::MultiDiff => {
                self.multibuffer_view.read(cx).focus_handle()
            }
            CenterViewKind::CloudHosts => self.cloud_hosts_view.read(cx).focus_handle(),
            CenterViewKind::Surface { .. } => self.surface_view.read(cx).focus_handle(),
            _ => self.focus_handle.clone(),
        }
    }

    pub(crate) fn has_modal_or_overlay_open(&self, cx: &App) -> bool {
        self.ctx.workbench_overlay().is_some()
            || self.omni_jump.read(cx).is_open()
            || self.pending_dirty_close.is_some()
            || self.tab_context_menu.is_some()
            || self.editor_more_menu.is_some()
            || self.project_switcher_open
            || self.activity_bar.read(cx).is_settings_menu_open()
    }

    /// If `active_center_view` is `Editor` with 0 open file documents while other center tabs
    /// (such as open agent session tabs) remain open, automatically switches to the last open
    /// session tab (or special tab) so the empty Welcome watermark NEVER renders while tabs exist.
    pub(crate) fn reconcile_empty_editor_center_view(&self) -> bool {
        if !matches!(self.ctx.active_center_view(), CenterViewKind::Editor)
            || self.ctx.doc_store.active_document().is_some()
        {
            return false;
        }
        let tabs = self.ctx.center_tabs();
        let fallback = tabs
            .iter()
            .rev()
            .find(|entry| matches!(entry, CenterTabEntry::Special(CenterViewKind::Session { .. })))
            .or_else(|| {
                tabs.iter()
                    .rev()
                    .find(|entry| matches!(entry, CenterTabEntry::Special(_)))
            })
            .cloned();
        if let Some(entry) = fallback {
            return self.ctx.activate_center_tab(&entry);
        }
        false
    }

    /// Restores focus cleanly to the active center surface (Editor / AgentPtyTabHost / etc.).
    pub(crate) fn restore_primary_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match self.ctx.active_center_view() {
            CenterViewKind::Editor if self.ctx.doc_store.active_document().is_some() => {
                self.editor_view.update(cx, |e, cx| e.focus_editor(window, cx));
                self.ctx.set_focused_target(FocusTarget::Editor);
                self.last_focus_editor_seq = self.ctx.focus_editor_seq();
            }
            CenterViewKind::Session { session_id } => {
                let use_webview = self.ctx.is_session_using_webview(&session_id);
                let has_pty = !use_webview
                    && self
                        .ctx
                        .terminal_registry
                        .read()
                        .ok()
                        .and_then(|r| r.terminal_for_session(&session_id))
                        .is_some();
                self.agent_pty_host.update(cx, |host, cx| {
                    if !use_webview && !has_pty {
                        host.open_or_focus_session(session_id, window, cx);
                    }
                    host.focus_active_pty(window, cx);
                });
                self.ctx.set_focused_target(FocusTarget::AgentPtyTab);
                self.last_focus_agent_pty_seq = self.ctx.focus_agent_pty_seq();
            }
            CenterViewKind::Multibuffer | CenterViewKind::MultiDiff => {
                let fh = self.multibuffer_view.read(cx).focus_handle();
                window.focus(&fh);
                self.ctx.set_focused_target(FocusTarget::Multibuffer);
            }
            CenterViewKind::CloudHosts => {
                let fh = self.cloud_hosts_view.read(cx).focus_handle();
                window.focus(&fh);
                self.ctx.set_focused_target(FocusTarget::CloudHosts);
            }
            CenterViewKind::Surface { .. } => {
                let fh = self.surface_view.read(cx).focus_handle();
                window.focus(&fh);
                self.ctx.set_focused_target(FocusTarget::Workbench);
            }
            _ => {
                window.focus(&self.focus_handle);
                self.ctx.set_focused_target(FocusTarget::Workbench);
            }
        }
    }

    pub(crate) fn record_active_doc_mru(&mut self) {
        let open_ids: Vec<DocumentId> = self
            .ctx
            .doc_store
            .tabs_snapshot()
            .iter()
            .map(|t| t.document_id.clone())
            .collect();
        self.mru_tab_order.retain(|id| open_ids.contains(id));
        if let Some(active_id) = self.ctx.doc_store.active_document()
            && open_ids.contains(&active_id)
            && self.mru_tab_order.first() != Some(&active_id)
        {
            self.mru_tab_order.retain(|id| id != &active_id);
            self.mru_tab_order.insert(0, active_id);
        }
        for id in open_ids {
            if !self.mru_tab_order.contains(&id) {
                self.mru_tab_order.push(id);
            }
        }
    }

    pub(crate) fn is_doc_dirty(&self, doc_id: &DocumentId) -> bool {
        self.ctx
            .doc_store
            .get(doc_id)
            .and_then(|lock| lock.read().ok().map(|b| b.is_dirty()))
            .unwrap_or(false)
    }

    pub(crate) fn activate_tab_entry(
        &mut self,
        entry: &CenterTabEntry,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match entry {
            CenterTabEntry::Document(_doc_id) => {
                let _ = self.ctx.activate_center_tab(entry);
                self.record_active_doc_mru();
                self.editor_view.update(cx, |e, cx| {
                    e.sync_active_doc(window, cx);
                    e.focus_editor(window, cx);
                });
                self.last_focus_editor_seq = self.ctx.focus_editor_seq();
            }
            CenterTabEntry::Special(CenterViewKind::Session { session_id }) => {
                self.agent_pty_host.update(cx, |host, cx| {
                    host.open_or_focus_session(session_id.clone(), window, cx);
                    host.focus_active_pty(window, cx);
                });
                if self.ctx.active_center_session().as_ref() != Some(session_id) {
                    self.ctx.open_session_in_center(session_id.clone());
                }
                self.last_focus_agent_pty_seq = self.ctx.focus_agent_pty_seq();
            }
            CenterTabEntry::Special(CenterViewKind::Surface { surface_id }) => {
                if let Ok(mut host) = self.ctx.surface_host.lock() {
                    let _ = host.mount(surface_id);
                }
                self.ctx.open_special_tab(CenterViewKind::Surface {
                    surface_id: surface_id.clone(),
                });
                self.restore_primary_focus(window, cx);
            }
            CenterTabEntry::Special(kind) => {
                self.ctx.open_special_tab(kind.clone());
                self.restore_primary_focus(window, cx);
            }
        }
        cx.notify();
    }

    pub(crate) fn request_close_entries(
        &mut self,
        entries: Vec<CenterTabEntry>,
        activate_after: Option<CenterTabEntry>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (mut dirty_docs, mut clean_entries) = (Vec::new(), Vec::new());
        for entry in entries {
            match &entry {
                CenterTabEntry::Document(id) if self.is_doc_dirty(id) => {
                    if !dirty_docs.contains(id) { dirty_docs.push(id.clone()); }
                }
                _ => {
                    if !clean_entries.contains(&entry) { clean_entries.push(entry); }
                }
            }
        }
        if dirty_docs.is_empty() {
            self.hovered_tab = None;
            self.hovered_close_tab = None;
            for entry in clean_entries { self.close_single_entry(&entry, cx); }
            if let Some(after) = activate_after {
                self.activate_tab_entry(&after, window, cx);
            } else {
                self.reconcile_empty_editor_center_view();
                self.restore_primary_focus(window, cx);
                cx.notify();
            }
        } else {
            self.pending_dirty_close = Some(PendingDirtyClosePrompt { dirty_doc_ids: dirty_docs, clean_entries, activate_after });
            cx.notify();
        }
    }

    pub(crate) fn close_single_entry(&mut self, entry: &CenterTabEntry, cx: &mut Context<Self>) {
        if let Some(sid) = entry.as_session() {
            self.agent_pty_host.update(cx, |host, cx| host.close_session_tab_view(sid, cx));
        }
        let _ = self.ctx.close_center_tab(entry);
    }

    pub(crate) fn terminate_and_close_session_tab(&mut self, session_id: &SessionId, window: &mut Window, cx: &mut Context<Self>) {
        if let Err(err) = self.ctx.terminate_session_pty(session_id) {
            self.ctx.set_status_notice(format!("Terminate failed: {err}"), true);
            cx.notify();
            return;
        }
        self.agent_pty_host.update(cx, |host, cx| host.close_session_tab_view(session_id, cx));
        let _ = self.ctx.close_center_tab(&CenterTabEntry::session(session_id.clone()));
        self.ctx.clear_status_notice();
        self.reconcile_empty_editor_center_view();
        self.restore_primary_focus(window, cx);
        cx.notify();
    }

    pub(crate) fn confirm_dirty_close_dont_save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(prompt) = self.pending_dirty_close.take() else { return };
        self.dirty_modal_nav.mark_closed();
        for id in prompt.dirty_doc_ids { let _ = self.ctx.close_doc_tab(&id); }
        for entry in prompt.clean_entries { self.close_single_entry(&entry, cx); }
        if let Some(after) = prompt.activate_after {
            self.activate_tab_entry(&after, window, cx);
        } else {
            self.reconcile_empty_editor_center_view();
            self.restore_primary_focus(window, cx);
            cx.notify();
        }
    }

    pub(crate) fn confirm_dirty_close_save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(prompt) = self.pending_dirty_close.take() else { return };
        self.dirty_modal_nav.mark_closed();
        for entry in prompt.clean_entries { self.close_single_entry(&entry, cx); }
        let mut untitled_ids = Vec::new();
        for doc_id in prompt.dirty_doc_ids {
            if self.ctx.doc_store.is_untitled(&doc_id) {
                untitled_ids.push(doc_id);
                continue;
            }
            let is_local = self.ctx.doc_store.get(&doc_id)
                .and_then(|b| b.read().ok().map(|g| g.resource().is_local())).unwrap_or(true);
            if is_local {
                if self.ctx.doc_store.save_local(&doc_id, true).ok { let _ = self.ctx.close_doc_tab(&doc_id); }
            } else {
                // Remote writes complete asynchronously. Keep the buffer alive
                // until the matching saved revision is confirmed on the UI thread.
                self.ctx.save_remote_document_and_close_async(doc_id);
            }
        }
        if let Some(after) = prompt.activate_after {
            self.activate_tab_entry(&after, window, cx);
        } else {
            self.reconcile_empty_editor_center_view();
            self.restore_primary_focus(window, cx);
            cx.notify();
        }
        if !untitled_ids.is_empty() {
            let default_dir = self.ctx.current_workspace().filter(|w| w.root.is_local())
                .map(|w| PathBuf::from(w.root.path)).or_else(dirs::home_dir)
                .unwrap_or_else(|| PathBuf::from("/tmp"));
            let prompts: Vec<_> = untitled_ids.into_iter()
                .map(|id| (id, cx.prompt_for_new_path(&default_dir, Some("Untitled.txt")))).collect();
            let ctx_clone = Arc::clone(&self.ctx);
            cx.spawn(async move |this, cx| {
                for (doc_id, rx) in prompts {
                    if let Ok(Ok(Some(save_path))) = rx.await
                        && ctx_clone.doc_store.save_as_local(&doc_id, &save_path).is_ok()
                    {
                        let _ = ctx_clone.close_doc_tab(&doc_id);
                        ctx_clone.notify_ui(UiRefreshEvent::WorkspaceChanged);
                        let _ = this.update(cx, |_, cx| cx.notify());
                    }
                }
            })
            .detach();
        }
    }

    pub(crate) fn render_dirty_close_modal(
        &self,
        prompt: &PendingDirtyClosePrompt,
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let count = prompt.dirty_doc_ids.len();
        let body = if count == 1 {
            let title = self
                .ctx
                .doc_store
                .tabs_snapshot()
                .iter()
                .find(|t| t.document_id == prompt.dirty_doc_ids[0])
                .map(|t| t.title.clone())
                .unwrap_or_else(|| "Untitled".to_owned());
            format!("Do you want to save the changes you made to '{title}'?")
        } else {
            format!("Do you want to save the changes you made to {count} files?")
        };
        let entity = cx.entity();
        let (e_cancel, e_cancel_btn, e_discard, e_save, e_enter) = (
            entity.clone(),
            entity.clone(),
            entity.clone(),
            entity.clone(),
            entity.clone(),
        );
        let dismiss = move |e: &Entity<Self>, window: &mut Window, cx: &mut App| {
            e.update(cx, |wb, cx| {
                wb.pending_dirty_close = None;
                wb.dirty_modal_nav.mark_closed();
                wb.restore_primary_focus(window, cx);
                cx.notify();
            });
        };
        let spec = ConfirmModalSpec::new(
            "workbench-dirty-close-modal",
            ModalTone::Warning,
            "Unsaved Changes",
            body,
            move |w, cx| dismiss(&e_cancel, w, cx),
        )
        .hint("Your changes will be lost if you don't save them.")
        .restore_focus(Some(self.primary_focus_handle(cx)))
        .bounds_registry(self.ctx.bounds_registry.clone())
        .on_enter(move |w, cx| {
            e_enter.update(cx, |wb, cx| wb.confirm_dirty_close_save(w, cx));
        })
        .button(ModalButton::secondary("dirty-dont-save-btn", "Don't Save", move |w, cx| {
            e_discard.update(cx, |wb, cx| wb.confirm_dirty_close_dont_save(w, cx));
        }))
        .button(ModalButton::secondary("dirty-cancel-btn", "Cancel", move |w, cx| {
            dismiss(&e_cancel_btn, w, cx);
        }))
        .button(ModalButton::primary("dirty-save-btn", "Save", move |w, cx| {
            e_save.update(cx, |wb, cx| wb.confirm_dirty_close_save(w, cx));
        }));
        render_confirm_modal(spec, theme, &self.dirty_modal_nav, window)
    }

    pub(crate) fn render_project_switcher_popover(
        &self,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let palette = ThemePalette::from_tokens(*theme);
        let workspaces = self.ctx.workspaces();
        let focused_id = self.ctx.focused_workspace_id();
        let active_id = self.ctx.active_workspace_id();
        let is_dark = palette.is_dark;
        let active_bg = palette.toolbar_active_bg();
        let action_fg = palette.readable_on(theme.accent, theme.menu_bg);
        let action_icon_fg = palette.readable_hsla_on(theme.accent, theme.menu_bg);
        let mut list = div().id("proj-switcher-list").w_full().max_h(sp(280.0)).overflow_y_scroll().flex().flex_col().gap(px(1.0));

        if focused_id.is_some() {
            list = list.child(
                div().id("proj-switcher-show-all").cursor_pointer().h(sp(26.0)).px(sp(8.0))
                    .rounded(px(Radii::SM))
                    .hover(move |s| s.bg(palette.list_hover_bg()))
                    .active(move |s| s.bg(active_bg))
                    .flex().items_center().gap(sp(6.0)).text_size(sp(12.0)).text_color(palette.text_primary())
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                        cx.stop_propagation();
                        this.project_switcher_open = false;
                        this.ctx.unfocus_workspace();
                        cx.notify();
                    }))
                    .child(codicon(icon::HOME, ICON_ROW_PX, hsla_color(theme.text_muted)))
                    .child("Show All Projects"),
            );
        }
        if workspaces.is_empty() {
            list = list.child(
                div().px(sp(10.0)).py(sp(10.0)).text_size(sp(12.0)).text_color(palette.text_muted())
                    .child("No projects added yet."),
            );
        } else {
            for ws in workspaces {
                let wid = ws.id.clone();
                let is_curr = focused_id.as_ref() == Some(&ws.id) || active_id.as_ref() == Some(&ws.id);
                let os_kind = self.ctx.resolve_os_icon_for_host(&ws.root.host);
                let check_bg = if is_curr { theme.list_inactive_selection_bg } else { theme.menu_bg };
                let check_fg = palette.readable_hsla_on(theme.accent, check_bg);
                list = list.child(
                    div().id(SharedString::from(format!("proj-switcher-{}", ws.id.as_str())))
                        .cursor_pointer().h(sp(28.0)).px(sp(8.0)).rounded(px(Radii::SM))
                        .bg(if is_curr { palette.list_inactive_selection_bg() } else { gpui::rgba(0x0000_0000) })
                        .hover(move |s| s.bg(palette.list_hover_bg()))
                        .active(move |s| s.bg(active_bg))
                        .flex().items_center().justify_between().gap(sp(6.0))
                        .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.project_switcher_open = false;
                            this.ctx.focus_workspace(&wid);
                            cx.notify();
                        }))
                        .child(
                            div().min_w_0().flex_1().flex().items_center().gap(sp(6.0)).overflow_hidden()
                                .child(color_svg_icon(os_icon_path(os_kind, is_dark), ICON_ROW_PX))
                                .child(
                                    div().min_w_0().overflow_hidden().whitespace_nowrap().truncate().text_size(sp(12.0))
                                        .font_weight(if is_curr { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                                        .text_color(palette.text_primary())
                                        .child(SharedString::from(ws.name.clone())),
                                ),
                        )
                        .when(is_curr, |el| el.child(codicon(icon::CHECK, ICON_BADGE_PX, check_fg))),
                );
            }
        }

        let popover = div()
            .id("project-switcher-popover")
            .debug_selector(|| "project-switcher-popover".to_owned())
            .w(sp(272.0)).p(px(4.0)).rounded(px(Radii::MD))
            .bg(palette.menu_bg()).border_1().border_color(palette.menu_border())
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if is_dark { 0.42 } else { 0.18 }),
                offset: point(px(0.0), px(4.0)),
                blur_radius: px(12.0),
                spread_radius: px(0.0),
            }])
            .font(ui_font()).flex().flex_col().gap(px(2.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(
                div().h(sp(22.0)).px(sp(8.0)).flex().items_center().text_size(sp(11.0))
                    .font_weight(FontWeight::SEMIBOLD).text_color(palette.text_muted())
                    .child("WORKSPACE PROJECTS"),
            )
            .child(list)
            .child(div().w_full().py(px(3.0)).child(div().w_full().h(px(1.0)).bg(palette.border_subtle())))
            .child(
                div().id("proj-switcher-add-local").cursor_pointer().h(sp(28.0)).px(sp(8.0))
                    .rounded(px(Radii::SM))
                    .hover(move |s| s.bg(palette.list_hover_bg()))
                    .active(move |s| s.bg(active_bg))
                    .flex().items_center().gap(sp(6.0)).text_size(sp(12.0))
                    .font_weight(FontWeight::MEDIUM).text_color(action_fg)
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, _, w, cx| {
                        cx.stop_propagation();
                        this.project_switcher_open = false;
                        this.on_add_project(&AddProject, w, cx);
                        cx.notify();
                    }))
                    .child(codicon(icon::ADD, ICON_ROW_PX, action_icon_fg))
                    .child("Add Project / Folder to Workspace…"),
            )
            .child(
                div().id("proj-switcher-add-remote").cursor_pointer().h(sp(26.0)).px(sp(8.0))
                    .rounded(px(Radii::SM))
                    .hover(move |s| s.bg(palette.list_hover_bg()))
                    .active(move |s| s.bg(active_bg))
                    .flex().items_center().gap(sp(6.0)).text_size(sp(12.0)).text_color(palette.text_primary())
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, _, w, cx| {
                        cx.stop_propagation();
                        this.project_switcher_open = false;
                        this.on_add_remote_project(&AddRemoteProject, w, cx);
                        cx.notify();
                    }))
                    .child(codicon(icon::CLOUD, ICON_ROW_PX, hsla_color(theme.text_muted)))
                    .child("Add Remote SSH Project…"),
            );

        deferred(
            div().id("project-switcher-backdrop").occlude().absolute().inset_0()
                .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                    cx.stop_propagation();
                    this.project_switcher_open = false;
                    cx.notify();
                }))
                .child(
                    div()
                        .absolute()
                        .top(px(TITLEBAR_HEIGHT + 2.0))
                        .left(px(if cfg!(target_os = "macos") { 90.0 } else { 16.0 }))
                        .child(popover),
                ),
        )
        .into_any_element()
    }
}
