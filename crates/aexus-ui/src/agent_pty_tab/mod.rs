//! Main-Area Native Coding Agent PTY Tab Host (`AgentPtyTabHost`).
//!
//! Renders the real native interactive CLI/TUI coding agent directly inside the Main Editor Area
//! via the shared 120Hz GPU [`TerminalCanvasView`] (`TerminalCanvasConfig::agent_pty_tab()`),
//! with ZERO chat-bubble wrapper. Maintains a persistent `HashMap<SessionId, Entity<TerminalCanvasView>>`
//! bound to `TerminalId` so tab switching and IDE<->ADE toggling reattach instantaneously with
//! ZERO process restart and 100% preserved VT scrollback.

mod header;
mod lifecycle;
mod webview;
pub(crate) use webview::CODEX_MIN_VIEWPORT_HEIGHT;

pub(crate) const AGENT_CONTEXT_STRIP_HEIGHT: f32 = 28.0;

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aexus_contract::{
    ActiveSessionActivity, CenterViewKind, EngineKind, HostId, ResourceId, SessionId, TerminalId,
    TerminalSummary, WorkspaceId,
};
use chrono::Utc;
use aexus_terminal::vt_actor::TerminalSearchMatch;
use gpui::prelude::*;
use gpui::{
    AnyElement, App, Context, Entity, FocusHandle, Focusable, Pixels, Point, SharedString,
    Subscription, Window, canvas, div,
};
use tokio::sync::Notify;

use crate::components::{
    ContextMenuNav, NativeTextInput, TerminalCanvasConfig, TerminalCanvasEvent, TerminalCanvasView,
};
use crate::event_bridge::{spawn_notify_listener, spawn_ui_event_listener};
use crate::state::{
    FocusTarget, OverlaySlot, UiBoundsRegistry, UiRefreshEvent, WebviewTabStatus,
    WebviewViewportPayload, WorkbenchContext,
};
use aexus_design::ColorRgba;
use crate::theme::{ThemePalette, rgba_color, sp, ui_font};

/// Returns opaque high-contrast `(bg, border, hover_bg)` for VS Code Modern secondary buttons,
/// guarding against transparent `button.secondaryBackground = #00000000` in Dark Modern.
pub(super) fn secondary_button_colors(
    palette: &ThemePalette,
) -> (gpui::Rgba, gpui::Rgba, gpui::Rgba) {
    let t = &palette.tokens;
    let bg = if t.button_sec_bg.a() >= 200 {
        rgba_color(t.button_sec_bg)
    } else if palette.is_dark {
        rgba_color(ColorRgba::from_rgb(0x313131))
    } else {
        rgba_color(ColorRgba::from_rgb(0xFFFFFF))
    };
    let border = if palette.is_dark {
        rgba_color(ColorRgba::from_rgb(0x454545))
    } else {
        rgba_color(ColorRgba::from_rgb(0xCECECE))
    };
    let hover = if palette.is_dark {
        rgba_color(ColorRgba::from_rgb(0x3C3C3C))
    } else {
        rgba_color(ColorRgba::from_rgb(0xEAEAEA))
    };
    (bg, border, hover)
}

/// Resolved display & runtime metadata for the active native Agent PTY tab.
#[derive(Clone, Debug)]
pub(super) struct ActiveAgentMeta {
    pub session_id: SessionId,
    pub title: String,
    pub engine: EngineKind,
    pub host: HostId,
    pub host_alias: Option<String>,
    pub cwd: String,
    pub workspace_id: Option<WorkspaceId>,
    pub project_name: String,
    pub source_path: Option<String>,
    pub terminal_id: Option<TerminalId>,
    pub pid: Option<u32>,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub activity: ActiveSessionActivity,
}

/// Active context menu anchor & kind inside [`AgentPtyTabHost`].
#[derive(Clone, Debug)]
pub(super) enum AgentMenuState {
    HeaderMore {
        session_id: SessionId,
        anchor: Point<Pixels>,
    },
    CanvasContext {
        session_id: SessionId,
        anchor: Point<Pixels>,
        has_selection: bool,
    },
}

/// Main-area host managing all open Native Coding Agent PTY tab views (`CenterViewKind::Session`).
pub struct AgentPtyTabHost {
    pub(super) ctx: Arc<WorkbenchContext>,
    focus_handle: FocusHandle,
    pub(super) canvases: HashMap<SessionId, Entity<TerminalCanvasView>>,
    canvas_notifiers: HashMap<SessionId, Arc<Notify>>,
    canvas_subs: HashMap<SessionId, Subscription>,
    host_vt_notify: Arc<Notify>,
    last_focus_seq: u64,
    last_known_activity: HashMap<SessionId, ActiveSessionActivity>,
    settle_timer_seq: u64,
    pub(super) last_spawn_error: Option<(SessionId, String)>,

