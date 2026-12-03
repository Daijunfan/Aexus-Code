//! Explicit user-curated ADE project folder session lists (Demand #2).
//!
//! Discovered CLI sessions are NEVER auto-populated into ADE left-sidebar project folders;
//! users explicitly add, remove, reorder, or move sessions between ADE project folders.

use std::collections::HashSet;

use aexus_contract::{SessionId, WorkspaceId};

use super::context::{ADE_CURATED_SESSIONS_PREF_KEY, WorkbenchContext};
use super::signals::UiRefreshEvent;

impl WorkbenchContext {
    /// Returns the ordered curated [`SessionId`]s explicitly added by the user to `ws_id`.
    pub fn ade_folder_session_ids(&self, ws_id: &WorkspaceId) -> Vec<SessionId> {
        self.ui_state
            .read()
            .ok()
            .and_then(|ui| ui.ade_curated_sessions.get(ws_id.as_str()).cloned())
            .unwrap_or_default()
            .into_iter()
            .map(SessionId::new)
            .collect()
    }

    /// Adds `session_id` to `ade_curated_sessions[ws_id]` (if not already present), un-hides it
    /// via [`Self::restore_session`] if it was soft-hidden, persists to SQLite, and notifies UI.
    /// Returns `true` if newly added.
    pub fn add_session_to_ade_folder(&self, ws_id: &WorkspaceId, session_id: &SessionId) -> bool {
        let persisted_map = {
            let Ok(mut ui) = self.ui_state.write() else {
                return false;
            };
            let entry = ui
                .ade_curated_sessions
                .entry(ws_id.as_str().to_owned())
                .or_default();
            if entry.iter().any(|id| id == session_id.as_str()) {
                return false;
            }
            entry.push(session_id.as_str().to_owned());
            ui.ade_curated_sessions.clone()
        };

        if self.is_session_soft_hidden(session_id) {
            let _ = self.restore_session(session_id);
        }

        let _ = self
            .store
            .set_pref_async(ADE_CURATED_SESSIONS_PREF_KEY, &persisted_map);
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        true
    }

    /// Adds multiple sessions to `ade_curated_sessions[ws_id]` in a single persist + notify,
    /// returning the count newly added.
    pub fn add_sessions_to_ade_folder_batch(
        &self,
        ws_id: &WorkspaceId,
        session_ids: &[SessionId],
    ) -> usize {
        if session_ids.is_empty() {
            return 0;
        }
        let (newly_added, persisted_map) = {
            let Ok(mut ui) = self.ui_state.write() else {
                return 0;
            };
            let entry = ui
                .ade_curated_sessions
                .entry(ws_id.as_str().to_owned())
                .or_default();
            let mut existing: HashSet<String> = entry.iter().cloned().collect();
            let mut added_ids = Vec::new();
            for sid in session_ids {
                if existing.insert(sid.as_str().to_owned()) {
                    entry.push(sid.as_str().to_owned());
                    added_ids.push(sid.clone());
                }
            }
            if added_ids.is_empty() {
                return 0;
            }
            (added_ids, ui.ade_curated_sessions.clone())
        };

        for sid in &newly_added {
            if self.is_session_soft_hidden(sid) {
                let _ = self.restore_session(sid);
            }
        }

        let _ = self
            .store
            .set_pref_async(ADE_CURATED_SESSIONS_PREF_KEY, &persisted_map);
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        newly_added.len()
    }

    /// Removes `session_ids` ONLY from `ade_curated_sessions[ws_id]` (never deletes files on
    /// disk and never hides them from IDE Right Sidebar's `AI SESSIONS` discovery list).
    /// Returns the count removed.
    pub fn remove_sessions_from_ade_folder(
        &self,
        ws_id: &WorkspaceId,
        session_ids: &[SessionId],
    ) -> usize {
        if session_ids.is_empty() {
            return 0;
        }
        let remove_set: HashSet<&str> = session_ids.iter().map(SessionId::as_str).collect();
        let (removed, persisted_map) = {
            let Ok(mut ui) = self.ui_state.write() else {
                return 0;
            };
            let Some(entry) = ui.ade_curated_sessions.get_mut(ws_id.as_str()) else {
                return 0;
            };
            let before = entry.len();
            entry.retain(|id| !remove_set.contains(id.as_str()));
            let removed = before.saturating_sub(entry.len());
            if removed == 0 {
                return 0;
            }
            if entry.is_empty() {
                ui.ade_curated_sessions.remove(ws_id.as_str());
            }
            (removed, ui.ade_curated_sessions.clone())
        };

        let _ = self
            .store
            .set_pref_async(ADE_CURATED_SESSIONS_PREF_KEY, &persisted_map);
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        removed
    }

