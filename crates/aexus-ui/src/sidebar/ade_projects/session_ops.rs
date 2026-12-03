//! ADE Session & Project lifecycle operations wired 100% to `WorkbenchContext` + SQLite v2:
//! 1. Inline Rename (`F2` / hover `edit` / context menu) via `NativeTextInput` (`ctx.rename_session`)
//! 2. Soft-Remove / Hide + Scrollable Restore (`ctx.hide_session`, `ctx.restore_session`, `ctx.restore_all_hidden`)
//! 3. Permanent Delete via `ConfirmModalSpec::delete_session` (`ctx.delete_session_permanently`)
//! 4. 8-Engine Native Agent PTY Tab launch (`ctx.create_and_open_native_session`)
//! 5. Git Worktree create / open-terminal / hide / restore / delete (`aexus_fs::WorktreeManager` + `git_worktree_remove_or_prune`).

use std::path::PathBuf;
use std::sync::Arc;

use aexus_contract::{EngineKind, HostId, SessionId, SessionSummary, WorkspaceId};
use aexus_fs::{WorktreeManager, git_worktree_remove_or_prune};
use aexus_terminal::SpawnTerminalRequest;
use gpui::prelude::*;
use gpui::{AsyncApp, Context, KeyDownEvent, Window};

use super::{
    ADE_HIDDEN_WORKTREES_PREF_KEY, AdeCreateWorktree, AdeInlineRename, AdeRenameTarget, AdeRowKey,
    FlatAdeItem,
};
use crate::components::{NativeTextInput, TextInputEvent, TextInputOptions};
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::{
    SidebarConfirmModal, SidebarContextMenu, SidebarMenuTarget, normalize_path_fast,
};
use crate::state::{FocusTarget, UiRefreshEvent, WorkbenchOverlay};

impl SidebarView {
    pub(crate) fn bind_ade_filter_subscription(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let inp = self.ade.filter_input.clone();
        self._subs.push(cx.subscribe_in(&inp, window, |this, _, ev: &TextInputEvent, _, cx| {
            if matches!(ev, TextInputEvent::Changed(_) | TextInputEvent::Submitted(_)) {
                this.rebuild_ade_items_with_cx(cx);
                cx.notify();
            }
        }));
    }

    /// Launches a brand-new Native Coding Agent PTY Tab for `engine` in `(host, cwd, workspace_id)`
    /// and ensures the new session is added to the target ADE project folder.
    pub(crate) fn launch_engine_in_target(
        &mut self,
        engine: EngineKind,
        cwd: String,
        host: HostId,
        workspace_id: Option<WorkspaceId>,
        cx: &mut Context<Self>,
    ) {
        if let Some(ref wid) = workspace_id {
            self.ctx.set_workspace_collapsed(wid, false);
        }
        match self.ctx.create_and_open_native_session(engine, cwd, host, workspace_id.clone()) {
            Ok(sid) => {
                if let Some(ref wid) = workspace_id {
                    self.ctx.add_session_to_ade_folder(wid, &sid);
                }
                self.ade.selected_key = Some(AdeRowKey::Session(sid));
                self.ade.status_banner = None;
                self.rebuild_ade_items_with_cx(cx);
            }
            Err(err) => {
                self.ade.status_banner = Some((format!("Launch failed: {err}"), true));
                self.ctx.set_status_notice(format!("Failed to launch {}: {err}", engine.display_name()), true);
            }
        }
        cx.notify();
    }

    // -------------------------------------------------------------------------
    // Action 1: Inline Rename (`编辑名称`) — Session & Project
    // -------------------------------------------------------------------------

    pub(crate) fn start_ade_session_rename(
        &mut self,
        session_id: SessionId,
        current_title: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.start_ade_inline_rename(AdeRenameTarget::Session(session_id), current_title, window, cx);
    }

