use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, RwLock as StdRwLock};

use aexus_contract::{
    EngineKind, HostId, SessionEvent, SessionId, SessionOverrideRecord, SessionState,
    SessionSummary,
};
use tokio::sync::Notify;

use crate::discovery::infer_context_window;
use crate::discovery::local::discovered_session_id_for_host;
use crate::usage::SingleTurnContextTracker;

use super::event_log::{SessionEventLog, estimate_events_tokens};
use super::{ManagedSession, SessionManager};

/// Applies a persisted `SessionOverrideRecord` overlay onto `summary` without losing `original_title`.
pub(crate) fn apply_override_to_summary(
    summary: &mut SessionSummary,
    ov: &SessionOverrideRecord,
) {
    if summary.original_title.is_none() {
        summary.original_title = Some(summary.title.clone());
    }
    match ov.custom_title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(trimmed) => {
            summary.custom_title = Some(trimmed.to_owned());
            summary.title = trimmed.to_owned();
        }
        None => {
            if summary.custom_title.take().is_some()
                && let Some(ref orig) = summary.original_title
            {
                summary.title = orig.clone();
            }
        }
    }
    summary.pinned = ov.pinned;
    summary.hidden = ov.hidden;
    summary.hidden_at_ms = if ov.hidden { ov.hidden_at_ms } else { None };
    if ov.workspace_id.is_some() {
        summary.workspace_id = ov.workspace_id.clone();
    }
}

pub(crate) fn find_override(
    overrides: &HashMap<SessionId, SessionOverrideRecord>,
    session_id: &SessionId,
    host: &HostId,
    engine: EngineKind,
    ext_id: Option<&str>,
) -> Option<SessionOverrideRecord> {
    if let Some(ov) = overrides.get(session_id) {
        return Some(ov.clone());
    }
    let clean_ext = ext_id.map(str::trim).filter(|s| !s.is_empty())?;
    let det_id = discovered_session_id_for_host(host, engine, clean_ext);
    if let Some(ov) = overrides.get(&det_id) {
        return Some(ov.clone());
    }
    overrides
        .values()
        .find(|ov| {
            ov.engine == engine
                && ov.host == *host
                && ov.external_session_id.as_deref().map(str::trim) == Some(clean_ext)
        })
        .cloned()
}

impl SessionManager {
    /// Synchronously seeds `SessionOverrideRecord` overlays on startup (e.g. from SQLite
    /// `session_overrides`) and applies them to any sessions already hydrated in memory.
    pub fn hydrate_overrides_sync(&self, overrides: Vec<SessionOverrideRecord>) -> usize {
        if overrides.is_empty() {
            return 0;
        }
        let count = overrides.len();
        let snapshot = {
            let Ok(mut ov_map) = self.session_overrides.write() else {
                return 0;
            };
            for ov in overrides {
                ov_map.insert(ov.session_id.clone(), ov);
            }
            ov_map.clone()
        };
        if let Ok(mut guard) = self.sessions.try_lock() {
            for managed in guard.values_mut() {
                if let Some(ov) = find_override(
                    &snapshot,
                    &managed.summary.id,
                    &managed.summary.host,
                    managed.summary.engine,
                    managed.summary.external_session_id.as_deref(),
                ) {
                    apply_override_to_summary(&mut managed.summary, &ov);
                }
            }
        }
        count
    }

    /// Asynchronously seeds `SessionOverrideRecord` overlays and applies them to loaded sessions.
    pub async fn hydrate_overrides(&self, overrides: Vec<SessionOverrideRecord>) -> usize {
        if overrides.is_empty() {
            return 0;
        }
        let count = overrides.len();
        let snapshot = {
            let Ok(mut ov_map) = self.session_overrides.write() else {
                return 0;
            };
            for ov in overrides {
                ov_map.insert(ov.session_id.clone(), ov);
            }
            ov_map.clone()
        };
        let mut guard = self.sessions.lock().await;
        for managed in guard.values_mut() {
            if let Some(ov) = find_override(
                &snapshot,
                &managed.summary.id,
                &managed.summary.host,
                managed.summary.engine,
                managed.summary.external_session_id.as_deref(),
            ) {
                apply_override_to_summary(&mut managed.summary, &ov);
            }
        }
        count
    }

