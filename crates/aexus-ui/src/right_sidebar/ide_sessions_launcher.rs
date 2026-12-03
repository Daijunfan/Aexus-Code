//! IDE session list for the project selected in Explorer.

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::time::Duration;

use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, CenterViewKind, EngineKind, HostId, SessionId,
    SessionState, SessionSummary, WorkspaceFolder, WorkspaceId,
};
use gpui::prelude::*;
use gpui::{
    AnyElement, App, AsyncApp, Context, Entity, FocusHandle, Focusable, KeyDownEvent,
    ListAlignment, ListState, Pixels, Point, Subscription, Task, Window, div, list, px,
};

use crate::assets::icon;
use crate::components::scrollbar::render_scrollbar_for_list;
use crate::components::{
    ContextMenuNav, ModalNav, NativeTextInput, TextInputEvent, TextInputOptions,
};
use crate::event_bridge::spawn_ui_event_listener;
use crate::state::{FocusTarget, OverlaySlot, UiRefreshEvent, WorkbenchContext};
use crate::theme::{ThemePalette, sp, ui_font, zoom_from_window};
use crate::ui_utils::{contains_ascii_ci, format_relative_time_short};

use super::{
    ActiveTier, InlineRenameSlot, bounds_probe, canonical_host_id, classify_active_tier,
    extract_external_key_from_id, live_breathing_phase_on, render_primary_cta_button,
    resolve_workspace_canonical, sort_sessions_stable, sync_list_visual_rows,
};

#[derive(Clone)]
pub(super) enum IdeLauncherMenu {
    EngineLauncher(Point<Pixels>),
    HeaderMore(Point<Pixels>),
    RowContext { session: Box<SessionSummary>, anchor: Point<Pixels> },
}

#[derive(Clone)]
pub(super) struct IdeBatchDeleteModal {
    pub session_ids: Vec<SessionId>,
    pub workspace_id: Option<WorkspaceId>,
    pub delete_disk_transcripts: bool,
}

struct ProjectSessionRows {
    workspace_id: WorkspaceId,
    workspaces: Vec<WorkspaceFolder>,
    catalog: Arc<[SessionSummary]>,
    rows: Option<Arc<[SessionSummary]>>,
    _task: Task<()>,
}

/// Flat, filterable session list with per-project ordering and real-time running state overlay.
pub struct IdeSessionsLauncherView {
    pub(super) ctx: Arc<WorkbenchContext>,
    pub(super) focus_handle: FocusHandle,
    pub(super) filter_input: Entity<NativeTextInput>,
    _filter_sub: Subscription,
    search_query: String,
    pub(super) engine_filter: Option<EngineKind>,
    workspace_id: Option<WorkspaceId>,
    project_rows: Option<ProjectSessionRows>,
    pub(super) show_hidden: bool,
    pub(super) selected_sessions: HashSet<SessionId>,
    pub(super) selection_anchor: Option<SessionId>,
    pub(super) visible_session_order: Vec<SessionId>,
    pub(super) list_state: ListState,
    pub(super) prev_list_rows: Vec<(String, u64)>,
    last_zoom: f32,
    live_ticker_task: Option<Task<()>>,
    last_active_sig: u64,
    window_sub_bound: bool,
    _window_sub: Option<Subscription>,
    pub(super) rename: InlineRenameSlot,
    pub(super) menu_nav: ContextMenuNav,
    pub(super) modal_nav: ModalNav,
    pub(super) active_menu: Option<IdeLauncherMenu>,
    pub(super) batch_delete_modal: Option<IdeBatchDeleteModal>,
}

