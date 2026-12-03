//! ADE Left Sidebar state: strictly opt-in user-curated Project Folders + Agent Sessions +
//! Git Worktrees with variable-height `ListState` virtualization.

pub mod menus;
pub mod render;
pub mod rows;
pub mod session_ops;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;

use aexus_contract::{
    ActiveSessionActivity, SessionId, SessionSummary, WorkspaceId, WorkspaceListItem, WorktreeInfo,
};
use aexus_fs::{WorktreeManager, fuzzy_score};
use gpui::prelude::*;
use gpui::{AsyncApp, Context, Entity, ListAlignment, ListState, Subscription, px};

use crate::components::{NativeTextInput, TextInputOptions};
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::normalize_path_fast;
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
}

pub struct AdeProjectsState {
    pub filter_input: Entity<NativeTextInput>,
    pub selected_key: Option<AdeRowKey>,
    pub selected_sessions: HashSet<SessionId>,
    pub selection_anchor: Option<SessionId>,
    pub hovered_key: Option<AdeRowKey>,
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
    /// `N hidden · Restore…` counts) and refreshes local Git worktrees asynchronously.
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

    /// Populates every project folder EXCLUSIVELY from user-curated `ctx.ade_folder_session_ids(&wid)`,
    /// preserving the exact user-curated order without auto-dumping or re-sorting.
    pub(crate) fn rebuild_ade_items_with_cx(&mut self, cx: &Context<Self>) {
        let q = self.ade.filter_input.read(cx).text().trim().to_owned();
        self.rebuild_ade_items_with_query(Some(q));
    }

    /// Ensures `flat_items` reflects canonical `ctx.is_workspace_collapsed(&ws.id)` immediately
    /// on render even after out-of-band `IpcCommand::WorkspaceSetCollapsed` updates (`C-11`).
    pub(crate) fn sync_ade_collapsed_state_if_needed(&mut self, cx: &Context<Self>) {
        if !self.ade.filter_input.read(cx).text().trim().is_empty() {
            return;
        }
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

    fn rebuild_ade_items_with_query(&mut self, query_opt: Option<String>) {
        let query = query_opt.unwrap_or_default();
        let has_filter = !query.is_empty();
        let active_list = self.ctx.list_active_sessions();
        let ws_items = self.ctx.workspace_list_items(&active_list);
        let cached_sessions = self.ctx.cached_sessions();
        let active_center = self.ctx.active_center_session();

        let session_map: HashMap<&SessionId, &SessionSummary> = cached_sessions
            .iter()
            .map(|s| (&s.id, s))
            .collect();

        let mut external_by_project: HashMap<WorkspaceId, Vec<&SessionId>> = HashMap::new();
        for active in &active_list {
            if active.externally_managed
                && let Some(workspace_id) = &active.workspace_id
            {
                external_by_project.entry(workspace_id.clone()).or_default().push(&active.session_id);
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
            let mut seen: HashSet<SessionId> = HashSet::new();
            let children: Vec<SessionSummary> = curated_ids
                .iter()
                .chain(external_by_project.get(&wid).into_iter().flatten().copied())
                .filter(|sid| seen.insert((**sid).clone()))
                .filter_map(|sid| session_map.get(sid).copied())
                .filter(|s| !s.hidden)
                .cloned()
                .collect();

            ws_item.session_count = children.len();
            ws_item.hidden_session_count = 0;

            // Highest-priority live activity across all curated child sessions (shown even when collapsed).
            // Clean exits (`Exited` with `exit_code == 0`) are neutral and do NOT show an error dot (`C-12`).
            let live_activity = children
                .iter()
                .filter_map(|s| activity_map.get(&s.id).copied())
                .filter(|pair| has_visible_dot(*pair))
                .min_by_key(|(a, _)| a.sort_priority());

            let host_label = if !ws_item.folder.root.is_local() {
                self.ctx
                    .remote_service
                    .get_host(&ws_item.folder.root.host)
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
                        matches_str(s.effective_title())
                            || matches_str(s.engine.display_name())
                            || matches_str(s.engine.as_str())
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
                        let live = activity_map.get(&sess.id).copied();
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
        if prev_len == previous.len() {
            // GPUI splice resets scroll to the first replaced item. Preserve unchanged rows
            // and explicitly restore the visible anchor if insertions/reorders touched it.
            let mut anchor = self.ade.list_state.logical_scroll_top();
            let anchor_id = previous.get(anchor.item_ix).map(FlatAdeItem::row_identity);
            let restored_index = anchor_id.and_then(|id| flat.iter().position(|row| row.row_identity() == id));
            let prefix = previous.iter().zip(&flat)
                .take_while(|(a, b)| a.row_identity() == b.row_identity()).count();
            let suffix = previous[prefix..].iter().rev().zip(flat[prefix..].iter().rev())
                .take_while(|(a, b)| a.row_identity() == b.row_identity()).count();
            if prefix != prev_len || prefix != new_len {
                self.ade.list_state.splice(prefix..prev_len - suffix, new_len - prefix - suffix);
                if let Some(index) = restored_index {
                    anchor.item_ix = index;
                    self.ade.list_state.scroll_to(anchor);
                }
            }
        } else {
            self.ade.list_state.splice(0..prev_len, new_len);
        }
        // A selection hidden by search, project collapse, or deletion must not remain
        // a target of the next keyboard or context-menu batch action.
        let visible_sessions: HashSet<&SessionId> = flat.iter().filter_map(|row| match row {
            FlatAdeItem::Session { summary, .. } => Some(&summary.id),
            FlatAdeItem::InlineSessionRename { session_id, .. } => Some(session_id),
            _ => None,
        }).collect();
        self.ade.selected_sessions.retain(|id| visible_sessions.contains(id));
        if self.ade.selection_anchor.as_ref().is_some_and(|id| !self.ade.selected_sessions.contains(id)) {
            self.ade.selection_anchor = None;
        }
        let selected_visible = self.ade.selected_key.as_ref().is_some_and(|key| flat.iter().any(|row| match (key, row) {
            (AdeRowKey::Project(id), FlatAdeItem::Project { item, .. }) => id == &item.folder.id,
            (AdeRowKey::Project(id), FlatAdeItem::InlineProjectRename { ws_id }) => id == ws_id,
            (AdeRowKey::Session(id), FlatAdeItem::Session { summary, .. }) => id == &summary.id,
            (AdeRowKey::Session(id), FlatAdeItem::InlineSessionRename { session_id, .. }) => id == session_id,
            (AdeRowKey::Worktree(path), FlatAdeItem::WorktreeRow { info, .. }) => path == &info.path,
            _ => false,
        }));
        if !selected_visible {
            self.ade.selected_key = None;
        }
        self.ade.flat_items = flat;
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