    /// Returns the stored `SessionOverrideRecord` for `session_id`, if any.
    pub fn get_override(&self, session_id: &SessionId) -> Option<SessionOverrideRecord> {
        self.session_overrides
            .read()
            .ok()
            .and_then(|g| g.get(session_id).cloned())
    }

    /// Returns all currently stored `SessionOverrideRecord` overlays sorted deterministically.
    pub fn list_overrides(&self) -> Vec<SessionOverrideRecord> {
        let mut out: Vec<SessionOverrideRecord> = self
            .session_overrides
            .read()
            .map(|g| g.values().cloned().collect())
            .unwrap_or_default();
        out.sort_by(|a, b| a.session_id.as_str().cmp(b.session_id.as_str()));
        out
    }

    /// Lazy startup hydration: restores persisted session summaries in O(N_sessions) without
    /// querying SQLite for full event transcripts until a session is opened or sent a turn.
    pub fn hydrate_persisted_summaries_sync(&self, summaries: Vec<SessionSummary>) -> usize {
        if summaries.is_empty() {
            return 0;
        }
        let Ok(mut guard) = self.sessions.try_lock() else {
            return 0;
        };
        let mut empty_map = HashMap::new();
        Self::insert_hydrated(
            &mut guard,
            &self.external_discovered_ids,
            &self.dismissed_external_ids,
            &self.session_overrides,
            summaries,
            &mut empty_map,
            true,
        )
    }

    pub fn hydrate_persisted_sync(
        &self,
        summaries: Vec<SessionSummary>,
        mut events_by_session: HashMap<SessionId, Vec<SessionEvent>>,
    ) -> usize {
        if summaries.is_empty() {
            return 0;
        }
        let Ok(mut guard) = self.sessions.try_lock() else {
            return 0;
        };
        Self::insert_hydrated(
            &mut guard,
            &self.external_discovered_ids,
            &self.dismissed_external_ids,
            &self.session_overrides,
            summaries,
            &mut events_by_session,
            false,
        )
    }

    /// Restores persisted sessions and event logs from `AexusStore` on startup without
    /// overwriting any already-active in-memory session. Stale `Running` states from a
    /// previous process lifecycle are cleanly normalized to `Idle`.
    pub async fn hydrate_persisted(
        &self,
        summaries: Vec<SessionSummary>,
        mut events_by_session: HashMap<SessionId, Vec<SessionEvent>>,
    ) -> usize {
        if summaries.is_empty() {
            return 0;
        }
        let mut guard = self.sessions.lock().await;
        Self::insert_hydrated(
            &mut guard,
            &self.external_discovered_ids,
            &self.dismissed_external_ids,
            &self.session_overrides,
            summaries,
            &mut events_by_session,
            false,
        )
    }