    /// Reorders `dragged_ids` relative to `target_id` inside `ade_curated_sessions[ws_id]`,
    /// persists to SQLite, and emits `UiRefreshEvent::SessionChanged`.
    pub fn reorder_ade_folder_sessions(
        &self,
        ws_id: &WorkspaceId,
        dragged_ids: &[SessionId],
        target_id: &SessionId,
    ) -> bool {
        if dragged_ids.is_empty() {
            return false;
        }
        let dragged_set: HashSet<&str> = dragged_ids.iter().map(SessionId::as_str).collect();
        if dragged_set.contains(target_id.as_str()) {
            return false;
        }

        let persisted_map = {
            let Ok(mut ui) = self.ui_state.write() else {
                return false;
            };
            let Some(entry) = ui.ade_curated_sessions.get_mut(ws_id.as_str()) else {
                return false;
            };
            if entry.len() < 2 {
                return false;
            }
            let before = entry.clone();
            let Some(orig_target_idx) = entry.iter().position(|id| id == target_id.as_str()) else {
                return false;
            };

            let mut moving = Vec::with_capacity(dragged_set.len());
            let mut first_dragged_idx: Option<usize> = None;
            for (idx, id) in entry.iter().enumerate() {
                if dragged_set.contains(id.as_str()) {
                    if first_dragged_idx.is_none() {
                        first_dragged_idx = Some(idx);
                    }
                    moving.push(id.clone());
                }
            }
            let Some(first_idx) = first_dragged_idx else {
                return false;
            };

            let mut remaining: Vec<String> = entry
                .iter()
                .filter(|id| !dragged_set.contains(id.as_str()))
                .cloned()
                .collect();
            let Some(target_pos) = remaining.iter().position(|id| id == target_id.as_str()) else {
                return false;
            };
            let insert_at = if first_idx < orig_target_idx {
                target_pos + 1
            } else {
                target_pos
            };
            for (offset, id) in moving.into_iter().enumerate() {
                remaining.insert((insert_at + offset).min(remaining.len()), id);
            }
            if remaining == before {
                return false;
            }

            *entry = remaining;
            ui.ade_curated_sessions.clone()
        };

        let _ = self
            .store
            .set_pref_async(ADE_CURATED_SESSIONS_PREF_KEY, &persisted_map);
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        true
    }

    /// Moves `dragged_ids` from `from_ws` (if `Some` and `!= to_ws`) into `to_ws` (at `target_id`
    /// if `Some`, otherwise appended), persists to SQLite, and emits `SessionChanged` &
    /// `WorkspaceChanged`.
    pub fn move_sessions_between_ade_folders(
        &self,
        from_ws: Option<&WorkspaceId>,
        to_ws: &WorkspaceId,
        dragged_ids: &[SessionId],
        target_id: Option<&SessionId>,
    ) -> bool {
        if dragged_ids.is_empty() {
            return false;
        }
        if from_ws == Some(to_ws)
            && let Some(tid) = target_id
        {
            return self.reorder_ade_folder_sessions(to_ws, dragged_ids, tid);
        }

        let mut dedup_seen = HashSet::with_capacity(dragged_ids.len());
        let ordered_dragged: Vec<SessionId> = dragged_ids
            .iter()
            .filter(|sid| dedup_seen.insert(sid.as_str().to_owned()))
            .cloned()
            .collect();
        let dragged_set: HashSet<&str> = ordered_dragged.iter().map(SessionId::as_str).collect();

        let persisted_map = {
            let Ok(mut ui) = self.ui_state.write() else {
                return false;
            };
            let mut changed = false;

            if let Some(src_ws) = from_ws
                && src_ws != to_ws
                && let Some(src_entry) = ui.ade_curated_sessions.get_mut(src_ws.as_str())
            {
                let before_len = src_entry.len();
                src_entry.retain(|id| !dragged_set.contains(id.as_str()));
                if src_entry.len() != before_len {
                    changed = true;
                }
                if src_entry.is_empty() {
                    ui.ade_curated_sessions.remove(src_ws.as_str());
                }
            }

            let dst_entry = ui
                .ade_curated_sessions
                .entry(to_ws.as_str().to_owned())
                .or_default();
            let before_dst = dst_entry.clone();
            dst_entry.retain(|id| !dragged_set.contains(id.as_str()));

            let insert_at = target_id
                .and_then(|tid| dst_entry.iter().position(|id| id == tid.as_str()))
                .unwrap_or(dst_entry.len());
            for (offset, sid) in ordered_dragged.iter().enumerate() {
                dst_entry.insert((insert_at + offset).min(dst_entry.len()), sid.as_str().to_owned());
            }
            if *dst_entry != before_dst {
                changed = true;
            }
            if !changed {
                return false;
            }
            ui.ade_curated_sessions.clone()
        };

        for sid in &ordered_dragged {
            if self.is_session_soft_hidden(sid) {
                let _ = self.restore_session(sid);
            }
        }

        let _ = self
            .store
            .set_pref_async(ADE_CURATED_SESSIONS_PREF_KEY, &persisted_map);
        self.notify_ui(UiRefreshEvent::SessionChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        true
    }

    /// Removes `session_id` from every ADE project folder curated list and persists if modified.
    pub(crate) fn scrub_session_from_ade_curated(&self, session_id: &SessionId) {
        let persisted_map = {
            let Ok(mut ui) = self.ui_state.write() else {
                return;
            };
            let mut changed = false;
            ui.ade_curated_sessions.retain(|_, list| {
                let before = list.len();
                list.retain(|id| id != session_id.as_str());
                if list.len() != before {
                    changed = true;
                }
                !list.is_empty()
            });
            if !changed {
                return;
            }
            ui.ade_curated_sessions.clone()
        };
        let _ = self
            .store
            .set_pref_async(ADE_CURATED_SESSIONS_PREF_KEY, &persisted_map);
    }

    fn is_session_soft_hidden(&self, session_id: &SessionId) -> bool {
        if let Some(cached) = self.cached_sessions().iter().find(|s| &s.id == session_id) {
            return cached.hidden;
        }
        self.block_on_rt(self.session_manager.get(session_id))
            .is_some_and(|s| s.hidden)
    }
}