    // Inline session title rename state (`28px` context strip)
    pub(super) renaming_session: Option<SessionId>,
    pub(super) rename_input: Option<Entity<NativeTextInput>>,
    pub(super) rename_sub: Option<Subscription>,
    pub(super) pending_focus_rename: bool,
    pub(super) rename_focus_acquired: bool,

    // Inline Find-in-Terminal bar state (`⌘F`)
    pub(super) find_open: bool,
    pub(super) find_session_id: Option<SessionId>,
    pub(super) find_input: Option<Entity<NativeTextInput>>,
    pub(super) find_sub: Option<Subscription>,
    pub(super) find_matches: Vec<TerminalSearchMatch>,
    pub(super) find_active_idx: Option<usize>,

    // Context menu controller & native WebView viewport cache
    pub(super) menu_nav: ContextMenuNav,
    pub(super) active_menu: Option<AgentMenuState>,
    pub(super) last_webview_viewport: Arc<Mutex<Option<WebviewViewportPayload>>>,
}

impl Focusable for AgentPtyTabHost {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl AgentPtyTabHost {
    pub fn new(ctx: Arc<WorkbenchContext>, _window: &mut Window, cx: &mut Context<Self>) -> Self {
        let host_vt_notify = Arc::new(Notify::new());
        let focus_handle = cx.focus_handle();
        let menu_nav = ContextMenuNav::new(cx).with_occlusion(Arc::clone(&ctx.occlusion));
        let last_focus_seq = ctx.focus_agent_pty_seq();

        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::AgentPtyChanged(_)
                        | UiRefreshEvent::ActiveSessionsChanged
                        | UiRefreshEvent::SessionChanged
                        | UiRefreshEvent::SessionLifecycleChanged { .. }
                        | UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::TerminalChanged
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::HostsChanged
                        | UiRefreshEvent::ZoomChanged(_)
                )
            },
            |view, events, cx| {
                let mut rebind_notifiers = false;
                for ev in events {
                    match ev {
                        UiRefreshEvent::TerminalChanged => rebind_notifiers = true,
                        UiRefreshEvent::SessionLifecycleChanged { session_id }
                            if view.ctx.cached_sessions().iter().all(|s| &s.id != session_id) =>
                        {
                            view.close_session_tab_view(session_id, cx);
                        }
                        _ => {}
                    }
                }
                if rebind_notifiers {
                    view.rebind_all_agent_notifiers();
                }
                // The host may be unmounted after navigating to an editor/special tab.
                // Clear its transient state and native-overlay occlusion even then.
                view.reconcile_session_transients(cx);
                cx.notify();
            },
        );

        // Coalesced 250ms host listener for status strip, streaming & exit-banner transitions (0% idle CPU).
        spawn_notify_listener(
            Arc::clone(&host_vt_notify),
            Some(Duration::from_millis(250)),
            cx,
            |view, cx| {
                view.poll_running_transitions(cx);
                cx.notify();
            },
        );

        Self {
            ctx, focus_handle,
            canvases: HashMap::new(), canvas_notifiers: HashMap::new(), canvas_subs: HashMap::new(),
            host_vt_notify, last_focus_seq, last_known_activity: HashMap::new(), settle_timer_seq: 0,
            last_spawn_error: None, renaming_session: None, rename_input: None, rename_sub: None,
            pending_focus_rename: false, rename_focus_acquired: false,
            find_open: false, find_session_id: None, find_input: None, find_sub: None,
            find_matches: Vec::new(), find_active_idx: None,
            menu_nav, active_menu: None, last_webview_viewport: Arc::new(Mutex::new(None)),
        }
    }

    pub(super) fn suppress_tooltips(&self) -> bool {
        self.active_menu.is_some() || self.ctx.workbench_overlay().is_some()
    }

    fn can_focus_session_surface(&self, window: &Window, cx: &App) -> bool {
        let find_has_focus = self.find_open
            && self.find_input.as_ref().is_some_and(|input| {
                input.read(cx).focus_handle(cx).contains_focused(window, cx)
            });
        self.ctx.workbench_overlay().is_none()
            && self.renaming_session.is_none()
            && self.active_menu.is_none()
            && !find_has_focus
    }

    /// Returns the host's primary `FocusHandle` (locked public signature for `workbench`).
    pub fn focus_handle(&self) -> FocusHandle {
        self.focus_handle.clone()
    }

    /// Opens or focuses a coding agent session in the Main Editor Area and attaches its live PTY
    /// canvas instantaneously without restarting an existing process or re-emitting redundant
    /// `AgentPtyChanged` focus-stealing events (`C-4`).
    pub fn open_or_focus_session(
        &mut self,
        session_id: SessionId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.last_spawn_error = None;
        let already_active = self.active_session_id().as_ref() == Some(&session_id);
        let use_webview = self.ctx.is_session_using_webview(&session_id);

        if use_webview {
            if let Err(err) = self.ctx.open_or_focus_agent_session_tab(session_id.clone()) {
                self.last_spawn_error = Some((session_id, err.clone()));
                self.ctx.set_status_notice(format!("Failed to open extension webview: {err}"), true);
            } else {
                self.reconcile_session_transients(cx);
                self.reconcile_webview_transients(cx);
                let seq = self.ctx.focus_agent_pty_seq();
                self.last_focus_seq = seq;
                if self.ctx.workbench_overlay().is_none()
                    && self.renaming_session.is_none()
                    && self.active_menu.is_none()
                {
                    window.focus(&self.focus_handle);
                    self.ctx.set_focused_target(FocusTarget::AgentPtyTab);
                }
            }
            cx.notify();
            return;
        }

        let existing_tid = self.lookup_terminal_id(&session_id);
        let terminal_res = if already_active && let Some(tid) = existing_tid {
            Ok(tid)
        } else {
            self.ctx.open_or_focus_agent_session_tab(session_id.clone())
        };
        match terminal_res {
            Ok(tid) => {
                self.reconcile_session_transients(cx);
                if self.ctx.is_session_using_webview(&session_id) {
                    self.reconcile_webview_transients(cx);
                    self.focus_active_pty(window, cx);
                    cx.notify();
                    return;
                }
                let had_canvas = self.canvases.contains_key(&session_id);
                self.ensure_canvas_binding(&session_id, tid, window, cx);
                let seq = self.ctx.focus_agent_pty_seq();
                let focus_requested = seq != self.last_focus_seq;
                self.last_focus_seq = seq;
                let allow_focus = self.can_focus_session_surface(window, cx);
                if allow_focus && (!already_active || !had_canvas || focus_requested) {
                    self.focus_session_canvas(&session_id, window, cx);
                }
            }
            Err(err) => {
                self.last_spawn_error = Some((session_id, err.clone()));
                self.ctx
                    .set_status_notice(format!("Failed to launch native agent PTY: {err}"), true);
            }
        }
        cx.notify();
    }

    /// Focuses the active Main-Area Session view (WebView host or PTY canvas).
    pub fn focus_active_pty(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.last_focus_seq = self.ctx.focus_agent_pty_seq();
        self.reconcile_session_transients(cx);
        if let Some(sid) = self.active_session_id() {
            let use_webview = self.ctx.is_session_using_webview(&sid);
            if use_webview {
                self.reconcile_webview_transients(cx);
            }
            if !self.can_focus_session_surface(window, cx) {
                return;
            }
            if use_webview {
                window.focus(&self.focus_handle);
                self.ctx.set_focused_target(FocusTarget::AgentPtyTab);
                return;
            }
            if let Some(tid) = self.lookup_terminal_id(&sid) {
                self.ensure_canvas_binding(&sid, tid, window, cx);
                self.focus_session_canvas(&sid, window, cx);
                return;
            }
        }
        window.focus(&self.focus_handle);
    }

    /// Detaches cached UI canvas / viewport state for `session_id` when its center tab closes
    /// (does NOT terminate the underlying PTY process or dispose the live WebView).
    pub fn close_session_tab_view(&mut self, session_id: &SessionId, cx: &mut Context<Self>) {
        if self.find_session_id.as_ref() == Some(session_id) {
            self.reset_find_session(cx);
        }
        if self.renaming_session.as_ref() == Some(session_id) {
            self.reset_inline_rename_state();
        }
        let closes_menu = match self.active_menu.as_ref() {
            Some(AgentMenuState::HeaderMore { session_id: sid, .. })
            | Some(AgentMenuState::CanvasContext { session_id: sid, .. }) => sid == session_id,
            None => false,
        };
        if closes_menu {
            self.clear_active_menu();
        }
        self.detach_canvas(session_id);
        if let Ok(mut vp) = self.last_webview_viewport.lock()
            && vp.as_ref().is_some_and(|p| &p.session_id == session_id)
        {
            *vp = None;
        }
        if self.last_spawn_error.as_ref().is_some_and(|(s, _)| s == session_id) {
            self.last_spawn_error = None;
        }
        cx.notify();
    }

    fn detach_canvas(&mut self, session_id: &SessionId) {
        self.canvases.remove(session_id);
        self.canvas_notifiers.remove(session_id);
        self.canvas_subs.remove(session_id);
        self.last_known_activity.remove(session_id);
    }

    fn discard_missing_terminal_canvas(&mut self, session_id: &SessionId, cx: &mut Context<Self>) {
        if self.find_session_id.as_ref() == Some(session_id) {
            self.reset_find_session(cx);
        }
        self.detach_canvas(session_id);
    }

    pub(super) fn active_session_id(&self) -> Option<SessionId> {
        match self.ctx.active_center_view() {
            CenterViewKind::Session { session_id } => Some(session_id),
            _ => None,
        }
    }

    pub(super) fn lookup_terminal_id(&self, session_id: &SessionId) -> Option<TerminalId> {
        self.ctx
            .terminal_registry
            .read()
            .ok()
            .and_then(|reg| reg.terminal_for_session(session_id))
    }

    pub(super) fn focus_session_canvas(&self, session_id: &SessionId, window: &mut Window, cx: &App) {
        if let Some(canvas_entity) = self.canvases.get(session_id) {
            canvas_entity.read(cx).focus(window);
            self.ctx.set_focused_target(FocusTarget::AgentPtyTab);
        } else {
            window.focus(&self.focus_handle);
        }
    }

    /// Ensures `self.canvases` holds a `TerminalCanvasView` bound to `terminal_id`, preserving
    /// any existing canvas & scrollback when already bound to the same `TerminalId`.
    pub(super) fn ensure_canvas_binding(
        &mut self,
        session_id: &SessionId,
        terminal_id: TerminalId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(existing) = self.canvases.get(session_id).cloned() {
            if existing.read(cx).terminal_id() != &terminal_id {
                // Search result coordinates belong to the outgoing terminal buffer.
                if self.find_session_id.as_ref() == Some(session_id) {
                    self.reset_find_session(cx);
                }
                let tid_update = terminal_id.clone();
                existing.update(cx, |view, cx| view.set_terminal_id(tid_update, cx));
                self.attach_pty_notifier(session_id, &terminal_id);
            }
            return;
        }

        let canvas_notify = Arc::new(Notify::new());
        let theme = self.ctx.theme();
        let ctx_for_theme = Arc::clone(&self.ctx);
        let registry = Arc::clone(&self.ctx.terminal_registry);
        let dragging_flag = Arc::clone(&self.ctx.is_dragging_sash);
        let notify_for_canvas = Arc::clone(&canvas_notify);
        let tid_for_canvas = terminal_id.clone();

        let canvas_entity = cx.new(move |cx| {
            TerminalCanvasView::new(
                tid_for_canvas,
                registry,
                notify_for_canvas,
                TerminalCanvasConfig::agent_pty_tab(),
                theme,
                cx,
            )
            .with_theme_provider(Arc::new(move || ctx_for_theme.theme()))
            .with_dragging_sash_flag(dragging_flag)
        });

        let sid_sub = session_id.clone();
        let sub = cx.subscribe_in(
            &canvas_entity,
            window,
            move |this, _emitter, event: &TerminalCanvasEvent, window, cx| {
                this.handle_canvas_event(&sid_sub, event, window, cx);
            },
        );

        self.canvases.insert(session_id.clone(), canvas_entity);
        self.canvas_notifiers.insert(session_id.clone(), canvas_notify);
        self.canvas_subs.insert(session_id.clone(), sub);
        self.attach_pty_notifier(session_id, &terminal_id);
    }

    fn attach_pty_notifier(&self, session_id: &SessionId, terminal_id: &TerminalId) {
        let Some(canvas_notify) = self.canvas_notifiers.get(session_id).cloned() else {
            return;
        };
        let host_notify = Arc::clone(&self.host_vt_notify);
        if let Ok(reg) = self.ctx.terminal_registry.read()
            && let Some(pty) = reg.pty_session(terminal_id)
        {
            pty.set_notifier(Some(Arc::new(move || {
                canvas_notify.notify_one();
                host_notify.notify_one();
            })));
        }
    }

    fn rebind_all_agent_notifiers(&self) {
        let pairs: Vec<(SessionId, TerminalId)> = self
            .canvases
            .keys()
            .filter_map(|sid| self.lookup_terminal_id(sid).map(|tid| (sid.clone(), tid)))
            .collect();
        for (sid, tid) in pairs {
            self.attach_pty_notifier(&sid, &tid);
        }
    }

    fn classify_canvas_activity(term: &TerminalSummary, now_ms: i64, is_focused: bool) -> ActiveSessionActivity {
        const STREAMING_WINDOW_MS: i64 = 2_500;
        if !term.running {
            return ActiveSessionActivity::Exited;
        }
        if term
            .last_bell_at_ms
            .is_some_and(|bell_ms| bell_ms > term.last_input_at_ms)
            && !is_focused
        {
            return ActiveSessionActivity::NeedsAttention;
        }
        if term.last_output_at_ms == 0
            && now_ms.saturating_sub(term.started_at_ms) < STREAMING_WINDOW_MS
        {
            return ActiveSessionActivity::Starting;
        }
        if term.last_output_at_ms > 0
            && now_ms.saturating_sub(term.last_output_at_ms) < STREAMING_WINDOW_MS
        {
            return ActiveSessionActivity::Streaming;
        }
        ActiveSessionActivity::WaitingInput
    }

    fn poll_running_transitions(&mut self, cx: &mut Context<Self>) {
        let now_ms = Utc::now().timestamp_millis();
        let active_sid = self.active_session_id();
        let is_agent_focused = self.ctx.focused_target() == FocusTarget::AgentPtyTab;
        let mut changed_ids = Vec::new();
        let mut any_streaming = false;
        let cached_sessions = self.ctx.cached_sessions();
        if let Ok(reg) = self.ctx.terminal_registry.read() {
            for sid in self.canvases.keys() {
                if let Some(tid) = reg.terminal_for_session(sid)
                    && let Some(summary) = reg.get(&tid)
                {
                    let focused = is_agent_focused && active_sid.as_ref() == Some(sid);
                    let mut next = Self::classify_canvas_activity(&summary, now_ms, focused);
                    if summary.running
                        && next == ActiveSessionActivity::WaitingInput
                        && cached_sessions
                            .iter()
                            .find(|s| &s.id == sid)
                            .is_some_and(|s| self.ctx.session_manager.external_session_running(s))
                    {
                        next = ActiveSessionActivity::Streaming;
                    }
                    if matches!(
                        next,
                        ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming
                    ) {
                        any_streaming = true;
                    }
                    let prev = self.last_known_activity.insert(sid.clone(), next);
                    if prev.is_some_and(|p| p != next)
                        || (prev.is_none() && next != ActiveSessionActivity::WaitingInput)
                    {
                        changed_ids.push(sid.clone());
                    }
                }
            }
        }
        for sid in &changed_ids {
            self.ctx.notify_ui(UiRefreshEvent::AgentPtyChanged(sid.clone()));
        }
        if !changed_ids.is_empty() {
            self.ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        }
        if any_streaming {
            self.settle_timer_seq = self.settle_timer_seq.wrapping_add(1);
            let seq = self.settle_timer_seq;
            cx.spawn(async move |this, cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(2_600))
                    .await;
                let _ = this.update(cx, |view, cx| {
                    if view.settle_timer_seq == seq {
                        view.poll_running_transitions(cx);
                        cx.notify();
                    }
                });
            })
            .detach();
        }
    }

    fn handle_canvas_event(
        &mut self,
        session_id: &SessionId,
        event: &TerminalCanvasEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Cached canvases may still emit queued events after a center-view switch.
        if self.active_session_id().as_ref() != Some(session_id)
            || self.ctx.is_session_using_webview(session_id)
        {
            return;
        }
        match event {
            TerminalCanvasEvent::FindRequested => self.open_find_bar(session_id.clone(), window, cx),
            TerminalCanvasEvent::FileLinkClicked {
                raw_path,
                line_1based,
                col_1based,
            } => self.open_file_link_from_pty(session_id, raw_path, *line_1based, *col_1based),
            TerminalCanvasEvent::ContextMenuRequested {
                position,
                has_selection,
            } => {
                self.active_menu = Some(AgentMenuState::CanvasContext {
                    session_id: session_id.clone(),
                    anchor: *position,
                    has_selection: *has_selection,
                });
                cx.notify();
            }
            TerminalCanvasEvent::ScrollbackCleared => {
                if self.find_session_id.as_ref() == Some(session_id) {
                    self.reset_find_session(cx);
                    cx.notify();
                }
            }
            TerminalCanvasEvent::Focused => self.ctx.set_focused_target(FocusTarget::AgentPtyTab),
            TerminalCanvasEvent::UrlClicked(_) | TerminalCanvasEvent::Blurred => {}
        }
    }

    fn open_file_link_from_pty(
        &self,
        session_id: &SessionId,
        raw_path: &str,
        line_1based: Option<usize>,
        col_1based: Option<usize>,
    ) {
        let (host, cwd) = self
            .resolve_session_meta(session_id)
            .map(|m| (m.host, m.cwd))
            .unwrap_or_else(|| (HostId::local(), String::new()));
        if host.is_local() {
            let cand = Path::new(raw_path);
            let resolved = if cand.is_absolute() || cwd.trim().is_empty() {
                cand.to_path_buf()
            } else {
                Path::new(&cwd).join(cand)
            };
            if resolved.is_file() {
                if let Some(col) = col_1based
                    && let Ok(mut ui) = self.ctx.ui_state.write()
                {
                    ui.cursor_status.pending_jump_col = Some(col);
                }
                let _ = self.ctx.open_file_at_line(&resolved, line_1based);
            }
        } else {
            let full = if raw_path.starts_with('/') || cwd.trim().is_empty() {
                raw_path.to_owned()
            } else {
                format!("{}/{}", cwd.trim_end_matches('/'), raw_path)
            };
            self.ctx.open_remote_resource_at_line(
                ResourceId::remote(host, full),
                line_1based,
                col_1based,
            );
        }
    }

    pub(super) fn restart_session(
        &mut self,
        session_id: &SessionId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.active_session_id().as_ref() != Some(session_id)
            || self.ctx.is_session_using_webview(session_id)
        {
            return;
        }
        self.last_spawn_error = None;
        match self.ctx.restart_session_pty(session_id) {
            Ok(new_tid) => {
                if self.ctx.is_session_using_webview(session_id) {
                    self.reconcile_webview_transients(cx);
                } else {
                    self.ensure_canvas_binding(session_id, new_tid, window, cx);
                    self.last_known_activity
                        .insert(session_id.clone(), ActiveSessionActivity::Starting);
                }
                self.focus_active_pty(window, cx);
            }
            Err(err) => {
                if self.lookup_terminal_id(session_id).is_none() {
                    self.discard_missing_terminal_canvas(session_id, cx);
                }
                self.last_spawn_error = Some((session_id.clone(), err.clone()));
                self.ctx.set_status_notice(format!("Restart failed: {err}"), true);
            }
        }
        cx.notify();
    }

    pub(super) fn open_session_project_changes(&self, meta: &ActiveAgentMeta) {
        let Some(workspace) = self.ctx.resolve_workspace_for_session(
            &meta.host,
            &meta.cwd,
            meta.workspace_id.as_ref(),
        ) else {
            self.ctx.set_status_notice("This session has no associated project workspace.", true);
            return;
        };

        // Multi-Diff resolves its repository via current_workspace(), which gives
        // priority to a focused project over the active project selection.
        let selected = if self.ctx.focused_workspace_id().is_some() {
            self.ctx.focused_workspace_id().as_ref() == Some(&workspace.id)
                || self.ctx.focus_workspace(&workspace.id)
        } else {
            self.ctx.select_workspace(&workspace.id)
        };
        if selected {
            self.ctx.open_diff_tab();
        } else {
            self.ctx.set_status_notice("The session's project workspace is no longer available.", true);
        }
    }

    pub(super) fn open_session_shell(&self, meta: &ActiveAgentMeta) {
        self.ctx.open_session_terminal(&meta.host, &meta.cwd);
    }

    pub(super) fn default_new_session_target(&self) -> (String, HostId, Option<WorkspaceId>) {
        if let Some(ws) = self.ctx.current_workspace() {
            (ws.root.path, ws.root.host, Some(ws.id))
        } else {
            let cwd = dirs::home_dir()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| ".".to_owned());
            (cwd, HostId::local(), None)
        }
    }

    fn is_pending_external_discovery(&self, sid: &SessionId) -> bool {
        if !sid.as_str().starts_with("ext:") {
            return false;
        }
        let sessions = self.ctx.cached_sessions();
        !sessions.iter().any(|s| &s.id == sid)
            && !sessions.iter().any(|s| s.id.as_str().starts_with("ext:"))
    }

    fn infer_engine_from_session_id(sid: &SessionId) -> EngineKind {
        if let Some(rest) = sid.as_str().strip_prefix("ext:")
            && let Some((eng, _)) = rest.split_once(':')
        {
            match eng.to_ascii_lowercase().as_str() {
                "claude" => return EngineKind::Claude,
                "codex" => return EngineKind::Codex,
                "kilo" => return EngineKind::Kilo,
                "opencode" => return EngineKind::Opencode,
                "dsh" => return EngineKind::Dsh,
                "antigravity" => return EngineKind::Antigravity,
                "cline" => return EngineKind::Cline,
                "pi" => return EngineKind::Pi,
                _ => {}
            }
        }
        EngineKind::Claude
    }

    /// Reconcile transient controls before focus routing, including when the host is no
    /// longer mounted. Never restore focus to the outgoing session from this path.
    fn reconcile_session_transients(&mut self, cx: &mut Context<Self>) {
        let active = self.active_session_id();
        if self.find_session_id.as_ref().is_some_and(|sid| Some(sid) != active.as_ref()) {
            self.reset_find_session(cx);
        }
        if self.renaming_session.as_ref().is_some_and(|sid| Some(sid) != active.as_ref()) {
            self.reset_inline_rename_state();
        }
        let stale_menu = self.active_menu.as_ref().is_some_and(|menu| {
            let sid = match menu {
                AgentMenuState::HeaderMore { session_id, .. }
                | AgentMenuState::CanvasContext { session_id, .. } => session_id,
            };
            Some(sid) != active.as_ref()
        });
        if stale_menu {
            self.clear_active_menu();
        }
        if self.active_menu.is_none() {
            self.menu_nav.mark_closed();
        }
        self.ctx.occlusion.set_slot(OverlaySlot::AgentHeaderMenu, self.active_menu.is_some());
    }

    pub(super) fn clear_active_menu(&mut self) {
        let had_menu = self.active_menu.take().is_some();
        self.menu_nav.mark_closed();
        self.ctx.occlusion.set_slot(OverlaySlot::AgentHeaderMenu, false);
        if had_menu {
            self.clear_cached_webview_viewport();
        }
    }

    fn reconcile_webview_transients(&mut self, cx: &mut Context<Self>) {
        if self.find_session_id.is_some() {
            self.reset_find_session(cx);
        }
        if matches!(self.active_menu.as_ref(), Some(AgentMenuState::CanvasContext { .. })) {
            self.clear_active_menu();
        }
    }

    fn sync_active_session_on_render(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.reconcile_session_transients(cx);
        let Some(sid) = self.active_session_id() else {
            return;
        };

        if self.is_pending_external_discovery(&sid) {
            if self.last_spawn_error.as_ref().is_some_and(|(s, _)| s == &sid) {
                self.last_spawn_error = None;
            }
            return;
        }

        let use_webview = self.ctx.is_session_using_webview(&sid);
        if use_webview {
            self.reconcile_webview_transients(cx);
            // Error is a stable, user-visible state. Reopening on every render would
            // repeatedly launch the extension and replace Retry with the loading spinner.
            let needs_open = self.ctx.webview_bridge().is_some_and(|bridge| {
                matches!(bridge.session_status(&sid), WebviewTabStatus::Idle)
            });
            if needs_open && self.last_spawn_error.as_ref().is_none_or(|(s, _)| s != &sid) {
                let should_focus = self.ctx.focused_target() == FocusTarget::AgentPtyTab;
                if let Err(err) = self
                    .ctx
                    .open_or_focus_agent_session_tab_with_focus(sid.clone(), should_focus)
                {
                    self.last_spawn_error = Some((sid.clone(), err));
                }
            }
        } else if let Some(tid) = self.lookup_terminal_id(&sid) {
            self.ensure_canvas_binding(&sid, tid, window, cx);
        } else {
            if self.canvases.contains_key(&sid) {
                self.discard_missing_terminal_canvas(&sid, cx);
            }
            if self.last_spawn_error.as_ref().is_none_or(|(s, _)| s != &sid) {
                let should_focus = self.ctx.focused_target() == FocusTarget::AgentPtyTab;
                match self
                    .ctx
                    .open_or_focus_agent_session_tab_with_focus(sid.clone(), should_focus)
                {
                    Ok(tid) => {
                        if self.ctx.is_session_using_webview(&sid) {
                            self.reconcile_webview_transients(cx);
                        } else {
                            self.ensure_canvas_binding(&sid, tid, window, cx);
                        }
                    }
                    Err(err) => self.last_spawn_error = Some((sid.clone(), err)),
                }
            }
        }

        let seq = self.ctx.focus_agent_pty_seq();
        if seq != self.last_focus_seq {
            self.last_focus_seq = seq;
            if self.can_focus_session_surface(window, cx) {
                if self.ctx.is_session_using_webview(&sid) {
                    window.focus(&self.focus_handle);
                    self.ctx.set_focused_target(FocusTarget::AgentPtyTab);
                } else {
                    self.focus_session_canvas(&sid, window, cx);
                }
            }
        }

        if self.pending_focus_rename {
            self.pending_focus_rename = false;
            if let Some(input) = self.rename_input.clone() {
                let host_ent = cx.entity().clone();
                window.defer(cx, move |window, cx| {
                    let rename_is_active = {
                        let host = host_ent.read(cx);
                        host.renaming_session.is_some()
                            && host.renaming_session == host.active_session_id()
                            && host.rename_input.as_ref().is_some_and(|e| *e == input)
                    };
                    if rename_is_active {
                        let fh = input.read(cx).focus_handle(cx);
                        window.focus(&fh);
                        input.update(cx, |inp, cx| inp.select_all(cx));
                        if fh.is_focused(window) {
                            host_ent.update(cx, |this, _| this.rename_focus_acquired = true);
                        }
                    }
                });
            }
        }
    }
}

