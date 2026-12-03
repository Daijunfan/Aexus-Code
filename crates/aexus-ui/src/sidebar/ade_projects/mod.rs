//! ADE Left Sidebar state: user-curated Project Folders + real-time Running Agent Sessions +
//! Git Worktrees with variable-height `ListState` virtualization and 1Hz live pulse sync.

pub mod menus;
pub mod render;
pub mod rows;
pub mod session_ops;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, EngineKind, HostId, SessionId, SessionState,
    SessionSummary, WorkspaceId, WorkspaceListItem, WorktreeInfo,
};
use aexus_fs::{WorktreeManager, fuzzy_score};
use aexus_session::SessionManager;
use gpui::prelude::*;
use gpui::{AsyncApp, Context, Entity, ListAlignment, ListState, Subscription, Task, px};

use crate::components::{NativeTextInput, TextInputOptions};
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::{
    extract_external_key_from_id, live_breathing_phase_on, normalize_path_fast,
};
use crate::state::WorkbenchContext;
use crate::ui_utils::contains_ascii_ci;

pub const ADE_HIDDEN_WORKTREES_PREF_KEY: &str = "aexus.ade.hiddenWorktrees";

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum AdeRowKey {
    Project(WorkspaceId),
    Session(SessionId),
    Worktree(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AdeRenameTarget {
    Session(SessionId),
    Project(WorkspaceId),
}

pub struct AdeInlineRename {
    pub target: AdeRenameTarget,
    pub input: Entity<NativeTextInput>,
    pub _sub: Subscription,
}

pub struct AdeCreateWorktree {
    pub ws_id: WorkspaceId,
    pub repo_root: PathBuf,
    pub input: Entity<NativeTextInput>,
    pub _sub: Subscription,
}

#[derive(Clone, Debug)]
pub enum FlatAdeItem {
    Project {
        item: WorkspaceListItem,
        has_children: bool,
        host_label: Option<String>,
        live_activity: Option<(ActiveSessionActivity, Option<i32>)>,
        hidden_wt_count: usize,
    },
    InlineProjectRename {
        ws_id: WorkspaceId,
    },
    Session {
        summary: Box<SessionSummary>,
        workspace_id: WorkspaceId,
        live_activity: Option<(ActiveSessionActivity, Option<i32>)>,
        is_center_active: bool,
    },
    InlineSessionRename {
        session_id: SessionId,
        engine: aexus_contract::EngineKind,
    },
    WorktreeRow {
        ws_id: WorkspaceId,
        repo_root: PathBuf,
        info: WorktreeInfo,
    },
    InlineCreateWorktree {
        ws_id: WorkspaceId,
    },
}

impl FlatAdeItem {
    fn row_identity(&self) -> (u8, &str, &str) {
        match self {
            Self::Project { item, .. } => (0, item.folder.id.as_str(), ""),
            Self::InlineProjectRename { ws_id } => (1, ws_id.as_str(), ""),
            Self::Session { summary, workspace_id, .. } => (2, workspace_id.as_str(), summary.id.as_str()),
            Self::InlineSessionRename { session_id, .. } => (3, session_id.as_str(), ""),
            Self::WorktreeRow { ws_id, info, .. } => (4, ws_id.as_str(), info.path.as_str()),
            Self::InlineCreateWorktree { ws_id } => (5, ws_id.as_str(), ""),
        }
    }

    fn has_running_pulse(&self) -> bool {
        match self {
            Self::Project { live_activity, .. } | Self::Session { live_activity, .. } => {
                live_activity.is_some_and(|(act, _)| {
                    matches!(
                        act,
                        ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming
                    )
                })
            }
            _ => false,
        }
    }

    fn visual_eq(&self, other: &Self) -> bool {
        match (self, other) {
            (
                Self::Project {
                    item: a_item,
                    has_children: a_hc,
                    host_label: a_hl,
                    live_activity: a_act,
                    hidden_wt_count: a_hwt,
                },
                Self::Project {
                    item: b_item,
                    has_children: b_hc,
                    host_label: b_hl,
                    live_activity: b_act,
                    hidden_wt_count: b_hwt,
                },
            ) => {
                a_item.folder.id == b_item.folder.id
                    && a_item.folder.name == b_item.folder.name
                    && a_item.folder.root == b_item.folder.root
                    && a_item.collapsed == b_item.collapsed
                    && a_item.session_count == b_item.session_count
                    && a_item.active_session_count == b_item.active_session_count
                    && a_item.hidden_session_count == b_item.hidden_session_count
                    && a_hc == b_hc
                    && a_hl == b_hl
                    && a_act == b_act
                    && a_hwt == b_hwt
            }
            (Self::InlineProjectRename { ws_id: a }, Self::InlineProjectRename { ws_id: b }) => {
                a == b
            }
            (
                Self::Session {
                    summary: a_s,
                    workspace_id: a_w,
                    live_activity: a_act,
                    is_center_active: a_center,
                },
                Self::Session {
                    summary: b_s,
                    workspace_id: b_w,
                    live_activity: b_act,
                    is_center_active: b_center,
                },
            ) => {
                a_w == b_w
                    && a_s.id == b_s.id
                    && a_s.engine == b_s.engine
                    && a_s.state == b_s.state
                    && a_s.effective_title() == b_s.effective_title()
                    && a_s.pinned == b_s.pinned
                    && a_s.pid == b_s.pid
                    && a_s.context_used_tokens == b_s.context_used_tokens
                    && a_s.context_window_tokens == b_s.context_window_tokens
                    && (a_s.updated_at_ms / 15_000) == (b_s.updated_at_ms / 15_000)
                    && a_act == b_act
                    && a_center == b_center
            }
            (
                Self::InlineSessionRename {
                    session_id: a_s,
                    engine: a_e,
                },
                Self::InlineSessionRename {
                    session_id: b_s,
                    engine: b_e,
                },
            ) => a_s == b_s && a_e == b_e,
            (
                Self::WorktreeRow {
                    ws_id: a_w,
                    info: a_i,
                    ..
                },
                Self::WorktreeRow {
                    ws_id: b_w,
                    info: b_i,
                    ..
                },
            ) => a_w == b_w && a_i == b_i,
            (Self::InlineCreateWorktree { ws_id: a }, Self::InlineCreateWorktree { ws_id: b }) => {
                a == b
            }
            _ => false,
        }
    }

    fn matches_row_key(&self, key: &AdeRowKey) -> bool {
        match (key, self) {
            (AdeRowKey::Project(id), Self::Project { item, .. }) => id == &item.folder.id,
            (AdeRowKey::Project(id), Self::InlineProjectRename { ws_id }) => id == ws_id,
            (AdeRowKey::Session(id), Self::Session { summary, .. }) => id == &summary.id,
            (AdeRowKey::Session(id), Self::InlineSessionRename { session_id, .. }) => {
                id == session_id
            }
            (AdeRowKey::Worktree(path), Self::WorktreeRow { info, .. }) => path == &info.path,
            _ => false,
        }
    }

    fn session_id(&self) -> Option<&SessionId> {
        match self {
            Self::Session { summary, .. } => Some(&summary.id),
            Self::InlineSessionRename { session_id, .. } => Some(session_id),
            _ => None,
        }
    }
}

pub struct AdeProjectsState {
    pub filter_input: Entity<NativeTextInput>,
    pub selected_key: Option<AdeRowKey>,
    pub selected_sessions: HashSet<SessionId>,
    pub selection_anchor: Option<SessionId>,
    pub hovered_key: Option<AdeRowKey>,
    pub synced_hovered_key: Option<AdeRowKey>,
    pub synced_selected_key: Option<AdeRowKey>,
    pub synced_selected_sessions: HashSet<SessionId>,
    pub synced_zoom: f32,
    pub synced_pulse_on: bool,
    pub live_ticker_task: Option<Task<()>>,
    pub inline_rename: Option<AdeInlineRename>,
    pub pending_focus_rename: bool,
    pub rename_focus_acquired: bool,
    pub create_worktree: Option<AdeCreateWorktree>,
    pub pending_focus_worktree: bool,
    pub worktree_focus_acquired: bool,
    pub worktrees: HashMap<WorkspaceId, Vec<WorktreeInfo>>,
    pub hidden_worktrees: HashSet<String>,
    pub flat_items: Vec<FlatAdeItem>,
    pub list_state: ListState,
    pub session_refresh_gen: u64,
    pub worktree_refresh_gen: u64,
    pub status_banner: Option<(String, bool)>,
}

impl AdeProjectsState {
    pub fn new(ctx: &Arc<WorkbenchContext>, cx: &mut Context<SidebarView>) -> Self {
        let t = ctx.theme();
        let initial_zoom = ctx.zoom_level();
        let ctx_c = Arc::clone(ctx);
        let filter_input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::new("ade-filter-input")
                    .debug_selector("ade-filter-input")
                    .placeholder("Filter projects & sessions…")
                    .leading_icon(crate::assets::icon::SEARCH)
                    .height_px(24.0)
                    .radius_px(4.0)
                    .show_clear_button(true),
                t,
                cx,
            )
            .with_theme_provider(Arc::new(move || ctx_c.theme()))
        });
        let hidden_worktrees: HashSet<String> = ctx
            .store
            .get_pref::<Vec<String>>(ADE_HIDDEN_WORKTREES_PREF_KEY)
            .ok()
            .flatten()
            .unwrap_or_default()
            .into_iter()
            .map(|p: String| normalize_path_fast(&p))
            .collect();

        Self {
            filter_input,
            selected_key: None,
            selected_sessions: HashSet::new(),
            selection_anchor: None,
            hovered_key: None,
            synced_hovered_key: None,
            synced_selected_key: None,
            synced_selected_sessions: HashSet::new(),
            synced_zoom: initial_zoom,
            synced_pulse_on: live_breathing_phase_on(),
            live_ticker_task: None,
            inline_rename: None,
            pending_focus_rename: false,
            rename_focus_acquired: false,
            create_worktree: None,
            pending_focus_worktree: false,
            worktree_focus_acquired: false,
            worktrees: HashMap::new(),
            hidden_worktrees,
            flat_items: Vec::new(),
            list_state: ListState::new(0, ListAlignment::Top, px(240.0)),
            session_refresh_gen: 0,
            worktree_refresh_gen: 0,
            status_banner: None,
        }
    }
}