impl Focusable for IdeSessionsLauncherView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl IdeSessionsLauncherView {
    pub fn new(ctx: Arc<WorkbenchContext>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus_handle = cx.focus_handle();
        let menu_nav = ContextMenuNav::new(cx).with_occlusion(Arc::clone(&ctx.occlusion));
        let modal_nav = ModalNav::new(cx).with_occlusion(Arc::clone(&ctx.occlusion));
        let (theme, ctx_theme) = (ctx.theme(), Arc::clone(&ctx));

        let filter_opts = TextInputOptions::new("ide-sessions-filter-input")
            .debug_selector("ide-sessions-filter-input")
            .placeholder("Filter sessions…")
            .leading_icon(icon::SEARCH)
            .height_px(22.0)
            .radius_px(4.0)
            .show_clear_button(true);
        let filter_input = cx.new(|cx| {
            NativeTextInput::new(filter_opts, theme, cx)
                .with_theme_provider(Arc::new(move || ctx_theme.theme()))
        });
        let filter_sub = cx.subscribe_in(
            &filter_input,
            window,
            |this, _, ev: &TextInputEvent, window, cx| match ev {
                TextInputEvent::Changed(text) => {
                    this.search_query = text.clone();
                    this.list_state.reset(0);
                    this.prev_list_rows.clear();
                    cx.notify();
                }
                TextInputEvent::Cancelled => {
                    this.search_query.clear();
                    this.filter_input.update(cx, |inp, cx| inp.clear(cx));
                    window.focus(&this.focus_handle);
                    this.list_state.reset(0);
                    this.prev_list_rows.clear();
                    cx.notify();
                }
                _ => {}
            },
        );

        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::SessionChanged
                        | UiRefreshEvent::ActiveSessionsChanged
                        | UiRefreshEvent::AgentPtyChanged(_)
                        | UiRefreshEvent::TerminalChanged
                        | UiRefreshEvent::SessionLifecycleChanged { .. }
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::WorkspaceSelectionChanged
                        | UiRefreshEvent::HostsChanged
                        | UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::ZoomChanged(_)
                )
            },
            |view, _, cx| view.refresh(cx),
        );

        Self {
            ctx,
            focus_handle,
            filter_input,
            _filter_sub: filter_sub,
            search_query: String::new(),
            engine_filter: None,
            workspace_id: None,
            project_rows: None,
            show_hidden: false,
            selected_sessions: HashSet::new(),
            selection_anchor: None,
            visible_session_order: Vec::new(),
            list_state: ListState::new(0, ListAlignment::Top, px(240.0)),
            prev_list_rows: Vec::new(),
            last_zoom: 1.0,
            live_ticker_task: None,
            last_active_sig: 0,
            window_sub_bound: false,
            _window_sub: None,
            rename: InlineRenameSlot::default(),
            menu_nav,
            modal_nav,
            active_menu: None,
            batch_delete_modal: None,
        }
    }

    pub(super) fn suppress_tooltips(&self) -> bool {
        self.active_menu.is_some()
            || self.batch_delete_modal.is_some()
            || self.ctx.workbench_overlay().is_some()
    }

    pub fn focus_handle(&self) -> FocusHandle {
        self.focus_handle.clone()
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        // Force immediate re-render even when `cached_sessions()` Arc pointer is unchanged,
        // because `render()` overlays live `ctx.list_active_sessions()` & external activity.
        cx.notify();
    }

    pub(super) fn open_session_with_notice(&self, sid: SessionId) {
        if let Err(err) = self.ctx.open_or_focus_agent_session_tab(sid) {
            self.ctx.set_status_notice(format!("Failed to open session: {err}"), true);
        }
    }

    pub(super) fn trigger_rescan(&self) {
        if let Some(workspace) = self.ctx.current_workspace() {
            self.ctx.trigger_scoped_discovery(workspace.root.host, workspace.root.path, true);
        }
    }

    fn compute_active_sig(active: &[ActiveSessionSnapshot]) -> u64 {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        let mut any_running = false;
        active.len().hash(&mut h);
        for s in active {
            s.session_id.hash(&mut h);
            s.title.hash(&mut h);
            s.activity.hash(&mut h);
            if classify_active_tier(s) == ActiveTier::Running {
                any_running = true;
            }
            s.unread_output.hash(&mut h);
            s.exit_code.hash(&mut h);
            s.open_in_center_tab.hash(&mut h);
            s.pid.hash(&mut h);
            format_relative_time_short(s.last_activity_at_ms).hash(&mut h);
        }
        if any_running {
            live_breathing_phase_on().hash(&mut h);
        }
        h.finish()
    }

    /// Keeps a lightweight ticker alive whenever ANY live session is running (including external
    /// `terminal_id == None` Antigravity / Codex / Claude / OpenCode processes when Aexus Code is
    /// side-by-side in the background), dropping to `None` (`0.0%` CPU) when idle.
    fn sync_live_ticker(&mut self, has_running: bool, _window: &Window, cx: &mut Context<Self>) {
        if !has_running {
            self.live_ticker_task = None;
            return;
        }
        if self.live_ticker_task.is_some() {
            return;
        }
        self.live_ticker_task = Some(cx.spawn(async move |this, cx: &mut AsyncApp| {
            loop {
                cx.background_executor().timer(Duration::from_millis(850)).await;
                let keep = this
                    .update(cx, |v, cx| {
                        let active = v.ctx.list_active_sessions();
                        let sig = Self::compute_active_sig(&active);
                        if sig != v.last_active_sig {
                            v.last_active_sig = sig;
                            cx.notify();
                        }
                        let still_running = active
                            .iter()
                            .any(|s| s.activity != ActiveSessionActivity::Exited);
                        if !still_running {
                            v.live_ticker_task = None;
                        }
                        still_running
                    })
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
        }));
    }

    fn sync_project_rows(&mut self, workspace: Option<&WorkspaceFolder>, cx: &mut Context<Self>) {
        let Some(workspace) = workspace else {
            self.project_rows = None;
            return;
        };
        let catalog = self.ctx.cached_sessions();
        let workspaces = self.ctx.workspaces();
        if self.project_rows.as_ref().is_some_and(|cached| {
            cached.workspace_id == workspace.id
                && Arc::ptr_eq(&cached.catalog, &catalog)
                && cached.workspaces.len() == workspaces.len()
                && cached.workspaces.iter().zip(&workspaces).all(|(a, b)| a.id == b.id && a.root == b.root)
        }) {
            return;
        }

        let rows = self.project_rows.as_ref()
            .filter(|cached| cached.workspace_id == workspace.id)
            .and_then(|cached| cached.rows.clone());
        let workspace_id = workspace.id.clone();
        let target = workspace_id.clone();
        let expected_workspace = workspace_id.clone();
        let expected_catalog = Arc::clone(&catalog);
        let expected_folders = workspaces.clone();
        let source = Arc::clone(&catalog);
        let folders = workspaces.clone();
        let ctx_canon = Arc::clone(&self.ctx);
        let runtime = self.ctx.tokio_rt.clone();
        let task = cx.spawn(async move |view, cx| {
            let rows = runtime.spawn_blocking(move || {
                let mut locations = HashMap::new();
                source.iter().filter(|session| {
                    *locations.entry((&session.host, session.cwd.as_str(), session.workspace_id.as_ref()))
                        .or_insert_with(|| {
                            if WorkbenchContext::match_workspace_index(
                                &folders, &session.host, &session.cwd, session.workspace_id.as_ref(),
                            ).is_some_and(|index| folders[index].id == target) {
                                return true;
                            }
                            resolve_workspace_canonical(
                                &ctx_canon,
                                &session.host,
                                &session.cwd,
                                session.workspace_id.as_ref(),
                            )
                            .is_some_and(|ws| ws.id == target)
                        })
                }).cloned().collect::<Vec<_>>()
            }).await.unwrap_or_default();
            let _ = view.update(cx, |view, cx| {
                if let Some(cached) = view.project_rows.as_mut()
                    && cached.workspace_id == expected_workspace
                    && Arc::ptr_eq(&cached.catalog, &expected_catalog)
                    && cached.workspaces.len() == expected_folders.len()
                    && cached.workspaces.iter().zip(&expected_folders).all(|(a, b)| a.id == b.id && a.root == b.root)
                {
                    cached.rows = Some(Arc::from(rows));
                    cx.notify();
                }
            });
        });
        self.project_rows = Some(ProjectSessionRows {
            workspace_id, workspaces, catalog, rows, _task: task,
        });
    }

    fn matches_filters(&self, s: &SessionSummary, q: &str, project_name: &str) -> bool {
        if self.engine_filter.is_some_and(|e| s.engine != e) {
            return false;
        }
        if q.is_empty() {
            return true;
        }
        contains_ascii_ci(s.effective_title(), q)
            || contains_ascii_ci(s.engine.display_name(), q)
            || contains_ascii_ci(project_name, q)
            || contains_ascii_ci(&s.cwd, q)
            || (s.state == SessionState::Running && contains_ascii_ci("running", q))
    }

    fn sync_workspace(&mut self, workspace: Option<&WorkspaceFolder>) {
        let workspace_id = workspace.map(|ws| &ws.id);
        if self.workspace_id.as_ref() != workspace_id {
            self.workspace_id = workspace_id.cloned();
            self.selected_sessions.clear();
            self.selection_anchor = None;
            self.active_menu = None;
            self.menu_nav.mark_closed();
            self.batch_delete_modal = None;
            self.modal_nav.mark_closed();
            self.rename = InlineRenameSlot::default();
            self.list_state.reset(0);
            self.prev_list_rows.clear();
            if let Some(ws) = workspace {
                let canon_host = canonical_host_id(&self.ctx, &ws.root.host);
                self.ctx.trigger_scoped_discovery(canon_host, ws.root.path.clone(), false);
            }
        }
    }

    fn sync_list_state(
        &mut self,
        rows: &[SessionSummary],
        active_map: &HashMap<SessionId, ActiveSessionSnapshot>,
        is_panel_focused: bool,
        compact: bool,
        is_dark: bool,
        pulse_on: bool,
        zoom: f32,
    ) {
        let active_center = self.ctx.active_center_view();
        let next_rows: Vec<(String, u64)> = rows
            .iter()
            .map(|s| {
                let mut h = std::collections::hash_map::DefaultHasher::new();
                s.title.hash(&mut h);
                s.effective_title().hash(&mut h);
                s.engine.hash(&mut h);
                s.state.hash(&mut h);
                s.pinned.hash(&mut h);
                s.hidden.hash(&mut h);
                s.pid.hash(&mut h);
                s.context_used_tokens.hash(&mut h);
                s.context_window_tokens.hash(&mut h);
                let ext_running = self.ctx.session_manager.external_session_running(s);
                ext_running.hash(&mut h);
                self.ctx.session_manager.external_session_pid(s).hash(&mut h);
                let active = active_map.get(&s.id);
                let is_running = s.state == SessionState::Running
                    || ext_running
                    || active.is_some_and(|a| classify_active_tier(a) == ActiveTier::Running);
                if is_running {
                    pulse_on.hash(&mut h);
                }
                active
                    .map(|a| {
                        (
                            a.activity,
                            classify_active_tier(a),
                            a.unread_output,
                            a.exit_code,
                            a.open_in_center_tab,
                            a.pid,
                        )
                    })
                    .hash(&mut h);
                let latest_ts = active
                    .map(|a| a.last_activity_at_ms.max(s.updated_at_ms))
                    .unwrap_or(s.updated_at_ms);
                format_relative_time_short(latest_ts).hash(&mut h);
                let is_sel = self.selected_sessions.contains(&s.id);
                let is_ren = self.rename.is_renaming(&s.id);
                let is_ctr = matches!(
                    &active_center,
                    CenterViewKind::Session { session_id } if session_id == &s.id
                );
                (is_sel, is_ren, is_ctr, is_panel_focused, compact, is_dark).hash(&mut h);
                (s.id.as_str().to_owned(), h.finish())
            })
            .collect();
        sync_list_visual_rows(
            &self.list_state,
            &mut self.prev_list_rows,
            &mut self.last_zoom,
            next_rows,
            zoom,
        );
    }

    pub(super) fn start_inline_rename(
        &mut self,
        session_id: SessionId,
        current_title: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.rename.start(
            "ide-session-rename-input",
            session_id,
            current_title,
            &self.ctx,
            window,
            cx,
            |this| {
                this.rename.focus_acquired = true;
                this.rename.pending_focus = false;
            },
            |this| this.rename.focus_acquired,
            |this, val, window, cx| {
                if this.rename.finish(val, &this.ctx, &this.focus_handle, window) {
                    cx.notify();
                }
            },
        );
        cx.notify();
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = ev.keystroke.key.as_str();
        if key == "escape" && self.batch_delete_modal.is_some() {
            cx.stop_propagation();
            self.batch_delete_modal = None;
            self.modal_nav.mark_closed();
            window.focus(&self.focus_handle);
            cx.notify();
            return;
        }
        if key == "escape" && self.active_menu.is_some() {
            cx.stop_propagation();
            self.active_menu = None;
            self.menu_nav.mark_closed();
            window.focus(&self.focus_handle);
            cx.notify();
            return;
        }
        let modifiers = ev.keystroke.modifiers;
        if self.rename.is_active()
            || self.active_menu.is_some()
            || self.batch_delete_modal.is_some()
            || modifiers.platform || modifiers.control || modifiers.alt
            || self.ctx.workbench_overlay().is_some()
            || self.filter_input.read(cx).is_focused(window)
            || !matches!(key, "up" | "down" | "enter" | "f2")
        {
            return;
        }
        let items = &self.visible_session_order;
        if items.is_empty() {
            return;
        }
        let anchor_id = self
            .selection_anchor
            .as_ref()
            .filter(|id| self.selected_sessions.contains(*id) && items.contains(*id))
            .or_else(|| items.iter().find(|id| self.selected_sessions.contains(*id)));
        let cur = anchor_id.and_then(|id| items.iter().position(|item| item == id));
        match key {
            "down" | "up" => {
                cx.stop_propagation();
                let next = match (cur, key == "down") {
                    (None, true) => 0,
                    (None, false) => items.len() - 1,
                    (Some(p), true) => (p + 1) % items.len(),
                    (Some(p), false) => (p + items.len() - 1) % items.len(),
                };
                let sid = items[next].clone();
                self.selected_sessions.clear();
                self.selected_sessions.insert(sid.clone());
                self.selection_anchor = Some(sid);
                self.list_state.scroll_to_reveal_item(next);
                cx.notify();
            }
            "enter" if cur.is_some() => {
                cx.stop_propagation();
                self.open_session_with_notice(items[cur.unwrap()].clone());
                cx.notify();
            }
            "f2" if cur.is_some() => {
                cx.stop_propagation();
                let sid = &items[cur.unwrap()];
                if let Some(session) = self.ctx.cached_sessions().iter().find(|s| &s.id == sid) {
                    self.start_inline_rename(sid.clone(), session.effective_title().to_owned(), window, cx);
                }
            }
            _ => {}
        }
    }
}