pub(super) fn bounds_probe(registry: UiBoundsRegistry, selector: impl Into<String>) -> AnyElement {
    let selector = selector.into();
    canvas(
        move |bounds, _window, _cx| registry.record_bounds(selector.clone(), bounds),
        |_, _, _, _| {},
    )
    .absolute()
    .inset_0()
    .into_any_element()
}

impl Render for AgentPtyTabHost {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.sync_active_session_on_render(window, cx);

        let palette = ThemePalette::from_tokens(self.ctx.theme());
        let Some(sid) = self.active_session_id() else {
            self.menu_nav.mark_closed();
            return self.render_empty_state(&palette, cx);
        };

        let pending_discovery = self.is_pending_external_discovery(&sid);
        let meta = self.resolve_session_meta(&sid).unwrap_or_else(|| ActiveAgentMeta {
            session_id: sid.clone(),
            title: if pending_discovery {
                "Loading session…".to_owned()
            } else {
                "Agent Session".to_owned()
            },
            engine: Self::infer_engine_from_session_id(&sid),
            host: HostId::local(),
            host_alias: None,
            cwd: String::new(),
            workspace_id: None,
            project_name: "Workspace".to_owned(),
            source_path: None,
            terminal_id: self.lookup_terminal_id(&sid),
            pid: None,
            running: false,
            exit_code: None,
            activity: ActiveSessionActivity::Exited,
        });
        let spawn_err = if pending_discovery {
            None
        } else {
            self.last_spawn_error
                .as_ref()
                .filter(|(s, _)| s == &sid)
                .map(|(_, m)| m.clone())
        };

