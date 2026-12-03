//! SQLite v2-backed session lifecycle operations (Rename, Soft-Hide + Undo Toast,
//! Restore / Restore All, Confirmed Permanent Delete, Pin, Workspace Assign,
//! Interrupt, Restart, Terminate), cached catalog helpers, and context chip attachment.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use aexus_contract::{
    ContextChip, ContextChipKind, EngineKind, HostId, SessionId, SessionState, SessionSummary,
    TerminalId, WorkspaceId,
};
use aexus_session::SessionListFilter;
use uuid::Uuid;

use super::context::{SESSION_ORDER_PREF_KEY, WorkbenchContext};
use super::navigation::CenterTabEntry;
use super::signals::{StatusNotice, StatusNoticeAction, UiRefreshEvent};

impl WorkbenchContext {
    // -------------------------------------------------------------------------
    // Shared Cached Session Catalog (O(1) Direct Read — ZERO Global OnceLock!)
    // -------------------------------------------------------------------------

    /// Returns the shared `Arc<[SessionSummary]>` catalog cached on this workbench.
    pub fn cached_sessions(&self) -> Arc<[SessionSummary]> {
        self.ui_state
            .read()
            .map(|ui| Arc::clone(&ui.cached_sessions))
            .unwrap_or_else(|_| Arc::from([]))
    }

    /// Replaces the cached `Arc<[SessionSummary]>` catalog snapshot on this workbench,
    /// enriching every entry with live external activity and in-process Agent PTY telemetry.
    pub fn set_cached_sessions(&self, mut list: Vec<SessionSummary>) -> Arc<[SessionSummary]> {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let live_ptys: HashMap<SessionId, (TerminalId, Option<u32>, i64, bool)> = self
            .terminal_registry
            .read()
            .map(|reg| {
                let mut map = HashMap::new();
                for term in reg.list_agent_sessions() {
                    if !term.running {
                        continue;
                    }
                    if let Some(sid) = term.kind.agent_session_id().cloned() {
                        let act = super::agent_pty_ops::classify_pty_activity(&term, now_ms, false);
                        let actively_streaming = matches!(
                            act,
                            aexus_contract::ActiveSessionActivity::Streaming
                                | aexus_contract::ActiveSessionActivity::Starting
                        );
                        let act_ms = term
                            .last_output_at_ms
                            .max(term.last_input_at_ms)
                            .max(term.started_at_ms);
                        map.insert(sid, (term.id, term.pid, act_ms, actively_streaming));
                    }
                }
                map
            })
            .unwrap_or_default();

        for summary in &mut list {
            let ext_running = self.session_manager.external_session_running(summary);
            if ext_running {
                summary.state = SessionState::Running;
                summary.pid = self
                    .session_manager
                    .external_session_pid(summary)
                    .or(summary.pid);
                if summary.last_activity_at_ms.is_none() && summary.updated_at_ms > 0 {
                    summary.last_activity_at_ms = Some(summary.updated_at_ms);
                }
            } else if !live_ptys.contains_key(&summary.id) {
                summary.pty_terminal_id = None;
                if summary.state != SessionState::Running {
                    summary.pid = None;
                }
            }
            if let Some((tid, pty_pid, pty_act_ms, actively_streaming)) = live_ptys.get(&summary.id)
            {
                if *actively_streaming {
                    summary.state = SessionState::Running;
                }
                summary.pty_terminal_id = Some(tid.clone());
                if summary.pid.is_none() {
                    summary.pid = *pty_pid;
                }
                if *pty_act_ms > 0 {
                    summary.last_activity_at_ms = Some(
                        summary
                            .last_activity_at_ms
                            .map_or(*pty_act_ms, |prev| prev.max(*pty_act_ms)),
                    );
                }
            }
        }

        if let Ok(mut ui) = self.ui_state.write() {
            if ui.cached_sessions.as_ref() != list.as_slice() {
                ui.cached_sessions = Arc::from(list);
            }
            return Arc::clone(&ui.cached_sessions);
        }
        Arc::from(list)
    }

    /// Refreshes the cached session catalog (including hidden sessions so ADE project rows
    /// can render both visible sessions and `N hidden · Restore…` popovers instantaneously).
    pub fn refresh_cached_sessions(&self) -> Arc<[SessionSummary]> {
        self.block_on_rt(self.refresh_cached_sessions_async())
    }