impl Render for IdeSessionsLauncherView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.window_sub_bound {
            self.window_sub_bound = true;
            self._window_sub = Some(cx.observe_window_activation(window, |this, window, cx| {
                let has_active = this.last_active_sig != 0;
                this.sync_live_ticker(has_active, window, cx);
                cx.notify();
            }));
        }
        let workspace = self.ctx.current_workspace();
        self.sync_workspace(workspace.as_ref());
        self.sync_project_rows(workspace.as_ref(), cx);
        let ent_ren = cx.entity().clone();
        self.rename.flush_pending_focus(&self.ctx, window, cx, move |cx| {
            ent_ren.update(cx, |this, _| {
                this.rename.focus_acquired = true;
            });
        });

        let active_list = self.ctx.list_active_sessions();
        self.last_active_sig = Self::compute_active_sig(&active_list);
        let mut active_map: HashMap<SessionId, ActiveSessionSnapshot> = active_list
            .iter()
            .cloned()
            .map(|s| (s.session_id.clone(), s))
            .collect();
        let mut active_by_ext: HashMap<(HostId, EngineKind, String), ActiveSessionSnapshot> =
            HashMap::new();
        for snap in &active_list {
            if let Some(ext) = extract_external_key_from_id(&snap.session_id, None) {
                active_by_ext.insert(
                    (canonical_host_id(&self.ctx, &snap.host), snap.engine, ext),
                    snap.clone(),
                );
            }
        }

        let palette = ThemePalette::from_tokens(self.ctx.theme());
        let raw_rows: Vec<SessionSummary> = self.project_rows.as_ref()
            .and_then(|cached| cached.rows.as_ref())
            .map(|rows| rows.iter().filter(|s| self.show_hidden || !s.hidden).cloned().collect())
            .unwrap_or_default();

        // Deduplicate native + `ext:` twin entries within the workspace list.
        let mut rows: Vec<SessionSummary> = Vec::with_capacity(raw_rows.len() + 4);
        let mut seen_ext_keys: HashMap<(HostId, EngineKind, String), usize> = HashMap::new();
        for row in raw_rows {
            if let Some(ext) = extract_external_key_from_id(&row.id, row.external_session_id.as_deref()) {
                let key = (canonical_host_id(&self.ctx, &row.host), row.engine, ext);
                if let Some(&prev_idx) = seen_ext_keys.get(&key) {
                    let prev = &mut rows[prev_idx];
                    if row.state == SessionState::Running {
                        prev.state = SessionState::Running;
                    }
                    if prev.pid.is_none() {
                        prev.pid = row.pid;
                    }
                    prev.updated_at_ms = prev.updated_at_ms.max(row.updated_at_ms);
                    if !active_map.contains_key(&prev.id)
                        && let Some(snap) = active_map.get(&row.id).cloned()
                    {
                        active_map.insert(prev.id.clone(), snap);
                    }
                    continue;
                }
                seen_ext_keys.insert(key, rows.len());
            }
            rows.push(row);
        }

        // Zero-gap live overlay: enrich cached rows with real-time running state AND surface
        // newly launched or externally running sessions before async catalog filter finishes.
        if let Some(ref ws) = workspace {
            let hidden_ids: HashSet<SessionId> = if self.show_hidden {
                HashSet::new()
            } else {
                self.ctx
                    .cached_sessions()
                    .iter()
                    .filter(|s| s.hidden)
                    .map(|s| s.id.clone())
                    .collect()
            };
            let existing_ids: HashSet<SessionId> = rows.iter().map(|s| s.id.clone()).collect();
            for snap in &active_list {
                if snap.activity == ActiveSessionActivity::Exited
                    || existing_ids.contains(&snap.session_id)
                    || hidden_ids.contains(&snap.session_id)
                {
                    continue;
                }
                let canon_host = canonical_host_id(&self.ctx, &snap.host);
                if let Some(ext) = extract_external_key_from_id(&snap.session_id, None)
                    && let Some(&idx) = seen_ext_keys.get(&(canon_host.clone(), snap.engine, ext.clone()))
                {
                    let target_id = rows[idx].id.clone();
                    active_map.entry(target_id).or_insert_with(|| snap.clone());
                    continue;
                }
                let belongs = snap.workspace_id.as_ref() == Some(&ws.id)
                    || resolve_workspace_canonical(
                        &self.ctx,
                        &snap.host,
                        &snap.cwd,
                        snap.workspace_id.as_ref(),
                    )
                    .is_some_and(|m| m.id == ws.id);
                if belongs {
                    let is_running = matches!(
                        snap.activity,
                        ActiveSessionActivity::Streaming
                            | ActiveSessionActivity::Starting
                            | ActiveSessionActivity::NeedsAttention
                    );
                    let ext_id = extract_external_key_from_id(&snap.session_id, None);
                    if let Some(ref ext) = ext_id {
                        seen_ext_keys.insert((canon_host, snap.engine, ext.clone()), rows.len());
                    }
                    rows.push(SessionSummary {
                        id: snap.session_id.clone(),
                        title: snap.title.clone(),
                        original_title: None,
                        custom_title: None,
                        engine: snap.engine,
                        model: None,
                        effort: None,
                        host: snap.host.clone(),
                        cwd: snap.cwd.clone(),
                        state: if is_running {
                            SessionState::Running
                        } else {
                            SessionState::Idle
                        },
                        pinned: false,
                        hidden: false,
                        hidden_at_ms: None,
                        workspace_id: Some(ws.id.clone()),
                        source_path: None,
                        runtime_mode: Some(snap.runtime_mode),
                        pty_terminal_id: snap.terminal_id.clone(),
                        pid: snap.pid,
                        last_activity_at_ms: Some(snap.last_activity_at_ms),
                        context_used_tokens: 0,
                        context_window_tokens: 0,
                        external_session_id: ext_id,
                        updated_at_ms: snap.last_activity_at_ms.max(snap.started_at_ms),
                        context_chips: Vec::new(),
                    });
                }
            }

            for row in &mut rows {
                if !active_map.contains_key(&row.id)
                    && let Some(ext) = extract_external_key_from_id(&row.id, row.external_session_id.as_deref())
                    && let Some(snap) = active_by_ext.get(&(
                        canonical_host_id(&self.ctx, &row.host),
                        row.engine,
                        ext,
                    ))
                {
                    active_map.insert(row.id.clone(), snap.clone());
                }
                let ext_running = self.ctx.session_manager.external_session_running(row);
                let active_snap = active_map.get(&row.id);
                let snap_running = active_snap.is_some_and(|a| {
                    matches!(
                        a.activity,
                        ActiveSessionActivity::Streaming
                            | ActiveSessionActivity::Starting
                            | ActiveSessionActivity::NeedsAttention
                    )
                });
                if ext_running || snap_running {
                    row.state = SessionState::Running;
                } else if row.state == SessionState::Running {
                    row.state = if active_snap.is_some_and(|a| {
                        a.activity == ActiveSessionActivity::Exited
                            && a.exit_code.is_some_and(|c| c != 0)
                    }) {
                        SessionState::Error
                    } else {
                        SessionState::Idle
                    };
                }
                if row.pid.is_none() {
                    row.pid = active_snap
                        .and_then(|a| a.pid)
                        .or_else(|| self.ctx.session_manager.external_session_pid(row));
                }
            }
        }

        let has_any_active = active_list
            .iter()
            .any(|s| s.activity != ActiveSessionActivity::Exited)
            || rows.iter().any(|r| r.state == SessionState::Running);
        self.sync_live_ticker(has_any_active, window, cx);

        let engine_chips = self.render_engine_chips(&rows, &palette, cx);
        let scope_key = workspace.as_ref().map(|ws| format!("ws:{}", ws.id.as_str()));
        if let (Some(ws), Some(scope_key)) = (&workspace, &scope_key) {
            let q = self.search_query.trim();
            rows.retain(|s| self.matches_filters(s, q, &ws.name));
            sort_sessions_stable(&mut rows, &self.ctx.session_order_for_scope(scope_key));
        }
        self.visible_session_order = rows.iter().map(|s| s.id.clone()).collect();
        let visible: HashSet<&SessionId> = self.visible_session_order.iter().collect();
        self.selected_sessions.retain(|id| visible.contains(id));
        if self.selection_anchor.as_ref().is_some_and(|id| !self.selected_sessions.contains(id)) {
            self.selection_anchor = self.visible_session_order.iter()
                .find(|id| self.selected_sessions.contains(*id)).cloned();
        }
        let compact = self
            .ctx
            .bounds_registry
            .get_bounds("right-panel-container")
            .is_some_and(|bounds| bounds.width < 224.0 * self.ctx.zoom_level());
        let is_panel_focused = self.focus_handle.is_focused(window)
            || (!window.is_window_active()
                && self.ctx.focused_target() == FocusTarget::RightSidebar);
        let pulse_on = rows.iter().any(|r| r.state == SessionState::Running)
            && live_breathing_phase_on();
        self.sync_list_state(
            &rows,
            &active_map,
            is_panel_focused,
            compact,
            palette.is_dark,
            pulse_on,
            zoom_from_window(window),
        );

        let body: AnyElement = if let Some(scope_key) = scope_key.filter(|_| !rows.is_empty()) {
            let (rows_rc, active_rc, entity) = (Arc::new(rows), Arc::new(active_map), cx.entity());
            let list_el = list(self.list_state.clone(), move |ix, _, cx| {
                let Some(session) = rows_rc.get(ix) else { return div().into_any_element() };
                entity.update(cx, |this, cx| this.render_session_row(
                    session, &scope_key, active_rc.get(&session.id), &palette, is_panel_focused, compact, pulse_on, cx,
                ))
            })
            .size_full();
            div()
                .relative().flex_1().min_h_0().w_full().flex().flex_col().overflow_hidden()
                .child(list_el)
                .child(render_scrollbar_for_list(palette.tokens, &self.list_state))
                .into_any_element()
        } else {
            let filtered = !self.search_query.trim().is_empty() || self.engine_filter.is_some();
            let message = if workspace.is_none() {
                "Select a project in Explorer to see its sessions."
            } else if self.project_rows.as_ref().is_some_and(|cached| cached.rows.is_none()) {
                "Loading sessions…"
            } else if filtered {
                "No matching AI sessions."
            } else {
                "No AI sessions for this project."
            };
            let e_cta = cx.entity();
            div()
                .flex_1().w_full().px(sp(8.0)).flex().flex_col().items_center().justify_center().gap(sp(8.0))
                .child(div().text_size(sp(13.0)).text_color(palette.text_muted()).child(message))
                .when(workspace.is_some(), |el| el.child(render_primary_cta_button(
                    "ide-sessions-empty-start-btn", "New Session", &palette,
                    move |pos, window, cx| e_cta.update(cx, |v, cx| {
                        v.active_menu = Some(IdeLauncherMenu::EngineLauncher(pos));
                        window.focus(&v.focus_handle);
                        v.ctx.set_focused_target(FocusTarget::RightSidebar);
                        cx.notify();
                    }),
                )))
                .into_any_element()
        };

        let match_count = self.visible_session_order.len();
        let mut root = div()
            .id("ide-right-sessions-launcher").debug_selector(|| "ide-right-sessions-launcher".to_owned())
            .relative().size_full().min_h_0().bg(palette.sidebar_bg()).font(ui_font())
            .flex().flex_col().track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .child(bounds_probe(self.ctx.bounds_registry.clone(), "ide-right-sessions-launcher"))
            .child(self.render_header(workspace.is_some(), &palette, cx))
            .child(self.render_filter_bar(match_count, &palette))
            .child(engine_chips)
            .child(body);

        let active_menu_el = self.render_active_menu(&palette, window, cx);
        let batch_modal_el = self.render_batch_delete_modal(&palette, window, cx);
        if batch_modal_el.is_none() {
            self.modal_nav.mark_closed();
        }
        self.ctx.occlusion.set_slot(
            OverlaySlot::RightSidebarMenu,
            active_menu_el.is_some() || batch_modal_el.is_some(),
        );
        if let Some(menu) = active_menu_el {
            root = root.child(gpui::deferred(menu));
        }
        if let Some(modal) = batch_modal_el {
            root = root.child(modal);
        }
        root
    }
}

impl Drop for IdeSessionsLauncherView {
    fn drop(&mut self) {
        self.ctx
            .occlusion
            .set_slot(OverlaySlot::RightSidebarMenu, false);
    }
}