        let use_webview = self.ctx.is_session_using_webview(&sid);
        let body: AnyElement = if use_webview {
            self.render_webview_viewport(&meta, spawn_err.as_deref(), &palette, window, cx)
        } else {
            let mut canvas_area = div()
                .id("agent-pty-canvas-wrapper")
                .debug_selector(|| "agent-pty-canvas".to_owned())
                .relative().flex_1().min_h_0().w_full().overflow_hidden().bg(palette.editor_bg())
                .child(bounds_probe(self.ctx.bounds_registry.clone(), "agent-pty-canvas"));

            if let Some(canvas_entity) = self.canvases.get(&sid).cloned() {
                canvas_area = canvas_area.child(canvas_entity);
            } else if let Some(err_msg) = spawn_err {
                canvas_area = canvas_area.child(self.render_spawn_error_state(&meta, &err_msg, &palette, cx));
            } else {
                canvas_area = canvas_area.child(
                    div().size_full().flex().items_center().justify_center()
                        .text_size(sp(12.0)).text_color(palette.text_secondary())
                        .child(if pending_discovery {
                            "Loading session…"
                        } else {
                            "Starting native coding agent PTY…"
                        }),
                );
            }
            if self.find_open && self.find_session_id.as_ref() == Some(&sid) {
                canvas_area = canvas_area.child(self.render_find_bar(&palette, cx));
            }
            canvas_area.into_any_element()
        };