impl SidebarView {
    /// Refreshes cached sessions from `SessionManager` (including hidden sessions for accurate
    /// `N hidden` counts) and refreshes local Git worktrees asynchronously.
    pub(crate) fn refresh_ade_data(&mut self, cx: &mut Context<Self>) {
        self.refresh_ade_sessions_async(cx);
        self.refresh_ade_worktrees_async(cx);
    }

    pub(crate) fn refresh_ade_sessions_async(&mut self, cx: &mut Context<Self>) {
        self.ade.session_refresh_gen = self.ade.session_refresh_gen.wrapping_add(1);
        let generation = self.ade.session_refresh_gen;
        let sessions = Arc::clone(&self.ctx.session_manager);
        let tokio_rt = self.ctx.tokio_rt.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let list = tokio_rt
                .spawn(async move {
                    sessions
                        .list_filtered(aexus_session::SessionListFilter {
                            include_hidden: true,
                            ..Default::default()
                        })
                        .await
                })
                .await;
            let _ = this.update(cx, |view, cx| {
                if view.ade.session_refresh_gen != generation {
                    return;
                }
                if let Ok(list) = list {
                    view.ctx.set_cached_sessions(list);
                    view.rebuild_ade_items_with_cx(cx);
                    view.sync_ade_live_ticker(cx);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(crate) fn refresh_ade_worktrees_async(&mut self, cx: &mut Context<Self>) {
        self.ade.worktree_refresh_gen = self.ade.worktree_refresh_gen.wrapping_add(1);
        let generation = self.ade.worktree_refresh_gen;
        let local_ws: Vec<(WorkspaceId, PathBuf)> = self
            .ctx
            .workspaces()
            .into_iter()
            .filter(|w| w.root.is_local())
            .map(|w| (w.id, PathBuf::from(w.root.path)))
            .collect();
        let tokio_rt = self.ctx.tokio_rt.clone();

        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let fetched = tokio_rt
                .spawn(async move {
                    let mut map = HashMap::new();
                    for (ws_id, root) in local_ws {
                        if let Ok(wts) = WorktreeManager::list_worktrees_async(root).await {
                            map.insert(ws_id, wts);
                        }
                    }
                    map
                })
                .await
                .unwrap_or_default();

            let _ = this.update(cx, |view, cx| {
                if view.ade.worktree_refresh_gen != generation {
                    return;
                }
                view.ade.worktrees = fetched;
                view.rebuild_ade_items_with_cx(cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn has_live_ade_activity(&self) -> bool {
        self.ade.flat_items.iter().any(FlatAdeItem::has_running_pulse)
            || self
                .ctx
                .list_active_sessions()
                .iter()
                .any(|s| s.activity != ActiveSessionActivity::Exited)
    }

    /// Lightweight ~900ms live ticker for Left Sidebar ADE Projects so external `terminal_id == None`
    /// running sessions (Antigravity, Codex, Claude, OpenCode, etc.) animate breathing indicators,
    /// refresh elapsed times, and catch up with `SessionManager` zero-delay. Stops (`0.0%` CPU) when idle.
    pub(crate) fn sync_ade_live_ticker(&mut self, cx: &mut Context<Self>) {
        if !self.has_live_ade_activity() {
            self.ade.live_ticker_task = None;
            return;
        }
        if self.ade.live_ticker_task.is_some() {
            return;
        }
        self.ade.live_ticker_task = Some(cx.spawn(async move |this, cx: &mut AsyncApp| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(900))
                    .await;
                let keep = this
                    .update(cx, |view, cx| {
                        if view.ade_needs_catalog_sync() {
                            view.refresh_ade_sessions_async(cx);
                        }
                        view.rebuild_ade_items_with_cx(cx);
                        view.sync_ade_interaction_splices();
                        let alive = view.has_live_ade_activity();
                        if !alive {
                            view.ade.live_ticker_task = None;
                        }
                        cx.notify();
                        alive
                    })
                    .unwrap_or(false);
                if !keep {
                    break;
                }
            }
        }));
    }

    /// Populates every project folder from user-curated `ctx.ade_folder_session_ids(&wid)` plus
    /// currently live `Running` sessions belonging to that project, preserving user order.
    pub(crate) fn rebuild_ade_items_with_cx(&mut self, cx: &Context<Self>) {
        let q = self.ade.filter_input.read(cx).text().trim().to_owned();
        self.rebuild_ade_items_with_query(Some(q));
    }

    /// Ensures `flat_items` reflects canonical `ctx.is_workspace_collapsed(&ws.id)` immediately
    /// on render even after out-of-band `IpcCommand::WorkspaceSetCollapsed` updates (`C-11`),
    /// and splices any hover/selection/pulse/zoom-dirty rows into `list_state` before `gpui::list` paints.
    pub(crate) fn sync_ade_collapsed_state_if_needed(&mut self, cx: &Context<Self>) {
        if self.ade.filter_input.read(cx).text().trim().is_empty() {
            let stale = self.ade.flat_items.iter().any(|it| match it {
                FlatAdeItem::Project { item, .. } => {
                    item.collapsed != self.ctx.is_workspace_collapsed(&item.folder.id)
                }
                _ => false,
            });
            if stale {
                self.rebuild_ade_items_with_cx(cx);
            }
        }
        self.sync_ade_interaction_splices();
    }

    /// Surgically splices rows in `ade.list_state` whose external hover, selection, breathing pulse,
    /// or zoom state changed since the previous frame while preserving `logical_scroll_top`.
    pub(crate) fn sync_ade_interaction_splices(&mut self) {
        let item_len = self.ade.flat_items.len();
        let zoom = self.ctx.zoom_level();
        let pulse_now = live_breathing_phase_on();
        if self.ade.list_state.item_count() != item_len {
            self.ade.synced_hovered_key = self.ade.hovered_key.clone();
            self.ade.synced_selected_key = self.ade.selected_key.clone();
            self.ade.synced_selected_sessions = self.ade.selected_sessions.clone();
            self.ade.synced_zoom = zoom;
            self.ade.synced_pulse_on = pulse_now;
            return;
        }

        if (self.ade.synced_zoom - zoom).abs() > 0.005 {
            if item_len > 0 {
                let anchor = self.ade.list_state.logical_scroll_top();
                self.ade.list_state.splice(0..item_len, item_len);
                self.ade.list_state.scroll_to(anchor);
            }
            self.ade.synced_hovered_key = self.ade.hovered_key.clone();
            self.ade.synced_selected_key = self.ade.selected_key.clone();
            self.ade.synced_selected_sessions = self.ade.selected_sessions.clone();
            self.ade.synced_zoom = zoom;
            self.ade.synced_pulse_on = pulse_now;
            return;
        }

        let hover_changed = self.ade.synced_hovered_key != self.ade.hovered_key;
        let sel_key_changed = self.ade.synced_selected_key != self.ade.selected_key;
        let sel_sessions_changed =
            self.ade.synced_selected_sessions != self.ade.selected_sessions;
        let pulse_changed = self.ade.synced_pulse_on != pulse_now;

        if !hover_changed && !sel_key_changed && !sel_sessions_changed && !pulse_changed {
            return;
        }

        let mut dirty_indices: Vec<usize> = Vec::new();
        for (idx, row) in self.ade.flat_items.iter().enumerate() {
            let mut dirty = false;
            if pulse_changed && row.has_running_pulse() {
                dirty = true;
            }
            if !dirty
                && hover_changed
                && (self
                    .ade
                    .synced_hovered_key
                    .as_ref()
                    .is_some_and(|k| row.matches_row_key(k))
                    || self
                        .ade
                        .hovered_key
                        .as_ref()
                        .is_some_and(|k| row.matches_row_key(k)))
            {
                dirty = true;
            }
            if !dirty
                && sel_key_changed
                && (self
                    .ade
                    .synced_selected_key
                    .as_ref()
                    .is_some_and(|k| row.matches_row_key(k))
                    || self
                        .ade
                        .selected_key
                        .as_ref()
                        .is_some_and(|k| row.matches_row_key(k)))
            {
                dirty = true;
            }
            if !dirty
                && sel_sessions_changed
                && let Some(sid) = row.session_id()
                && (self.ade.synced_selected_sessions.contains(sid)
                    != self.ade.selected_sessions.contains(sid))
            {
                dirty = true;
            }
            if dirty {
                dirty_indices.push(idx);
            }
        }

        if !dirty_indices.is_empty() {
            let anchor = self.ade.list_state.logical_scroll_top();
            let mut i = 0;
            while i < dirty_indices.len() {
                let start = dirty_indices[i];
                let mut end = start + 1;
                while i + 1 < dirty_indices.len() && dirty_indices[i + 1] == end {
                    i += 1;
                    end += 1;
                }
                self.ade.list_state.splice(start..end, end - start);
                i += 1;
            }
            self.ade.list_state.scroll_to(anchor);
        }

        self.ade.synced_hovered_key = self.ade.hovered_key.clone();
        self.ade.synced_selected_key = self.ade.selected_key.clone();
        self.ade.synced_selected_sessions = self.ade.selected_sessions.clone();
        self.ade.synced_pulse_on = pulse_now;
    }

    /// Returns `true` if any live non-`Exited` session in `list_active_sessions()` is missing from
    /// `cached_sessions()` OR if any cached session's running/PID state diverged from `SessionManager`.
    pub(crate) fn ade_needs_catalog_sync(&self) -> bool {
        let cached = self.ctx.cached_sessions();
        let known: HashSet<&SessionId> = cached.iter().map(|s| &s.id).collect();
        let active = self.ctx.list_active_sessions();
        if active
            .iter()
            .any(|a| a.activity != ActiveSessionActivity::Exited && !known.contains(&a.session_id))
        {
            return true;
        }
        let active_running_ids: HashSet<&SessionId> = active
            .iter()
            .filter(|a| {
                matches!(
                    a.activity,
                    ActiveSessionActivity::Starting
                        | ActiveSessionActivity::Streaming
                        | ActiveSessionActivity::NeedsAttention
                )
            })
            .map(|a| &a.session_id)
            .collect();
        cached.iter().any(|s| {
            let live_now = active_running_ids.contains(&s.id)
                || self.ctx.session_manager.external_session_running(s);
            (s.state == SessionState::Running) != live_now
        })
    }

    fn rebuild_ade_items_with_query(&mut self, query_opt: Option<String>) {
        let query = query_opt.unwrap_or_default();
        let has_filter = !query.is_empty();
        let active_list = self.ctx.list_active_sessions();
        let ws_items = self.ctx.workspace_list_items(&active_list);
        let valid_ws_ids: HashSet<WorkspaceId> =
            ws_items.iter().map(|w| w.folder.id.clone()).collect();
        let cached_sessions = self.ctx.cached_sessions();
        let active_center = self.ctx.active_center_session();

        let session_map: HashMap<&SessionId, &SessionSummary> = cached_sessions
            .iter()
            .map(|s| (&s.id, s))
            .collect();

        let active_by_id: HashMap<&SessionId, &ActiveSessionSnapshot> = active_list
            .iter()
            .map(|s| (&s.session_id, s))
            .collect();

        let mut active_by_ext: HashMap<(HostId, EngineKind, String), &ActiveSessionSnapshot> =
            HashMap::new();
        for snap in &active_list {
            if let Some(ext) = extract_external_key_from_id(&snap.session_id, None) {
                active_by_ext.insert(
                    (self.ctx.canonical_host_id(&snap.host), snap.engine, ext),
                    snap,
                );
            }
        }

        let mut active_by_project: HashMap<WorkspaceId, Vec<&ActiveSessionSnapshot>> =
            HashMap::new();
        for active in &active_list {
            if active.activity == ActiveSessionActivity::Exited {
                continue;
            }
            let resolved_ws = self
                .ctx
                .resolve_workspace_for_session(
                    &active.host,
                    &active.cwd,
                    active.workspace_id.as_ref(),
                )
                .map(|w| w.id)
                .or_else(|| {
                    active
                        .workspace_id
                        .clone()
                        .filter(|wid| valid_ws_ids.contains(wid))
                });
            if let Some(workspace_id) = resolved_ws {
                active_by_project
                    .entry(workspace_id)
                    .or_default()
                    .push(active);
            }
        }

        let mut running_cached_by_project: HashMap<WorkspaceId, Vec<&SessionId>> = HashMap::new();
        for sess in cached_sessions.iter() {
            let is_live_running = sess.state == SessionState::Running
                || self.ctx.session_manager.external_session_running(sess);
            if !sess.hidden
                && is_live_running
                && let Some(ws) = self.ctx.resolve_workspace_for_session(
                    &sess.host,
                    &sess.cwd,
                    sess.workspace_id.as_ref(),
                )
            {
                running_cached_by_project
                    .entry(ws.id)
                    .or_default()
                    .push(&sess.id);
            }
        }

        let activity_map: HashMap<SessionId, (ActiveSessionActivity, Option<i32>)> = active_list
            .iter()
            .map(|s| (s.session_id.clone(), (s.activity, s.exit_code)))
            .collect();

        let has_visible_dot = |(act, exit_code): (ActiveSessionActivity, Option<i32>)| -> bool {
            act != ActiveSessionActivity::Exited || exit_code.unwrap_or(0) != 0
        };

        let matches_str = |hay: &str| -> bool {
            !has_filter || contains_ascii_ci(hay, &query) || fuzzy_score(hay, &query).is_some()
        };

        let mut flat = Vec::with_capacity(ws_items.len() * 4 + 8);

        for mut ws_item in ws_items {
            let wid = ws_item.folder.id.clone();
            let curated_ids = self.ctx.ade_folder_session_ids(&wid);
            let proj_active = active_by_project.get(&wid);
            let mut seen_ids: HashSet<SessionId> = HashSet::new();
            let mut seen_ext: HashMap<(HostId, EngineKind, String), usize> = HashMap::new();
            let mut children: Vec<SessionSummary> = Vec::new();

            let candidate_ids = curated_ids
                .iter()
                .chain(proj_active.into_iter().flatten().map(|a| &a.session_id))
                .chain(
                    running_cached_by_project
                        .get(&wid)
                        .into_iter()
                        .flatten()
                        .copied(),
                );

            for sid in candidate_ids {
                if !seen_ids.insert(sid.clone()) {
                    continue;
                }
                let summary_opt = match session_map.get(sid).copied() {
                    Some(s) if s.hidden => None,
                    Some(s) => {
                        let matched_active = active_by_id.get(sid).copied().or_else(|| {
                            extract_external_key_from_id(&s.id, s.external_session_id.as_deref())
                                .and_then(|ext| {
                                    active_by_ext
                                        .get(&(
                                            self.ctx.canonical_host_id(&s.host),
                                            s.engine,
                                            ext,
                                        ))
                                        .copied()
                                })
                        });
                        Some(enrich_summary_with_active(
                            &self.ctx.session_manager,
                            s.clone(),
                            matched_active,
                        ))
                    }
                    None => active_by_id
                        .get(sid)
                        .copied()
                        .filter(|a| a.activity != ActiveSessionActivity::Exited)
                        .map(|a| fallback_summary_from_active(a, &wid)),
                };
                let Some(summary) = summary_opt else {
                    continue;
                };
                if let Some(ext) = extract_external_key_from_id(
                    &summary.id,
                    summary.external_session_id.as_deref(),
                ) {
                    let key = (
                        self.ctx.canonical_host_id(&summary.host),
                        summary.engine,
                        ext,
                    );
                    if let Some(&prev_idx) = seen_ext.get(&key) {
                        let prev = &mut children[prev_idx];
                        if summary.state == SessionState::Running {
                            prev.state = SessionState::Running;
                        }
                        if prev.pid.is_none() {
                            prev.pid = summary.pid;
                        }
                        prev.updated_at_ms = prev.updated_at_ms.max(summary.updated_at_ms);
                        continue;
                    }
                    seen_ext.insert(key, children.len());
                }
                children.push(summary);
            }

            let visible_id_set: HashSet<&SessionId> = children.iter().map(|s| &s.id).collect();
            let mut hidden_dedup: HashSet<(HostId, EngineKind, String)> = HashSet::new();
            let mut hidden_count = 0usize;
            for h_sess in self.ctx.hidden_cached_sessions(Some(&wid)) {
                if visible_id_set.contains(&h_sess.id) {
                    continue;
                }
                let dedup_token = extract_external_key_from_id(
                    &h_sess.id,
                    h_sess.external_session_id.as_deref(),
                )
                .unwrap_or_else(|| h_sess.id.as_str().to_owned());
                let key = (
                    self.ctx.canonical_host_id(&h_sess.host),
                    h_sess.engine,
                    dedup_token,
                );
                if seen_ext.contains_key(&key) {
                    continue;
                }
                if hidden_dedup.insert(key) {
                    hidden_count += 1;
                }
            }

            ws_item.session_count = children.len();
            ws_item.hidden_session_count = hidden_count;
            ws_item.active_session_count = children
                .iter()
                .filter(|s| {
                    s.state == SessionState::Running
                        || activity_map
                            .get(&s.id)
                            .is_some_and(|(act, _)| *act != ActiveSessionActivity::Exited)
                })
                .count();

            let resolve_child_live = |s: &SessionSummary| -> Option<(ActiveSessionActivity, Option<i32>)> {
                activity_map
                    .get(&s.id)
                    .copied()
                    .or_else(|| {
                        extract_external_key_from_id(&s.id, s.external_session_id.as_deref())
                            .and_then(|ext| {
                                active_by_ext
                                    .get(&(self.ctx.canonical_host_id(&s.host), s.engine, ext))
                                    .map(|a| (a.activity, a.exit_code))
                            })
                    })
                    .or_else(|| {
                        (s.state == SessionState::Running
                            || self.ctx.session_manager.external_session_running(s))
                        .then_some((ActiveSessionActivity::Streaming, None))
                    })
            };

            // Highest-priority live activity across all active sessions in this project and
            // curated child sessions (shown on the project row even when collapsed).
            let live_activity = proj_active
                .into_iter()
                .flatten()
                .filter(|a| session_map.get(&a.session_id).is_none_or(|s| !s.hidden))
                .map(|a| (a.activity, a.exit_code))
                .chain(children.iter().filter_map(&resolve_child_live))
                .filter(|pair| has_visible_dot(*pair))
                .min_by_key(|(a, _)| a.sort_priority());

            let host_label = if !ws_item.folder.root.is_local() {
                self.ctx
                    .resolve_host_spec(&ws_item.folder.root.host)
                    .map(|h| if !h.alias.trim().is_empty() { h.alias } else { h.name })
                    .or_else(|| Some(ws_item.folder.root.host.as_str().to_owned()))
            } else {
                None
            };

            let project_matches = matches_str(&ws_item.folder.name)
                || host_label.as_deref().is_some_and(matches_str);
            let filtered_children: Vec<SessionSummary> = if has_filter && !project_matches {
                children
                    .into_iter()
                    .filter(|s| {
                        let is_running = s.state == SessionState::Running
                            || resolve_child_live(s).is_some_and(|(act, _)| {
                                matches!(
                                    act,
                                    ActiveSessionActivity::Starting
                                        | ActiveSessionActivity::Streaming
                                        | ActiveSessionActivity::NeedsAttention
                                )
                            });
                        matches_str(s.effective_title())
                            || matches_str(s.engine.display_name())
                            || matches_str(s.engine.as_str())
                            || matches_str(&s.cwd)
                            || (is_running && matches_str("running"))
                    })
                    .collect()
            } else {
                children
            };

            let visible_wts: Vec<WorktreeInfo> = self
                .ade
                .worktrees
                .get(&wid)
                .into_iter()
                .flatten()
                .filter(|wt| !wt.is_main && !self.ade.hidden_worktrees.contains(&normalize_path_fast(&wt.path)))
                .filter(|wt| !has_filter || project_matches || matches_str(&aexus_fs::format_worktree_label(wt)))
                .cloned()
                .collect();
            let hidden_wt_count = self.hidden_worktree_count_for_workspace(&wid);

            if has_filter && !project_matches && filtered_children.is_empty() && visible_wts.is_empty() {
                continue;
            }

            let is_renaming_proj = self
                .ade
                .inline_rename
                .as_ref()
                .is_some_and(|r| r.target == AdeRenameTarget::Project(wid.clone()));
            let is_creating_wt = self.ade.create_worktree.as_ref().is_some_and(|cw| cw.ws_id == wid);
            let has_children = !filtered_children.is_empty() || !visible_wts.is_empty() || is_creating_wt;
            ws_item.collapsed = self.ctx.is_workspace_collapsed(&wid) && !has_filter;
            let collapsed = ws_item.collapsed;

            if is_renaming_proj {
                flat.push(FlatAdeItem::InlineProjectRename { ws_id: wid.clone() });
            } else {
                flat.push(FlatAdeItem::Project {
                    item: ws_item.clone(),
                    has_children,
                    host_label,
                    live_activity,
                    hidden_wt_count,
                });
            }

            if !collapsed {
                for sess in filtered_children {
                    let is_renaming_sess = self
                        .ade
                        .inline_rename
                        .as_ref()
                        .is_some_and(|r| r.target == AdeRenameTarget::Session(sess.id.clone()));
                    if is_renaming_sess {
                        flat.push(FlatAdeItem::InlineSessionRename {
                            session_id: sess.id.clone(),
                            engine: sess.engine,
                        });
                    } else {
                        let live = resolve_child_live(&sess);
                        let is_center_active = active_center.as_ref() == Some(&sess.id);
                        flat.push(FlatAdeItem::Session {
                            summary: Box::new(sess),
                            workspace_id: wid.clone(),
                            live_activity: live,
                            is_center_active,
                        });
                    }
                }

                if is_creating_wt {
                    flat.push(FlatAdeItem::InlineCreateWorktree { ws_id: wid.clone() });
                }

                let repo_root = PathBuf::from(&ws_item.folder.root.path);
                for wt in visible_wts {
                    flat.push(FlatAdeItem::WorktreeRow {
                        ws_id: wid.clone(),
                        repo_root: repo_root.clone(),
                        info: wt,
                    });
                }
            }
        }

        let prev_len = self.ade.list_state.item_count();
        let new_len = flat.len();
        let previous = &self.ade.flat_items;
        let did_full_splice = if prev_len == previous.len() {
            let mut anchor = self.ade.list_state.logical_scroll_top();
            let anchor_id = previous.get(anchor.item_ix).map(FlatAdeItem::row_identity);
            let restored_index = anchor_id.and_then(|id| flat.iter().position(|row| row.row_identity() == id));
            let prefix = previous.iter().zip(&flat)
                .take_while(|(a, b)| a.visual_eq(b)).count();
            let suffix = previous[prefix..].iter().rev().zip(flat[prefix..].iter().rev())
                .take_while(|(a, b)| a.visual_eq(b)).count();
            if prefix != prev_len || prefix != new_len {
                self.ade.list_state.splice(prefix..prev_len - suffix, new_len - prefix - suffix);
                if let Some(index) = restored_index {
                    anchor.item_ix = index;
                    self.ade.list_state.scroll_to(anchor);
                }
            }
            false
        } else {
            self.ade.list_state.splice(0..prev_len, new_len);
            true
        };

        let visible_sessions: HashSet<&SessionId> = flat.iter().filter_map(|row| match row {
            FlatAdeItem::Session { summary, .. } => Some(&summary.id),
            FlatAdeItem::InlineSessionRename { session_id, .. } => Some(session_id),
            _ => None,
        }).collect();
        self.ade.selected_sessions.retain(|id| visible_sessions.contains(id));
        if self.ade.selection_anchor.as_ref().is_some_and(|id| !self.ade.selected_sessions.contains(id)) {
            self.ade.selection_anchor = None;
        }
        let selected_visible = self.ade.selected_key.as_ref().is_some_and(|key| flat.iter().any(|row| row.matches_row_key(key)));
        if !selected_visible {
            self.ade.selected_key = None;
        }
        self.ade.flat_items = flat;
        if did_full_splice {
            self.ade.synced_hovered_key = self.ade.hovered_key.clone();
            self.ade.synced_selected_key = self.ade.selected_key.clone();
            self.ade.synced_selected_sessions = self.ade.selected_sessions.clone();
            self.ade.synced_zoom = self.ctx.zoom_level();
            self.ade.synced_pulse_on = live_breathing_phase_on();
        } else {
            self.sync_ade_interaction_splices();
        }
    }

    pub(crate) fn hidden_worktree_count_for_workspace(&self, ws_id: &WorkspaceId) -> usize {
        self.ade
            .worktrees
            .get(ws_id)
            .map(|list| {
                list.iter()
                    .filter(|wt| !wt.is_main && self.ade.hidden_worktrees.contains(&normalize_path_fast(&wt.path)))
                    .count()
            })
            .unwrap_or(0)
    }

    pub(crate) fn visible_ade_session_ids(&self) -> Vec<SessionId> {
        self.ade
            .flat_items
            .iter()
            .filter_map(|it| match it {
                FlatAdeItem::Session { summary, .. } => Some(summary.id.clone()),
                _ => None,
            })
            .collect()
    }

    pub(crate) fn selected_ade_session_ids_in_visible_order(&self) -> Vec<SessionId> {
        let mut out: Vec<SessionId> = self
            .visible_ade_session_ids()
            .into_iter()
            .filter(|id| self.ade.selected_sessions.contains(id))
            .collect();
        for id in &self.ade.selected_sessions {
            if !out.contains(id) {
                out.push(id.clone());
            }
        }
        out
    }

    pub(crate) fn selected_ade_sessions_common_workspace(&self) -> Option<WorkspaceId> {
        let mut common: Option<WorkspaceId> = None;
        for it in &self.ade.flat_items {
            if let FlatAdeItem::Session { summary, workspace_id, .. } = it
                && self.ade.selected_sessions.contains(&summary.id)
            {
                match &common {
                    None => common = Some(workspace_id.clone()),
                    Some(prev) if prev != workspace_id => return None,
                    _ => {}
                }
            }
        }
        common
    }

    pub(crate) fn select_ade_session_range(&mut self, target: &SessionId) {
        let visible = self.visible_ade_session_ids();
        let anchor = self.ade.selection_anchor.clone().or_else(|| match &self.ade.selected_key {
            Some(AdeRowKey::Session(s)) => Some(s.clone()),
            _ => None,
        });
        let target_pos = visible.iter().position(|id| id == target);
        let anchor_pos = anchor
            .as_ref()
            .and_then(|a| visible.iter().position(|id| id == a));

        self.ade.selected_sessions.clear();
        match (anchor_pos, target_pos) {
            (Some(a), Some(b)) => {
                let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
                for id in &visible[lo..=hi] {
                    self.ade.selected_sessions.insert(id.clone());
                }
            }
            _ => {
                self.ade.selected_sessions.insert(target.clone());
                self.ade.selection_anchor = Some(target.clone());
            }
        }
        self.ade.selected_key = Some(AdeRowKey::Session(target.clone()));
        self.sync_ade_interaction_splices();
    }

    pub(crate) fn remove_selected_ade_sessions_batch(
        &mut self,
        ids: Vec<SessionId>,
        workspace_id: Option<WorkspaceId>,
        cx: &mut Context<Self>,
    ) {
        if ids.is_empty() {
            return;
        }
        let mut by_ws: HashMap<WorkspaceId, Vec<SessionId>> = HashMap::new();
        let id_set: HashSet<&SessionId> = ids.iter().collect();
        for it in &self.ade.flat_items {
            if let FlatAdeItem::Session { summary, workspace_id: wid, .. } = it
                && id_set.contains(&summary.id)
            {
                by_ws.entry(wid.clone()).or_default().push(summary.id.clone());
            }
        }
        if by_ws.is_empty()
            && let Some(wid) = workspace_id
        {
            by_ws.insert(wid, ids.clone());
        }
        let mut failed = HashSet::new();
        let mut first_error = None;
        for (wid, group_ids) in by_ws {
            let curated = self.ctx.ade_folder_session_ids(&wid);
            let (curated_ids, external_ids): (Vec<_>, Vec<_>) =
                group_ids.into_iter().partition(|id| curated.contains(id));
            self.ctx.remove_sessions_from_ade_folder(&wid, &curated_ids);
            for id in external_ids {
                if let Err(err) = self.ctx.hide_session(&id, Some(wid.clone())) {
                    failed.insert(id);
                    if first_error.is_none() {
                        first_error = Some(err);
                    }
                }
            }
        }
        if let Some(err) = first_error {
            self.ctx.set_status_notice(
                format!("Remove {} session(s) failed: {err}", failed.len()),
                true,
            );
        }
        for id in &ids {
            if failed.contains(id) {
                continue;
            }
            self.ade.selected_sessions.remove(id);
            if matches!(&self.ade.selected_key, Some(AdeRowKey::Session(s)) if s == id) {
                self.ade.selected_key = None;
            }
            if self.ade.selection_anchor.as_ref() == Some(id) {
                self.ade.selection_anchor = None;
            }
        }
        self.rebuild_ade_items_with_cx(cx);
        cx.notify();
    }

    pub(crate) fn delete_selected_ade_sessions_batch(
        &mut self,
        ids: Vec<SessionId>,
        delete_disk: bool,
        cx: &mut Context<Self>,
    ) {
        if ids.is_empty() {
            return;
        }
        if let Err(err) = self.ctx.delete_sessions_permanently_batch(&ids, delete_disk) {
            self.ctx
                .set_status_notice(format!("Delete sessions failed: {err}"), true);
        }
        for id in &ids {
            self.ade.selected_sessions.remove(id);
            if matches!(&self.ade.selected_key, Some(AdeRowKey::Session(s)) if s == id) {
                self.ade.selected_key = None;
            }
            if self.ade.selection_anchor.as_ref() == Some(id) {
                self.ade.selection_anchor = None;
            }
        }
        self.rebuild_ade_items_with_cx(cx);
        cx.notify();
    }
}

fn current_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn enrich_summary_with_active(
    session_manager: &SessionManager,
    mut summary: SessionSummary,
    active: Option<&ActiveSessionSnapshot>,
) -> SessionSummary {
    let ext_running = session_manager.external_session_running(&summary);
    let active_running = active.is_some_and(|a| {
        matches!(
            a.activity,
            ActiveSessionActivity::Starting
                | ActiveSessionActivity::Streaming
                | ActiveSessionActivity::NeedsAttention
        )
    });
    if ext_running || active_running {
        summary.state = SessionState::Running;
    } else if summary.state == SessionState::Running {
        summary.state = if active.is_some_and(|a| {
            a.activity == ActiveSessionActivity::Exited && a.exit_code.unwrap_or(0) != 0
        }) {
            SessionState::Error
        } else {
            SessionState::Idle
        };
    }

    if summary.pid.is_none() {
        summary.pid = active
            .and_then(|a| a.pid)
            .or_else(|| session_manager.external_session_pid(&summary));
    }

    if let Some(active) = active {
        if summary.pty_terminal_id.is_none() {
            summary.pty_terminal_id = active.terminal_id.clone();
        }
        if active.last_activity_at_ms > 0 {
            summary.last_activity_at_ms = Some(
                summary
                    .last_activity_at_ms
                    .unwrap_or(0)
                    .max(active.last_activity_at_ms),
            );
            summary.updated_at_ms = summary.updated_at_ms.max(active.last_activity_at_ms);
        }
        if summary.title.trim().is_empty() && !active.title.trim().is_empty() {
            summary.title = active.title.clone();
        }
    }
    summary
}

fn fallback_summary_from_active(
    active: &ActiveSessionSnapshot,
    workspace_id: &WorkspaceId,
) -> SessionSummary {
    let raw_ts = active.last_activity_at_ms.max(active.started_at_ms);
    let updated_at_ms = if raw_ts > 0 {
        raw_ts
    } else {
        current_epoch_ms()
    };
    let state = match active.activity {
        ActiveSessionActivity::Starting
        | ActiveSessionActivity::Streaming
        | ActiveSessionActivity::NeedsAttention => SessionState::Running,
        ActiveSessionActivity::WaitingInput => SessionState::Idle,
        ActiveSessionActivity::Exited => {
            if active.exit_code.unwrap_or(0) != 0 {
                SessionState::Error
            } else {
                SessionState::Idle
            }
        }
    };
    let external_session_id = extract_external_key_from_id(&active.session_id, None);
    let title = if active.title.trim().is_empty() {
        format!("{} Session", active.engine.display_name())
    } else {
        active.title.clone()
    };

    SessionSummary {
        id: active.session_id.clone(),
        title: title.clone(),
        original_title: Some(title),
        custom_title: None,
        engine: active.engine,
        model: None,
        effort: None,
        host: active.host.clone(),
        cwd: active.cwd.clone(),
        state,
        pinned: false,
        hidden: false,
        hidden_at_ms: None,
        workspace_id: Some(workspace_id.clone()),
        source_path: None,
        runtime_mode: Some(active.runtime_mode),
        pty_terminal_id: active.terminal_id.clone(),
        pid: active.pid,
        last_activity_at_ms: (active.last_activity_at_ms > 0)
            .then_some(active.last_activity_at_ms),
        context_used_tokens: 0,
        context_window_tokens: 0,
        external_session_id,
        updated_at_ms,
        context_chips: Vec::new(),
    }
}