    pub(crate) fn start_ade_project_rename(
        &mut self,
        ws_id: WorkspaceId,
        current_name: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.start_ade_inline_rename(AdeRenameTarget::Project(ws_id), current_name, window, cx);
    }

    fn start_ade_inline_rename(
        &mut self,
        target: AdeRenameTarget,
        initial: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let t = self.ctx.theme();
        let ctx_c = Arc::clone(&self.ctx);
        let input = cx.new(|cx| {
            let mut inp = NativeTextInput::new(
                TextInputOptions::inline_rename("ade-inline-rename")
                    .debug_selector("ade-inline-rename"),
                t,
                cx,
            )
            .with_initial_text(initial)
            .with_theme_provider(Arc::new(move || ctx_c.theme()));
            inp.select_all(cx);
            inp
        });
        // Defer focusing until `render()` mounts `ade-inline-rename` into the live element tree,
        // and only auto-commit on `Blurred` once focus has actually been acquired (`C-4`).
        self.ade.pending_focus_rename = true;
        self.ade.rename_focus_acquired = false;
        self.ctx.set_focused_target(FocusTarget::LeftSidebar);

        let sub = cx.subscribe_in(&input, window, |this, _, ev: &TextInputEvent, window, cx| {
            match ev {
                TextInputEvent::Focused => {
                    this.ade.rename_focus_acquired = true;
                    this.ade.pending_focus_rename = false;
                }
                TextInputEvent::Submitted(_) => {
                    this.commit_ade_inline_rename(window, cx);
                }
                TextInputEvent::Blurred if this.ade.rename_focus_acquired => {
                    this.commit_ade_inline_rename(window, cx);
                }
                TextInputEvent::Cancelled => {
                    this.cancel_ade_inline_rename(window, cx);
                }
                _ => {}
            }
        });
        self.ade.inline_rename = Some(AdeInlineRename { target, input, _sub: sub });
        self.rebuild_ade_items_with_cx(cx);
        if let Some(idx) = self.ade.flat_items.iter().position(|it| {
            matches!(
                it,
                FlatAdeItem::InlineSessionRename { .. } | FlatAdeItem::InlineProjectRename { .. }
            )
        }) {
            self.ade.list_state.scroll_to_reveal_item(idx);
        }
        cx.notify();
    }