        let show_readonly_banner = use_webview && self.ctx.is_codex_read_only_tab(&sid);
        if !show_readonly_banner {
            self.ctx
                .bounds_registry
                .remove_bounds("agent-readonly-external-banner");
            self.ctx
                .bounds_registry
                .remove_bounds("agent-readonly-resume-btn");
        }
        let mut root = div()
            .id(SharedString::from(format!("agent-pty-tab-root-{}", sid.as_str())))
            .debug_selector(|| "agent-pty-tab-root".to_owned())
            .relative().size_full().min_h_0().flex().flex_col()
            .bg(palette.editor_bg()).font(ui_font()).track_focus(&self.focus_handle)
            .child(bounds_probe(self.ctx.bounds_registry.clone(), "agent-pty-tab-root"))
            .child(self.render_context_strip(&meta, &palette, window, cx))
            .when(show_readonly_banner, |el| {
                el.child(self.render_readonly_external_banner(&meta, &palette, cx))
            })
            .child(body);

        if !use_webview && !meta.running && meta.terminal_id.is_some() {
            root = root.child(self.render_exit_bar(&meta, &palette, cx));
        }
        if let Some(menu_el) = self.render_active_menu(&meta, &palette, window, cx) {
            root = root.child(menu_el);
        } else {
            self.menu_nav.mark_closed();
        }
        root.into_any_element()
    }
}