    pub async fn refresh_cached_sessions_async(&self) -> Arc<[SessionSummary]> {
        let all = self.session_manager.list_filtered(SessionListFilter {
            include_hidden: true,
            ..Default::default()
        }).await;
        self.set_cached_sessions(all)
    }

    /// Returns all currently cached hidden sessions, optionally filtered to a single workspace.
    pub fn hidden_cached_sessions(&self, workspace_id: Option<&WorkspaceId>) -> Vec<SessionSummary> {
        let folders = self.workspaces();
        self.cached_sessions()
            .iter()
            .filter(|s| s.hidden)
            .filter(|s| {
                let Some(target_ws) = workspace_id else {
                    return true;
                };
                if s.workspace_id.as_ref() == Some(target_ws) {
                    return true;
                }
                self.match_workspace_index_resolved(
                    &folders,
                    &s.host,
                    &s.cwd,
                    s.workspace_id.as_ref(),
                )
                .and_then(|idx| folders.get(idx))
                .is_some_and(|w| &w.id == target_ws)
            })
            .cloned()
            .collect()
    }

    // -------------------------------------------------------------------------
    // Session Lifecycle: Rename / Hide + Undo / Restore / Permanent Delete / Pin
    // -------------------------------------------------------------------------

    /// Renames a session's user-defined title (or resets to original title when `reset == true`),
    /// persisting into SQLite v2 `session_overrides` and updating any live Agent PTY tab title.
    pub fn rename_session(
        &self,
        session_id: &SessionId,
        title: String,
        reset: bool,
    ) -> Result<SessionSummary, String> {
        let summary = self
            .block_on_rt(
                self.session_manager
                    .rename_session(session_id, title, reset),
            )
            .map_err(|err| err.to_string())?;

        self.store
            .set_session_custom_title(
                &summary.id,
                summary.engine,
                &summary.host,
                summary.external_session_id.as_deref(),
                summary.custom_title.clone(),
            )
            .map_err(|err| err.to_string())?;

        if let Ok(mut reg) = self.terminal_registry.write()
            && let Some(tid) = reg.terminal_for_session(session_id)
        {
            let _ = reg.rename(&tid, summary.effective_title().to_owned());
        }

        self.refresh_cached_sessions();
        self.notify_ui(UiRefreshEvent::SessionLifecycleChanged {
            session_id: session_id.clone(),
        });
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::EditorChanged);
        Ok(summary)
    }

    /// Soft-removes / hides a session from its project folder without deleting disk transcripts
    /// and WITHOUT killing any running Agent PTY. Persists to SQLite v2, detaches its center tab,
    /// and sets an interactive `"Removed '<title>' from <project>"` toast with `[Undo]` + `[Restore…]`.
    pub fn hide_session(
        &self,
        session_id: &SessionId,
        workspace_id: Option<WorkspaceId>,
    ) -> Result<SessionSummary, String> {
        let before = self.block_on_rt(self.session_manager.get(session_id));
        let summary = self
            .block_on_rt(
                self.session_manager
                    .hide_session(session_id, workspace_id.clone()),
            )
            .map_err(|err| err.to_string())?;

        let effective_ws = summary.workspace_id.clone().or(workspace_id).or_else(|| {
            before
                .as_ref()
                .and_then(|s| self.resolve_workspace_for_session(&s.host, &s.cwd, None))
                .map(|w| w.id)
        });
        let project_name = effective_ws.as_ref().and_then(|wid| {
            self.workspaces()
                .into_iter()
                .find(|w| &w.id == wid)
                .map(|w| w.name)
        });

        self.store
            .set_session_hidden(
                &summary.id,
                summary.engine,
                &summary.host,
                summary.external_session_id.as_deref(),
                effective_ws.as_ref(),
                true,
            )
            .map_err(|err| err.to_string())?;

        let tab_entry = CenterTabEntry::session(session_id.clone());
        let _ = self.close_center_tab_inner(&tab_entry, false, false);

        if let Ok(mut ui) = self.ui_state.write() {
            let nid = ui.next_notice_id();
            ui.status_notice = Some(StatusNotice::session_hidden(
                nid,
                summary.effective_title(),
                project_name.as_deref(),
                session_id.clone(),
                effective_ws,
            ));
        }

        self.refresh_cached_sessions();
        self.cursor_signal.notify();
        self.notify_ui(UiRefreshEvent::CursorStatusChanged);
        self.notify_ui(UiRefreshEvent::SessionLifecycleChanged {
            session_id: session_id.clone(),
        });
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        Ok(summary)
    }

    /// Restores a previously soft-hidden session back into its project folder cleanly.
    pub fn restore_session(&self, session_id: &SessionId) -> Result<SessionSummary, String> {
        let summary = self
            .block_on_rt(self.session_manager.restore_session(session_id))
            .map_err(|err| err.to_string())?;

        self.store
            .set_session_hidden(
                &summary.id,
                summary.engine,
                &summary.host,
                summary.external_session_id.as_deref(),
                summary.workspace_id.as_ref(),
                false,
            )
            .map_err(|err| err.to_string())?;

        if let Ok(mut ui) = self.ui_state.write()
            && let Some(ref notice) = ui.status_notice
            && matches!(
                &notice.undo_action,
                Some(StatusNoticeAction::RestoreHiddenSession { session_id: sid, .. })
                    if sid == session_id
            )
        {
            ui.status_notice = None;
        }

        self.refresh_cached_sessions();
        self.cursor_signal.notify();
        self.notify_ui(UiRefreshEvent::CursorStatusChanged);
        self.notify_ui(UiRefreshEvent::SessionLifecycleChanged {
            session_id: session_id.clone(),
        });
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        Ok(summary)
    }

    /// Restores every soft-hidden session globally or within a single `workspace_id`.
    pub fn restore_all_hidden(
        &self,
        workspace_id: Option<WorkspaceId>,
    ) -> Result<Vec<SessionId>, String> {
        let mut restored_set: HashSet<SessionId> = self
            .store
            .restore_all_hidden_sessions(workspace_id.as_ref())
            .map_err(|err| err.to_string())?
            .into_iter()
            .collect();

        let mem_restored = self.block_on_rt(
            self.session_manager
                .restore_all_hidden(workspace_id.as_ref()),
        );
        for s in mem_restored {
            restored_set.insert(s.id);
        }

        let mut restored: Vec<SessionId> = restored_set.into_iter().collect();
        restored.sort_by(|a, b| a.as_str().cmp(b.as_str()));

        self.refresh_cached_sessions();
        if !restored.is_empty() {
            self.set_status_notice(
                format!("Restored {} hidden session(s)", restored.len()),
                false,
            );
        }
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        Ok(restored)
    }

    /// Permanently deletes a session after explicit user confirmation:
    /// 1. Terminates any live Agent PTY via `TerminalRegistry::terminate`.
    /// 2. Closes any open center tab & strips it from the reopen stack.
    /// 3. Deletes in `SessionManager` (optionally running surgical `delete_native_session_artifact`).
    /// 4. Hard-deletes from SQLite and writes a persistent tombstone so rescan never resurrects it.
    pub fn delete_session_permanently(
        &self,
        session_id: &SessionId,
        delete_disk_artifact: bool,
    ) -> Result<(), String> {
        if let Ok(mut reg) = self.terminal_registry.write()
            && let Some(tid) = reg.terminal_for_session(session_id)
        {
            let _ = reg.terminate(&tid);
        }
        if let Some(bridge) = self.webview_bridge() {
            bridge.close_session(session_id);
        }

        let tab_entry = CenterTabEntry::session(session_id.clone());
        let _ = self.close_center_tab_inner(&tab_entry, false, false);
        if let Ok(mut ui) = self.ui_state.write() {
            ui.closed_tabs.remove_session(session_id);
            ui.cli_terminal_override_sessions.remove(session_id);
            ui.codex_read_only_tabs.remove(session_id);
        }

        let summary_meta = self
            .block_on_rt(self.session_manager.get(session_id))
            .or_else(|| self.store.get_session(session_id).ok().flatten());

        let force_local_only = !delete_disk_artifact;
        if summary_meta.is_some() {
            match self.block_on_rt(
                self.session_manager
                    .delete_permanent(session_id, force_local_only),
            ) {
                Ok(_) => {}
                Err(err) if delete_disk_artifact => return Err(err.to_string()),
                Err(_) => {
                    self.block_on_rt(self.session_manager.mark_tombstoned(session_id));
                    let _ = self.block_on_rt(self.session_manager.delete(session_id));
                }
            }
        } else {
            self.block_on_rt(self.session_manager.mark_tombstoned(session_id));
        }

        let (engine, host, source_path) = match summary_meta {
            Some(s) => (s.engine, s.host, s.source_path),
            None => (EngineKind::Claude, HostId::local(), None),
        };
        self.store
            .hard_delete_session(session_id, engine, &host, source_path.as_deref())
            .map_err(|err| err.to_string())?;
        self.scrub_session_from_ade_curated(session_id);

        self.refresh_cached_sessions();
        self.notify_ui(UiRefreshEvent::SessionLifecycleChanged {
            session_id: session_id.clone(),
        });
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        self.notify_ui(UiRefreshEvent::EditorChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        Ok(())
    }

    pub fn pin_session(
        &self,
        session_id: &SessionId,
        pinned: bool,
    ) -> Result<SessionSummary, String> {
        let summary = self
            .block_on_rt(self.session_manager.pin(session_id, pinned))
            .map_err(|err| err.to_string())?;

        self.store
            .set_session_pinned(&summary.id, summary.engine, &summary.host, pinned)
            .map_err(|err| err.to_string())?;

        self.refresh_cached_sessions();
        self.notify_ui(UiRefreshEvent::SessionLifecycleChanged {
            session_id: session_id.clone(),
        });
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        Ok(summary)
    }

    pub fn assign_session_workspace(
        &self,
        session_id: &SessionId,
        workspace_id: Option<WorkspaceId>,
    ) -> Result<SessionSummary, String> {
        let summary = self
            .block_on_rt(
                self.session_manager
                    .assign_workspace(session_id, workspace_id.clone()),
            )
            .map_err(|err| err.to_string())?;

        self.store
            .assign_session_workspace(
                &summary.id,
                summary.engine,
                &summary.host,
                workspace_id.as_ref(),
                None,
            )
            .map_err(|err| err.to_string())?;

        self.refresh_cached_sessions();
        self.notify_ui(UiRefreshEvent::SessionLifecycleChanged {
            session_id: session_id.clone(),
        });
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        Ok(summary)
    }

    // -------------------------------------------------------------------------
    // Live Process Control: Interrupt, Restart, Terminate
    // -------------------------------------------------------------------------

    /// Sends `Ctrl+C` (`0x03`) to a live Agent PTY, or soft-interrupts an active headless turn.
    pub fn interrupt_session(&self, session_id: &SessionId) -> Result<(), String> {
        let pty_interrupted = if let Ok(reg) = self.terminal_registry.read()
            && let Some(tid) = reg.terminal_for_session(session_id)
            && reg.get(&tid).is_some_and(|t| t.running)
        {
            reg.interrupt(&tid).map_err(|err| err.to_string())?;
            true
        } else {
            false
        };

        if !pty_interrupted {
            self.block_on_rt(self.session_manager.interrupt(session_id))
                .map_err(|err| err.to_string())?;
        }

        self.refresh_cached_sessions();
        self.notify_ui(UiRefreshEvent::AgentPtyChanged(session_id.clone()));
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::SessionChanged);
        Ok(())
    }

    /// Gracefully terminates any old Agent PTY for `session_id` and respawns a fresh native PTY
    /// using `--resume` (when `external_session_id` is known).
    pub fn restart_session_pty(&self, session_id: &SessionId) -> Result<TerminalId, String> {
        if let Ok(mut reg) = self.terminal_registry.write()
            && let Some(old_tid) = reg.terminal_for_session(session_id)
        {
            let _ = reg.terminate(&old_tid);
        }
        self.open_or_focus_agent_session_tab(session_id.clone())
    }

    /// Terminates a live Agent PTY (or active headless turn) cleanly WITHOUT deleting session history.
    pub fn terminate_session_pty(&self, session_id: &SessionId) -> Result<(), String> {
        let mut terminated_any = false;
        if let Ok(mut reg) = self.terminal_registry.write()
            && let Some(tid) = reg.terminal_for_session(session_id)
        {
            reg.terminate(&tid).map_err(|err| err.to_string())?;
            terminated_any = true;
        }
        if self.block_on_rt(self.session_manager.kill(session_id)).is_ok() {
            terminated_any = true;
        }
        if !terminated_any {
            return Err(format!("no active session process found for {session_id}"));
        }
        self.refresh_cached_sessions();
        self.notify_ui(UiRefreshEvent::AgentPtyChanged(session_id.clone()));
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::SessionChanged);
        Ok(())
    }

    /// Terminates a live Agent PTY child process in place while keeping its dead VT scrollback
    /// readable inside an open center tab until restarted or closed (`ux_spec.md` §3.2).
    pub fn terminate_session_pty_in_place(&self, session_id: &SessionId) -> Result<(), String> {
        let reg = self
            .terminal_registry
            .read()
            .map_err(|_| "terminal registry lock poisoned".to_owned())?;
        let tid = reg
            .terminal_for_session(session_id)
            .ok_or_else(|| format!("no agent PTY bound to session {session_id}"))?;
        reg.terminate_in_place(&tid).map_err(|err| err.to_string())?;
        drop(reg);
        self.refresh_cached_sessions();
        self.notify_ui(UiRefreshEvent::AgentPtyChanged(session_id.clone()));
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::SessionChanged);
        Ok(())
    }

    /// Returns the persisted custom session order for `scope_key` (e.g. workspace ID or `"global"`).
    pub fn session_order_for_scope(&self, scope_key: &str) -> Vec<SessionId> {
        self.ui_state
            .read()
            .ok()
            .and_then(|ui| ui.session_order_by_scope.get(scope_key).cloned())
            .unwrap_or_default()
            .into_iter()
            .map(SessionId::new)
            .collect()
    }

    /// Reorders one or more `dragged_ids` relative to `target_id` within `scope_key`,
    /// preserving custom order across future refreshes, persisting to SQLite prefs,
    /// and emitting `UiRefreshEvent::SessionChanged`.
    pub fn reorder_sessions_in_scope(
        &self,
        scope_key: &str,
        visible_ids: &[SessionId],
        dragged_ids: &[SessionId],
        target_id: &SessionId,
    ) -> bool {
        if dragged_ids.is_empty() || visible_ids.len() < 2 {
            return false;
        }
        let dragged_set: HashSet<&SessionId> = dragged_ids.iter().collect();
        if dragged_set.contains(target_id) {
            return false;
        }

        let persisted_map = {
            let Ok(mut ui) = self.ui_state.write() else {
                return false;
            };
            let visible_set: HashSet<&SessionId> = visible_ids.iter().collect();
            let mut synced: Vec<SessionId> = Vec::with_capacity(visible_ids.len());
            let mut seen: HashSet<SessionId> = HashSet::with_capacity(visible_ids.len());

            if let Some(saved) = ui.session_order_by_scope.get(scope_key) {
                for raw in saved {
                    let sid = SessionId::new(raw.clone());
                    if visible_set.contains(&sid) && seen.insert(sid.clone()) {
                        synced.push(sid);
                    }
                }
            }
            for sid in visible_ids {
                if seen.insert(sid.clone()) {
                    synced.push(sid.clone());
                }
            }

            let before = synced.clone();
            let Some(orig_target_idx) = synced.iter().position(|id| id == target_id) else {
                return false;
            };
            let mut moving: Vec<SessionId> = Vec::with_capacity(dragged_set.len());
            let mut first_dragged_idx: Option<usize> = None;
            for (idx, sid) in synced.iter().enumerate() {
                if dragged_set.contains(sid) {
                    if first_dragged_idx.is_none() {
                        first_dragged_idx = Some(idx);
                    }
                    moving.push(sid.clone());
                }
            }
            let Some(first_idx) = first_dragged_idx else {
                return false;
            };

            let mut remaining: Vec<SessionId> = synced
                .into_iter()
                .filter(|sid| !dragged_set.contains(sid))
                .collect();
            let Some(target_pos) = remaining.iter().position(|id| id == target_id) else {
                return false;
            };
            let insert_at = if first_idx < orig_target_idx {
                target_pos + 1
            } else {
                target_pos
            };
            for (offset, sid) in moving.into_iter().enumerate() {
                remaining.insert((insert_at + offset).min(remaining.len()), sid);
            }

            if remaining == before {
                return false;
            }

            ui.session_order_by_scope.insert(
                scope_key.to_owned(),
                remaining.into_iter().map(|s| s.0).collect(),
            );
            ui.session_order_by_scope.clone()
        };

        let _ = self
            .store
            .set_pref_async(SESSION_ORDER_PREF_KEY, &persisted_map);
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        true
    }

    /// Soft-hides a batch of sessions without deleting disk transcripts, returning the count hidden.
    pub fn hide_sessions_batch(
        &self,
        session_ids: &[SessionId],
        workspace_id: Option<WorkspaceId>,
    ) -> Result<usize, String> {
        if session_ids.is_empty() {
            return Ok(0);
        }
        let mut seen = HashSet::with_capacity(session_ids.len());
        let mut hidden = 0usize;
        let mut last_err: Option<String> = None;
        for sid in session_ids {
            if !seen.insert(sid) {
                continue;
            }
            match self.hide_session(sid, workspace_id.clone()) {
                Ok(_) => hidden += 1,
                Err(err) => last_err = Some(err),
            }
        }
        if hidden == 0
            && let Some(err) = last_err
        {
            return Err(err);
        }
        if hidden > 1 {
            self.set_status_notice(format!("Removed {hidden} sessions"), false);
        }
        Ok(hidden)
    }

    /// Permanently deletes a batch of sessions (with optional disk artifact removal), returning count deleted.
    pub fn delete_sessions_permanently_batch(
        &self,
        session_ids: &[SessionId],
        delete_disk: bool,
    ) -> Result<usize, String> {
        if session_ids.is_empty() {
            return Ok(0);
        }
        let mut seen = HashSet::with_capacity(session_ids.len());
        let mut deleted = 0usize;
        let mut last_err: Option<String> = None;
        for sid in session_ids {
            if !seen.insert(sid) {
                continue;
            }
            match self.delete_session_permanently(sid, delete_disk) {
                Ok(()) => deleted += 1,
                Err(err) => last_err = Some(err),
            }
        }
        if deleted == 0
            && let Some(err) = last_err
        {
            return Err(err);
        }
        Ok(deleted)
    }

    // -------------------------------------------------------------------------
    // Context Chip Attachment (Preserved for Drag-to-Session & Review Basket)
    // -------------------------------------------------------------------------

    pub fn attach_path_to_active_session(&self, path: String, label: String) {
        let chip = ContextChip {
            id: format!("chip-{}", Uuid::new_v4()),
            label,
            kind: ContextChipKind::File,
            payload: path,
        };
        self.attach_chip_to_active_session(chip);
    }

    pub fn attach_chip_to_active_session(&self, chip: ContextChip) {
        match self.try_attach_chip_to_active_session(chip) {
            Ok(()) => self.set_status_notice("Context queued for the active Agent session.", false),
            Err(err) => self.set_status_notice(err, true),
        }
    }

    /// Queue context only for a session the user explicitly opened. Native
    /// extension/PTY input has no context-chip consumer; reporting success
    /// there would silently lose the user's attachment.
    pub fn try_attach_chip_to_active_session(&self, chip: ContextChip) -> Result<(), String> {
        let target = self.active_center_session().or_else(|| {
            self.session_manager.active_ui_session().filter(|sid| {
                self.ui_state.read().is_ok_and(|ui| {
                    ui.center_tabs.session_tabs().contains(sid)
                })
            })
        }).ok_or_else(|| "Open an Agent session before attaching context.".to_owned())?;

        let has_pty = self.terminal_registry.read().is_ok_and(|reg| {
            reg.terminal_for_session(&target).is_some()
        });
        if has_pty || self.is_session_using_webview(&target)
            || self.is_session_forced_cli_terminal(&target)
        {
            return Err("Native Agent input does not support direct context attachment yet; paste the context into the Agent input instead.".to_owned());
        }

        let updated = self.block_on_rt(self.session_manager.attach_context_chip(&target, chip))
            .map_err(|err| format!("Could not attach context to the active Agent: {err}"))?;
        let _ = self.store.upsert_session_async(&updated);
        self.refresh_cached_sessions();
        self.notify_ui(UiRefreshEvent::SessionChanged);
        Ok(())
    }
}