    pub(crate) fn cancel_ade_inline_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.ade.pending_focus_rename = false;
        self.ade.rename_focus_acquired = false;
        if self.ade.inline_rename.take().is_some() {
            self.rebuild_ade_items_with_cx(cx);
            window.focus(&self.focus_handle);
            cx.notify();
        }
    }

    pub(crate) fn commit_ade_inline_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.ade.pending_focus_rename = false;
        self.ade.rename_focus_acquired = false;
        let Some(rename) = self.ade.inline_rename.take() else {
            return;
        };
        let raw = rename.input.read(cx).text().trim().to_owned();
        match rename.target {
            AdeRenameTarget::Session(sid) => {
                // Empty trimmed input resets to original discovered title (`ux_spec.md` §5.3).
                let reset = raw.is_empty();
                if let Err(err) = self.ctx.rename_session(&sid, raw, reset) {
                    self.ctx.set_status_notice(format!("Rename session failed: {err}"), true);
                }
            }
            AdeRenameTarget::Project(wid) => {
                if !raw.is_empty()
                    && let Err(err) = self.ctx.rename_project(&wid, raw)
                {
                    self.ctx.set_status_notice(format!("Rename project failed: {err}"), true);
                }
            }
        }
        self.rebuild_ade_items_with_cx(cx);
        window.focus(&self.focus_handle);
        cx.notify();
    }

    // -------------------------------------------------------------------------
    // Action 2: Remove from Curated Project Folder (`移除且还能添加回来`)
    // -------------------------------------------------------------------------

    pub(crate) fn remove_ade_session_from_folder(
        &mut self,
        workspace_id: WorkspaceId,
        session_id: SessionId,
        cx: &mut Context<Self>,
    ) {
        if self.ctx.ade_folder_session_ids(&workspace_id).contains(&session_id) {
            self.ctx.remove_sessions_from_ade_folder(&workspace_id, std::slice::from_ref(&session_id));
        } else if let Err(err) = self.ctx.hide_session(&session_id, Some(workspace_id)) {
            self.ctx.set_status_notice(format!("Remove session failed: {err}"), true);
            self.rebuild_ade_items_with_cx(cx);
            cx.notify();
            return;
        }
        self.ade.selected_sessions.remove(&session_id);
        if matches!(&self.ade.selected_key, Some(AdeRowKey::Session(s)) if s == &session_id) {
            self.ade.selected_key = None;
        }
        if self.ade.selection_anchor.as_ref() == Some(&session_id) {
            self.ade.selection_anchor = None;
        }
        self.rebuild_ade_items_with_cx(cx);
        cx.notify();
    }

    // -------------------------------------------------------------------------
    // Action 3: Permanent Delete (`删除删掉会话` — Workbench-Root Confirmed Modal!)
    // -------------------------------------------------------------------------

    pub(crate) fn request_delete_session_modal(
        &mut self,
        session: SessionSummary,
        workspace_id: Option<WorkspaceId>,
        cx: &mut Context<Self>,
    ) {
        let project_name = workspace_id
            .as_ref()
            .and_then(|wid| self.workspace_by_id(wid))
            .map(|w| w.name)
            .or_else(|| {
                std::path::Path::new(&session.cwd)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_else(|| "Workspace".to_owned());
        self.ctx
            .open_workbench_overlay(WorkbenchOverlay::DeleteSessionModal {
                session_id: session.id.clone(),
                title: session.effective_title().to_owned(),
                engine: session.engine,
                project_name,
                source_path: session.source_path,
                workspace_id,
            });
        cx.notify();
    }

    pub(crate) fn request_delete_project_modal(&mut self, ws_id: &WorkspaceId, cx: &mut Context<Self>) {
        self.context_menu = None;
        if let Some(project) = self.workspace_by_id(ws_id) {
            self.ctx
                .open_workbench_overlay(WorkbenchOverlay::DeleteProjectModal { project });
        }
        cx.notify();
    }

    pub(crate) fn collapse_all_ade_projects(&mut self, cx: &mut Context<Self>) {
        for ws in self.ctx.workspaces() {
            self.ctx.set_workspace_collapsed(&ws.id, true);
        }
        self.rebuild_ade_items_with_cx(cx);
        cx.notify();
    }

    // -------------------------------------------------------------------------
    // Git Worktree Create / Open Terminal / Hide / Restore / Delete
    // -------------------------------------------------------------------------

    pub(crate) fn start_create_worktree(
        &mut self,
        ws_id: WorkspaceId,
        repo_root: PathBuf,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.ctx.set_workspace_collapsed(&ws_id, false);
        let t = self.ctx.theme();
        let ctx_c = Arc::clone(&self.ctx);
        let input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::inline_rename("ade-new-worktree-input")
                    .placeholder("New branch / worktree name…"),
                t,
                cx,
            )
            .with_theme_provider(Arc::new(move || ctx_c.theme()))
        });
        self.ade.pending_focus_worktree = true;
        self.ade.worktree_focus_acquired = false;
        self.ctx.set_focused_target(FocusTarget::LeftSidebar);
        let sub = cx.subscribe_in(&input, window, |this, _, ev: &TextInputEvent, window, cx| {
            match ev {
                TextInputEvent::Focused => {
                    this.ade.worktree_focus_acquired = true;
                    this.ade.pending_focus_worktree = false;
                }
                TextInputEvent::Submitted(_) => this.commit_create_worktree(window, cx),
                TextInputEvent::Cancelled => {
                    this.ade.pending_focus_worktree = false;
                    this.ade.worktree_focus_acquired = false;
                    this.ade.create_worktree = None;
                    this.rebuild_ade_items_with_cx(cx);
                    window.focus(&this.focus_handle);
                    cx.notify();
                }
                TextInputEvent::Blurred if this.ade.worktree_focus_acquired => {
                    this.ade.pending_focus_worktree = false;
                    this.ade.worktree_focus_acquired = false;
                    this.ade.create_worktree = None;
                    this.rebuild_ade_items_with_cx(cx);
                    window.focus(&this.focus_handle);
                    cx.notify();
                }
                _ => {}
            }
        });
        self.ade.create_worktree = Some(AdeCreateWorktree { ws_id, repo_root, input, _sub: sub });
        self.rebuild_ade_items_with_cx(cx);
        if let Some(idx) = self
            .ade
            .flat_items
            .iter()
            .position(|it| matches!(it, FlatAdeItem::InlineCreateWorktree { .. }))
        {
            self.ade.list_state.scroll_to_reveal_item(idx);
        }
        cx.notify();
    }

    pub(crate) fn commit_create_worktree(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.ade.pending_focus_worktree = false;
        self.ade.worktree_focus_acquired = false;
        let Some(cw) = self.ade.create_worktree.take() else {
            return;
        };
        let branch = cw.input.read(cx).text().trim().to_owned();
        if branch.is_empty() {
            self.rebuild_ade_items_with_cx(cx);
            window.focus(&self.focus_handle);
            cx.notify();
            return;
        }
        let repo_root = cw.repo_root;
        let slug: String = branch
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
            .collect();
        let parent = repo_root.parent().unwrap_or(&repo_root).to_path_buf();
        let base = repo_root.file_name().and_then(|n| n.to_str()).unwrap_or("repo");
        let target_path = parent.join(format!("{base}-{slug}"));
        let tokio_rt = self.ctx.tokio_rt.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let res = tokio_rt
                .spawn_blocking(move || WorktreeManager::new(&repo_root).create_worktree(&target_path, Some(&branch), true, None))
                .await;
            let _ = this.update(cx, |view, cx| {
                match res {
                    Ok(Ok(_)) => view.refresh_ade_worktrees_async(cx),
                    Ok(Err(err)) => view.ctx.set_status_notice(format!("Create worktree failed: {err}"), true),
                    Err(err) => view.ctx.set_status_notice(format!("Create worktree failed: {err}"), true),
                }
                cx.notify();
            });
        })
        .detach();
        window.focus(&self.focus_handle);
        cx.notify();
    }

    pub(crate) fn open_or_focus_worktree_terminal(&mut self, branch: &str, wt_path: &str, cx: &mut Context<Self>) {
        let wt_title = format!("wt:{branch}");
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            let existing = reg.list_shells().into_iter().find(|s| {
                s.host.is_local() && s.running && (s.cwd == wt_path || s.title == wt_title)
            });
            if let Some(summary) = existing {
                if summary.attached_cell.is_none() {
                    let _ = reg.assign_cell(0, &summary.id);
                }
            } else {
                let total = reg.grid().cell_count();
                let open_cell = (0..total)
                    .find(|&idx| !reg.grid().cells.iter().any(|a| a.cell_index == idx))
                    .unwrap_or(0);
                let _ = reg.spawn(SpawnTerminalRequest {
                    host: HostId::local(),
                    cwd: Some(wt_path.to_owned()),
                    title: Some(wt_title),
                    cell_index: Some(open_cell),
                    ..Default::default()
                });
            }
        }
        self.ctx.set_panel_open(aexus_contract::PanelId::Bottom, true);
        self.ctx.request_terminal_focus();
        self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
        cx.notify();
    }

    fn persist_ade_hidden_worktrees(&self) {
        let mut hidden: Vec<String> = self.ade.hidden_worktrees.iter().cloned().collect();
        hidden.sort();
        let store = Arc::clone(&self.ctx.store);
        self.ctx.tokio_rt.spawn_blocking(move || {
            let _ = store.set_pref(ADE_HIDDEN_WORKTREES_PREF_KEY, &hidden);
        });
    }

    pub(crate) fn hide_worktree_from_list(&mut self, wt_path: String, cx: &mut Context<Self>) {
        let norm = normalize_path_fast(&wt_path);
        if self.ade.hidden_worktrees.insert(norm) {
            self.persist_ade_hidden_worktrees();
        }
        self.rebuild_ade_items_with_cx(cx);
        cx.notify();
    }

    pub(crate) fn restore_hidden_worktrees_for_workspace(&mut self, ws_id: &WorkspaceId, cx: &mut Context<Self>) {
        let to_restore: Vec<String> = self
            .ade
            .worktrees
            .get(ws_id)
            .into_iter()
            .flatten()
            .filter(|wt| !wt.is_main)
            .map(|wt| normalize_path_fast(&wt.path))
            .collect();
        let mut changed = false;
        for norm in to_restore {
            changed |= self.ade.hidden_worktrees.remove(&norm);
        }
        if changed {
            self.persist_ade_hidden_worktrees();
            self.rebuild_ade_items_with_cx(cx);
            cx.notify();
        }
    }

    pub(crate) fn delete_worktree_on_disk(&mut self, repo_root: PathBuf, wt_path: String, cx: &mut Context<Self>) {
        let wt_norm = normalize_path_fast(&wt_path);
        let wt_prefix = format!("{}/", wt_norm.trim_end_matches('/'));
        for list in self.ade.worktrees.values_mut() {
            list.retain(|wt| normalize_path_fast(&wt.path) != wt_norm);
        }
        if self.ade.hidden_worktrees.remove(&wt_norm) {
            self.persist_ade_hidden_worktrees();
        }
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            let to_kill: Vec<_> = reg
                .list()
                .into_iter()
                .filter(|s| s.host.is_local() && s.running && {
                    let cn = normalize_path_fast(&s.cwd);
                    cn == wt_norm || cn.starts_with(&wt_prefix)
                })
                .map(|s| s.id)
                .collect();
            for tid in to_kill {
                let _ = reg.terminate(&tid);
            }
        }
        for ws in self.ctx.workspaces() {
            if ws.root.is_local() && normalize_path_fast(&ws.root.path) == wt_norm {
                self.ctx.remove_project(&ws.id);
            }
        }
        self.rebuild_ade_items_with_cx(cx);
        cx.notify();

        let tokio_rt = self.ctx.tokio_rt.clone();
        let wt_pb = PathBuf::from(&wt_path);
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let res = tokio_rt
                .spawn_blocking(move || git_worktree_remove_or_prune(&repo_root, &wt_pb))
                .await;
            let _ = this.update(cx, |view, cx| {
                if let Ok(Err(err)) = res {
                    view.ctx.set_status_notice(format!("Remove worktree failed: {err}"), true);
                }
                view.refresh_ade_worktrees_async(cx);
                cx.notify();
            });
        })
        .detach();
    }

    // -------------------------------------------------------------------------
    // ADE Keyboard Navigation & Actions (`↑/↓/←/→/Enter/F2/⌘⌫`)
    // -------------------------------------------------------------------------

    pub(crate) fn rename_selected_ade_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.ade.inline_rename.is_some() {
            return;
        }
        if let Some(AdeRowKey::Session(sid)) = self.ade.selected_key.clone()
            && let Some(title) = self
                .ctx
                .cached_sessions()
                .iter()
                .find(|s| s.id == sid)
                .map(|s| s.effective_title().to_owned())
                .or_else(|| {
                    self.ade.flat_items.iter().find_map(|it| match it {
                        FlatAdeItem::Session { summary, .. } if summary.id == sid => {
                            Some(summary.effective_title().to_owned())
                        }
                        _ => None,
                    })
                })
        {
            self.start_ade_session_rename(sid, title, window, cx);
            return;
        }
        if let Some(AdeRowKey::Project(wid)) = self.ade.selected_key.clone()
            && let Some(ws) = self.workspace_by_id(&wid)
        {
            self.start_ade_project_rename(wid, ws.name, window, cx);
            return;
        }
        if let Some(sid) = self.ctx.active_center_session()
            && let Some(sess) = self
                .ctx
                .cached_sessions()
                .iter()
                .find(|s| s.id == sid)
                .cloned()
                .or_else(|| {
                    self.ade.flat_items.iter().find_map(|it| match it {
                        FlatAdeItem::Session { summary, .. } if summary.id == sid => {
                            Some((**summary).clone())
                        }
                        _ => None,
                    })
                })
        {
            self.ade.selected_key = Some(AdeRowKey::Session(sid.clone()));
            self.start_ade_session_rename(sid, sess.effective_title().to_owned(), window, cx);
        }
    }

    pub(crate) fn hide_selected_ade_session(&mut self, cx: &mut Context<Self>) {
        if self.ade.selected_sessions.len() > 1 {
            let ids = self.selected_ade_session_ids_in_visible_order();
            let ws_id = self.selected_ade_sessions_common_workspace();
            self.remove_selected_ade_sessions_batch(ids, ws_id, cx);
            return;
        }
        if let Some(AdeRowKey::Session(sid)) = self.ade.selected_key.clone()
            && let Some(ws_id) = self.ade.flat_items.iter().find_map(|it| match it {
                FlatAdeItem::Session { summary, workspace_id, .. } if summary.id == sid => {
                    Some(workspace_id.clone())
                }
                _ => None,
            })
        {
            self.remove_ade_session_from_folder(ws_id, sid, cx);
        }
    }

    pub(crate) fn delete_ade_selection(&mut self, cx: &mut Context<Self>) {
        if let Some(AdeRowKey::Project(workspace_id)) = self.ade.selected_key.clone() {
            self.request_delete_project_modal(&workspace_id, cx);
            return;
        }
        if self.ade.selected_sessions.len() > 1 {
            self.confirm_modal = Some(SidebarConfirmModal::DeleteSessionsBatch {
                session_ids: self.selected_ade_session_ids_in_visible_order(),
            });
            cx.notify();
            return;
        }
        if let Some(AdeRowKey::Session(sid)) = self.ade.selected_key.clone()
            && let Some(sess) = self
                .ctx
                .cached_sessions()
                .iter()
                .find(|s| s.id == sid)
                .cloned()
                .or_else(|| {
                    self.ade.flat_items.iter().find_map(|it| match it {
                        FlatAdeItem::Session { summary, .. } if summary.id == sid => {
                            Some((**summary).clone())
                        }
                        _ => None,
                    })
                })
        {
            let ws_id = self.ade.flat_items.iter().find_map(|it| match it {
                FlatAdeItem::Session { summary, workspace_id, .. } if summary.id == sid => {
                    Some(workspace_id.clone())
                }
                _ => None,
            });
            self.request_delete_session_modal(sess, ws_id, cx);
        }
    }

    pub(crate) fn handle_ade_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.ade.inline_rename.is_some()
            || self.ade.create_worktree.is_some()
            || self.context_menu.is_some()
            || self.confirm_modal.is_some()
            || self.ctx.workbench_overlay().is_some()
            || self.ade.flat_items.is_empty()
        {
            return;
        }
        let key = ev.keystroke.key.as_str();
        let mods = ev.keystroke.modifiers;
        let primary = if cfg!(target_os = "macos") { mods.platform } else { mods.control };
        let cur_idx = self.ade.selected_key.as_ref().and_then(|sel| {
            self.ade.flat_items.iter().position(|it| match (sel, it) {
                (AdeRowKey::Project(a), FlatAdeItem::Project { item, .. }) => &item.folder.id == a,
                (AdeRowKey::Session(a), FlatAdeItem::Session { summary, .. }) => &summary.id == a,
                (AdeRowKey::Worktree(a), FlatAdeItem::WorktreeRow { info, .. }) => &info.path == a,
                _ => false,
            })
        });

        match key {
            "down" | "up" if !primary && !mods.alt => {
                cx.stop_propagation();
                let len = self.ade.flat_items.len();
                let next = match (cur_idx, key) {
                    (None, "down") => 0,
                    (None, _) => len.saturating_sub(1),
                    (Some(i), "down") => (i + 1).min(len.saturating_sub(1)),
                    (Some(i), _) => i.saturating_sub(1),
                };
                self.select_ade_index(next);
                self.ade.list_state.scroll_to_reveal_item(next);
                cx.notify();
            }
            "right" if !primary && !mods.alt => {
                cx.stop_propagation();
                if let Some(idx) = cur_idx
                    && let Some(FlatAdeItem::Project { item, has_children, .. }) =
                        self.ade.flat_items.get(idx).cloned()
                    && has_children
                {
                    if item.collapsed && self.ade.filter_input.read(cx).text().trim().is_empty() {
                        self.ctx.set_workspace_collapsed(&item.folder.id, false);
                        self.rebuild_ade_items_with_cx(cx);
                    } else if idx + 1 < self.ade.flat_items.len() {
                        self.select_ade_index(idx + 1);
                        self.ade.list_state.scroll_to_reveal_item(idx + 1);
                    }
                    cx.notify();
                }
            }
            "left" if !primary && !mods.alt => {
                cx.stop_propagation();
                if let Some(idx) = cur_idx
                    && let Some(row) = self.ade.flat_items.get(idx).cloned()
                {
                    match row {
                        FlatAdeItem::Project { item, has_children, .. }
                            if has_children
                                && !item.collapsed
                                && self.ade.filter_input.read(cx).text().trim().is_empty() =>
                        {
                            self.ctx.set_workspace_collapsed(&item.folder.id, true);
                            self.rebuild_ade_items_with_cx(cx);
                            cx.notify();
                        }
                        FlatAdeItem::Session { workspace_id, .. }
                        | FlatAdeItem::WorktreeRow { ws_id: workspace_id, .. } => {
                            if let Some(p_idx) = self.ade.flat_items.iter().position(|it| {
                                matches!(it, FlatAdeItem::Project { item, .. } if item.folder.id == workspace_id)
                            }) {
                                self.select_ade_index(p_idx);
                                self.ade.list_state.scroll_to_reveal_item(p_idx);
                                cx.notify();
                            }
                        }
                        _ => {}
                    }
                }
            }
            "enter" if !primary && !mods.alt => {
                cx.stop_propagation();
                if let Some(idx) = cur_idx
                    && let Some(item) = self.ade.flat_items.get(idx).cloned()
                {
                    match item {
                        FlatAdeItem::Project { item, has_children, .. } => {
                            self.ctx.select_workspace(&item.folder.id);
                            if has_children && self.ade.filter_input.read(cx).text().trim().is_empty() {
                                self.ctx.set_workspace_collapsed(&item.folder.id, !item.collapsed);
                            }
                            self.rebuild_ade_items_with_cx(cx);
                            cx.notify();
                        }
                        FlatAdeItem::Session { summary, .. } => {
                            if let Err(err) = self.ctx.open_or_focus_agent_session_tab(summary.id) {
                                self.ctx.set_status_notice(format!("Failed to open session: {err}"), true);
                            }
                            cx.notify();
                        }
                        FlatAdeItem::WorktreeRow { info, .. } => {
                            let label = aexus_fs::format_worktree_label(&info);
                            self.open_or_focus_worktree_terminal(&label, &info.path, cx);
                        }
                        _ => {}
                    }
                }
            }
            "f10" if mods.shift && !primary && !mods.alt => {
                if let Some(idx) = cur_idx
                    && let Some(bounds) = self.ade.list_state.bounds_for_item(idx)
                {
                    let target = match self.ade.flat_items.get(idx) {
                        Some(FlatAdeItem::Project { item, hidden_wt_count, .. }) => {
                            Some(SidebarMenuTarget::AdeProject {
                                ws_id: item.folder.id.clone(),
                                ws_name: item.folder.name.clone(),
                                host: item.folder.root.host.clone(),
                                root_path: item.folder.root.path.clone(),
                                hidden_wt_count: *hidden_wt_count,
                            })
                        }
                        Some(FlatAdeItem::Session { summary, workspace_id, live_activity, .. }) => {
                            let is_active = live_activity
                                .is_some_and(|(act, _)| act != aexus_contract::ActiveSessionActivity::Exited);
                            Some(if self.ade.selected_sessions.len() > 1 {
                                SidebarMenuTarget::AdeSessionsBatch {
                                    session_ids: self.selected_ade_session_ids_in_visible_order(),
                                    workspace_id: self.selected_ade_sessions_common_workspace(),
                                }
                            } else {
                                SidebarMenuTarget::AdeSession {
                                    session: summary.clone(),
                                    workspace_id: workspace_id.clone(),
                                    is_active,
                                }
                            })
                        }
                        Some(FlatAdeItem::WorktreeRow { ws_id, repo_root, info }) => {
                            Some(SidebarMenuTarget::AdeWorktree {
                                ws_id: ws_id.clone(),
                                repo_root: repo_root.clone(),
                                wt_path: info.path.clone(),
                                branch_label: aexus_fs::format_worktree_label(info),
                            })
                        }
                        _ => None,
                    };
                    if let Some(target) = target {
                        cx.stop_propagation();
                        self.context_menu = Some(SidebarContextMenu {
                            anchor_x: f32::from(bounds.left()) + 24.0,
                            anchor_y: f32::from(bounds.bottom()),
                            target,
                        });
                        cx.notify();
                    }
                }
            }
            "escape" if self.ade.selected_sessions.len() > 1 => {
                cx.stop_propagation();
                let keep = match &self.ade.selected_key {
                    Some(AdeRowKey::Session(s)) => Some(s.clone()),
                    _ => None,
                };
                self.ade.selected_sessions.clear();
                if let Some(s) = keep {
                    self.ade.selected_sessions.insert(s.clone());
                    self.ade.selection_anchor = Some(s);
                }
                cx.notify();
            }
            "f2" if !primary && !mods.alt => { cx.stop_propagation(); self.rename_selected_ade_session(window, cx); }
            "backspace"
                if !primary
                    && !mods.alt
                    && (!self.ade.selected_sessions.is_empty()
                        || matches!(self.ade.selected_key, Some(AdeRowKey::Session(_)))) =>
            {
                cx.stop_propagation();
                self.hide_selected_ade_session(cx);
            }
            "backspace" if primary => { cx.stop_propagation(); self.delete_ade_selection(cx); }
            "delete" if !primary && !mods.alt => { cx.stop_propagation(); self.delete_ade_selection(cx); }
            _ => {}
        }
    }

    fn select_ade_index(&mut self, idx: usize) {
        let next_key = self.ade.flat_items.get(idx).and_then(|it| match it {
            FlatAdeItem::Project { item, .. } => Some(AdeRowKey::Project(item.folder.id.clone())),
            FlatAdeItem::Session { summary, .. } => Some(AdeRowKey::Session(summary.id.clone())),
            FlatAdeItem::WorktreeRow { info, .. } => Some(AdeRowKey::Worktree(info.path.clone())),
            _ => None,
        });
        self.ade.selected_sessions.clear();
        self.ade.selection_anchor = None;
        if let Some(AdeRowKey::Session(ref sid)) = next_key {
            self.ade.selected_sessions.insert(sid.clone());
            self.ade.selection_anchor = Some(sid.clone());
        }
        self.ade.selected_key = next_key;
    }
}