    fn insert_hydrated(
        guard: &mut HashMap<SessionId, ManagedSession>,
        external_discovered_ids: &StdRwLock<HashSet<SessionId>>,
        dismissed_external_ids: &StdRwLock<HashSet<SessionId>>,
        session_overrides: &StdRwLock<HashMap<SessionId, SessionOverrideRecord>>,
        summaries: Vec<SessionSummary>,
        events_by_session: &mut HashMap<SessionId, Vec<SessionEvent>>,
        lazy_events: bool,
    ) -> usize {
        let mut restored = 0usize;
        let dismissed = dismissed_external_ids
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        let overrides = session_overrides
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();

        for mut summary in summaries {
            if guard.contains_key(&summary.id) || dismissed.contains(&summary.id) {
                continue;
            }
            if summary
                .external_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some_and(|ext| {
                    dismissed.contains(&discovered_session_id_for_host(
                        &summary.host,
                        summary.engine,
                        ext,
                    ))
                })
            {
                continue;
            }
            summary.pty_terminal_id = None;
            summary.pid = None;
            if matches!(summary.state, SessionState::Running | SessionState::Detached) {
                summary.state = SessionState::Idle;
            }
            if summary.original_title.is_none() {
                summary.original_title = Some(summary.title.clone());
            }
            if let Some(ov) = find_override(
                &overrides,
                &summary.id,
                &summary.host,
                summary.engine,
                summary.external_session_id.as_deref(),
            ) {
                apply_override_to_summary(&mut summary, &ov);
            } else if summary.custom_title.is_some()
                || summary.pinned
                || summary.hidden
                || summary.workspace_id.is_some()
            {
                if let Ok(mut ov_map) = session_overrides.write() {
                    ov_map
                        .entry(summary.id.clone())
                        .or_insert_with(|| SessionOverrideRecord {
                            session_id: summary.id.clone(),
                            engine: summary.engine,
                            host: summary.host.clone(),
                            external_session_id: summary.external_session_id.clone(),
                            custom_title: summary.custom_title.clone(),
                            pinned: summary.pinned,
                            hidden: summary.hidden,
                            hidden_at_ms: summary.hidden_at_ms,
                            workspace_id: summary.workspace_id.clone(),
                            group_id: None,
                            sort_order: None,
                            updated_at_ms: summary.updated_at_ms,
                        });
                }
            }

            let win = if summary.context_window_tokens > 0 {
                summary.context_window_tokens
            } else {
                summary
                    .model
                    .as_deref()
                    .map(infer_context_window)
                    .unwrap_or(200_000)
            };
            summary.context_window_tokens = win;

            let mut ctx_tracker = SingleTurnContextTracker::new(win);
            ctx_tracker.context_used_tokens = summary.context_used_tokens;

            let stored_events = events_by_session.remove(&summary.id).unwrap_or_default();

            let is_ext = summary.id.as_str().starts_with("ext:");
            if is_ext && let Ok(mut ext_ids) = external_discovered_ids.write() {
                ext_ids.insert(summary.id.clone());
            }
            let has_stored = !stored_events.is_empty();
            let history_loaded = !is_ext || has_stored;
            let persisted_events_pending = lazy_events && !has_stored;
            let event_log = SessionEventLog::from_persisted(summary.id.clone(), stored_events);

            if ctx_tracker.context_used_tokens == 0 {
                let estimated = estimate_events_tokens(&event_log.events);
                if estimated > 0 {
                    ctx_tracker.context_used_tokens = estimated;
                    summary.context_used_tokens = estimated;
                }
            }

            let external_source_path = summary
                .source_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);

            let managed = ManagedSession {
                ui_attached: summary.state != SessionState::Detached,
                summary: summary.clone(),
                ctx_tracker,
                event_log,
                active_turn: None,
                turn_done_notify: Arc::new(Notify::new()),
                external_source_path,
                is_external_discovered: is_ext,
                history_loaded,
                has_in_memory_turns: has_stored,
                persisted_events_pending,
                last_accessed_seq: 0,
            };
            guard.insert(summary.id, managed);
            restored += 1;
        }

        restored
    }

    pub(crate) async fn ensure_persisted_events_loaded(&self, session_id: &SessionId) {
        let needs_load = {
            let guard = self.sessions.lock().await;
            guard
                .get(session_id)
                .is_some_and(|s| s.persisted_events_pending)
        };
        if !needs_load {
            return;
        }
        let loader = self
            .persisted_events_loader
            .read()
            .ok()
            .and_then(|g| g.clone());
        let Some(loader) = loader else {
            let mut guard = self.sessions.lock().await;
            if let Some(s) = guard.get_mut(session_id) {
                s.persisted_events_pending = false;
            }
            return;
        };
        let sid_for_load = session_id.clone();
        let loaded = tokio::task::spawn_blocking(move || loader(&sid_for_load))
            .await
            .unwrap_or_default();

        let mut guard = self.sessions.lock().await;
        if let Some(session) = guard.get_mut(session_id)
            && session.persisted_events_pending
        {
            session.persisted_events_pending = false;
            session.last_accessed_seq = self.next_access_seq();
            if !loaded.is_empty() && session.event_log.events.is_empty() {
                session.event_log = SessionEventLog::from_persisted(session_id.clone(), loaded);
                session.has_in_memory_turns = true;
                if session.is_external_discovered {
                    session.history_loaded = true;
                }
                if session.ctx_tracker.context_used_tokens == 0 {
                    let estimated = estimate_events_tokens(&session.event_log.events);
                    if estimated > 0 {
                        session.ctx_tracker.context_used_tokens = estimated;
                        session.sync_summary_ctx();
                    }
                }
            }
        }
        let active_ui = self.active_ui_session();
        Self::evict_idle_event_logs(&mut guard, session_id, active_ui.as_ref(), true);
    }
}
