use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::Ordering;

use aexus_contract::{
    ContextChip, EngineKind, SessionEventKind, SessionId, SessionOverrideRecord,
    SessionRuntimeMode, SessionState, SessionSummary, ThinkingEffort, WorkspaceId,
};
use anyhow::{Result, anyhow};
use chrono::Utc;
use tokio::sync::Notify;

use crate::discovery::local::{
    MAX_TITLE_CHARS, cwd_matches_filter, discovered_session_id_for_host,
};
use crate::discovery::{clamp_effort_for_model, infer_context_window};
use crate::usage::SingleTurnContextTracker;

use super::event_log::SessionEventLog;
use super::native_delete::{NativeDeleteOutcome, delete_native_session_artifact};
use super::{
    CreateSessionParams, ManagedSession, SessionListFilter, SessionManager,
    normalize_session_model_and_effort,
};

impl SessionManager {
    pub(crate) fn upsert_override_from_summary(&self, summary: &SessionSummary) {
        if let Ok(mut ov_map) = self.session_overrides.write() {
            let prev = ov_map.get(&summary.id);
            let record = SessionOverrideRecord {
                session_id: summary.id.clone(),
                engine: summary.engine,
                host: summary.host.clone(),
                external_session_id: summary.external_session_id.clone(),
                custom_title: summary.custom_title.clone(),
                pinned: summary.pinned,
                hidden: summary.hidden,
                hidden_at_ms: summary.hidden_at_ms,
                workspace_id: summary.workspace_id.clone(),
                group_id: prev.and_then(|p| p.group_id.clone()),
                sort_order: prev.and_then(|p| p.sort_order),
                updated_at_ms: summary.updated_at_ms,
            };
            ov_map.insert(summary.id.clone(), record);
        }
    }

    /// Creates a new session with clamped effort and inferred context window.
    pub async fn create(&self, params: CreateSessionParams) -> SessionSummary {
        let id = SessionId::generate();
        let (normalized_model, effective_effort) = match params
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            Some(m) => {
                let (nm, eff) =
                    normalize_session_model_and_effort(params.engine, m, params.effort);
                (Some(nm), eff)
            }
            None => (None, params.effort),
        };
        let cached_desc = match normalized_model.as_deref() {
            Some(m) => {
                self.probe_cache
                    .cached_model_descriptor(params.engine, m)
                    .await
            }
            None => None,
        };
        let dyn_efforts = cached_desc
            .as_ref()
            .map(|d| d.supported_efforts.as_slice());
        let clamped_effort = match (&normalized_model, effective_effort) {
            (Some(model), Some(eff)) => {
                clamp_effort_for_model(params.engine, model, Some(eff), dyn_efforts)
            }
            (_, eff) => eff,
        };
        let ctx_window = cached_desc
            .as_ref()
            .map(|d| d.context_window)
            .filter(|&w| w > 0)
            .or_else(|| normalized_model.as_deref().map(infer_context_window))
            .unwrap_or(200_000);
        let now = Utc::now().timestamp_millis();
        let title = params
            .title
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| format!("{} Session", params.engine.display_name()));

        let summary = SessionSummary {
            id: id.clone(),
            title: title.clone(),
            original_title: Some(title),
            custom_title: None,
            engine: params.engine,
            model: normalized_model,
            effort: clamped_effort,
            host: params.host,
            cwd: params.cwd,
            state: SessionState::Idle,
            pinned: false,
            hidden: false,
            hidden_at_ms: None,
            workspace_id: None,
            source_path: None,
            runtime_mode: Some(SessionRuntimeMode::NativePty),
            pty_terminal_id: None,
            pid: None,
            last_activity_at_ms: Some(now),
            context_used_tokens: 0,
            context_window_tokens: ctx_window,
            external_session_id: None,
            updated_at_ms: now,
            context_chips: Vec::new(),
        };

        let managed = ManagedSession {
            summary: summary.clone(),
            ui_attached: true,
            ctx_tracker: SingleTurnContextTracker::new(ctx_window),
            event_log: SessionEventLog::new(id.clone()),
            active_turn: None,
            turn_done_notify: Arc::new(Notify::new()),
            external_source_path: None,
            is_external_discovered: false,
            history_loaded: true,
            has_in_memory_turns: false,
            persisted_events_pending: false,
            last_accessed_seq: self.next_access_seq(),
        };

        let mut guard = self.sessions.lock().await;
        guard.insert(id, managed);
        summary
    }

    /// Lists visible (non-hidden) sessions, optionally filtered by `engine` and/or `cwd`,
    /// pinned first then newest first.
    pub async fn list(
        &self,
        engine: Option<EngineKind>,
        cwd: Option<&str>,
    ) -> Vec<SessionSummary> {
        self.list_filtered(SessionListFilter {
            engine,
            cwd,
            include_hidden: false,
            hidden_only: false,
            workspace_id: None,
        })
        .await
    }

    /// Lists sessions with full visibility (`include_hidden`, `hidden_only`) and `workspace_id` filters.
    pub async fn list_filtered(&self, filter: SessionListFilter<'_>) -> Vec<SessionSummary> {
        let guard = self.sessions.lock().await;
        let mut out: Vec<SessionSummary> = guard
            .values()
            .filter(|s| filter.engine.is_none_or(|e| s.summary.engine == e))
            .filter(|s| cwd_matches_filter(&s.summary.cwd, filter.cwd))
            .filter(|s| {
                filter
                    .workspace_id
                    .is_none_or(|ws| s.summary.workspace_id.as_ref() == Some(ws))
            })
            .filter(|s| {
                if filter.hidden_only {
                    s.summary.hidden
                } else if filter.include_hidden {
                    true
                } else {
                    !s.summary.hidden
                }
            })
            .map(|s| self.project_managed_summary(s))
            .collect();
        out.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
                .then_with(|| {
                    b.last_activity_at_ms
                        .unwrap_or(0)
                        .cmp(&a.last_activity_at_ms.unwrap_or(0))
                })
                .then_with(|| a.id.as_str().cmp(b.id.as_str()))
        });
        out
    }

    /// Convenience alias for [`Self::list_filtered`].
    pub async fn list_sessions(&self, filter: SessionListFilter<'_>) -> Vec<SessionSummary> {
        self.list_filtered(filter).await
    }

    pub async fn get(&self, session_id: &SessionId) -> Option<SessionSummary> {
        let guard = self.sessions.lock().await;
        guard
            .get(session_id)
            .map(|s| self.project_managed_summary(s))
    }

    /// Only the sessions needed to render live workbench status.
    pub async fn active_summaries(&self, attached: &HashSet<SessionId>) -> Vec<SessionSummary> {
        let sessions = self.sessions.lock().await;
        let mut out: Vec<SessionSummary> = sessions
            .values()
            .filter(|s| {
                attached.contains(&s.summary.id)
                    || s.active_turn.is_some()
                    || (s.summary.pty_terminal_id.is_some()
                        && s.summary.state == SessionState::Running)
                    || self.lookup_live_external_meta(&s.summary).is_some()
            })
            .map(|s| self.project_managed_summary(s))
            .collect();
        out.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
                .then_with(|| {
                    b.last_activity_at_ms
                        .unwrap_or(0)
                        .cmp(&a.last_activity_at_ms.unwrap_or(0))
                })
                .then_with(|| a.id.as_str().cmp(b.id.as_str()))
        });
        out
    }

    /// Binds a native ID supplied by the engine before another discovery pass catalogs it.
    pub async fn bind_external_id(
        &self,
        session_id: &SessionId,
        external_id: String,
    ) -> Result<SessionSummary> {
        let clean_ext = super::native_delete::validate_safe_external_id(&external_id)?.to_owned();
        let mut stale_override_id: Option<SessionId> = None;
        let summary = {
            let mut sessions = self.sessions.lock().await;
            let session = sessions
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
            if session.summary.engine == EngineKind::Codex
                && uuid::Uuid::parse_str(&clean_ext).is_err()
            {
                return Err(anyhow!("invalid native Codex thread ID"));
            }
            let can_rebind_unused = !session.is_external_discovered
                && session.active_turn.is_none()
                && !session.has_in_memory_turns
                && session.event_log.events.is_empty();
            if session.summary.external_session_id.is_none()
                || (can_rebind_unused
                    && session.summary.external_session_id.as_deref() != Some(clean_ext.as_str()))
            {
                session.summary.external_session_id = Some(clean_ext);
                if session.active_turn.is_none()
                    && !session.has_in_memory_turns
                    && session.event_log.events.is_empty()
                {
                    session.history_loaded = false;
                }
            }
            self.heal_idle_managed_session(session);
            let mut summary = self.project_managed_summary(session);
            if let Some(external) = summary.external_session_id.clone() {
                let discovered_id =
                    discovered_session_id_for_host(&summary.host, summary.engine, &external);
                if &discovered_id != session_id
                    && sessions.get(&discovered_id).is_some_and(|s| {
                        s.is_external_discovered && s.active_turn.is_none() && !s.ui_attached
                    })
                    && let Some(discovered) = sessions.remove(&discovered_id)
                {
                    let managed = sessions.get_mut(session_id).expect("bound session exists");
                    if managed.external_source_path.is_none() {
                        managed.external_source_path = discovered.external_source_path;
                    }
                    if managed.summary.source_path.is_none() {
                        managed.summary.source_path = discovered.summary.source_path;
                    }
                    if managed.summary.workspace_id.is_none() {
                        managed.summary.workspace_id = discovered.summary.workspace_id;
                    }
                    if discovered.summary.pinned {
                        managed.summary.pinned = true;
                    }
                    let local_home = crate::discovery::local::default_home_cwd();
                    if super::discovery_sync::should_upgrade_cwd(
                        &managed.summary.cwd,
                        &discovered.summary.cwd,
                        &local_home,
                    ) {
                        managed.summary.cwd = discovered.summary.cwd.trim().to_owned();
                    }
                    if discovered.summary.updated_at_ms > managed.summary.updated_at_ms {
                        managed.summary.updated_at_ms = discovered.summary.updated_at_ms;
                    }
                    if let Some(disc_act) = discovered.summary.last_activity_at_ms
                        && disc_act > 0
                    {
                        managed.summary.last_activity_at_ms = Some(
                            managed
                                .summary
                                .last_activity_at_ms
                                .map_or(disc_act, |prev| prev.max(disc_act)),
                        );
                    }
                    if managed.active_turn.is_none()
                        && !managed.has_in_memory_turns
                        && managed.event_log.events.is_empty()
                    {
                        managed.history_loaded = false;
                    }
                    if managed.summary.custom_title.is_none()
                        && let Some(custom) = discovered.summary.custom_title
                    {
                        managed.summary.title = custom.clone();
                        managed.summary.custom_title = Some(custom);
                    } else if managed.summary.custom_title.is_none()
                        && super::is_generic_session_title(
                            managed.summary.engine,
                            &managed.summary.title,
                        )
                        && !super::is_generic_session_title(
                            discovered.summary.engine,
                            &discovered.summary.title,
                        )
                    {
                        managed.summary.title = discovered.summary.title.clone();
                        managed.summary.original_title = Some(discovered.summary.title);
                    }
                    self.heal_idle_managed_session(managed);
                    summary = self.project_managed_summary(managed);
                    self.external_discovered_ids
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove(&discovered_id);
                    stale_override_id = Some(discovered_id);
                }
            }
            summary
        };
        if let Some(old_id) = stale_override_id {
            self.session_overrides
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&old_id);
        }
        if summary.custom_title.is_some()
            || summary.pinned
            || summary.hidden
            || summary.workspace_id.is_some()
        {
            self.upsert_override_from_summary(&summary);
        }
        Ok(self.with_external_activity(summary))
    }

    pub(crate) fn with_external_activity(&self, mut summary: SessionSummary) -> SessionSummary {
        if let Some(meta) = self.lookup_live_external_meta(&summary) {
            summary.state = SessionState::Running;
            summary.pid = if summary.pty_terminal_id.is_some() {
                summary.pid.or(meta.pid)
            } else {
                meta.pid
            };
            let eff_ts = meta.last_activity_at_ms.max(summary.updated_at_ms);
            if eff_ts > 0 {
                summary.last_activity_at_ms = Some(
                    summary
                        .last_activity_at_ms
                        .map_or(eff_ts, |prev| prev.max(eff_ts)),
                );
                if meta.last_activity_at_ms > summary.updated_at_ms {
                    summary.updated_at_ms = meta.last_activity_at_ms;
                }
            }
        } else if summary.pty_terminal_id.is_none() && summary.state != SessionState::Running {
            summary.pid = None;
        }
        summary
    }

    /// Attaches a context chip to the session composer.
    /// **INVARIANT**: Dropping/attaching context NEVER auto-sends a prompt!
    pub async fn attach_context_chip(
        &self,
        session_id: &SessionId,
        chip: ContextChip,
    ) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        if !session.summary.context_chips.iter().any(|c| c.id == chip.id) {
            session.summary.context_chips.push(chip);
        }
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        self.heal_idle_managed_session(session);
        Ok(self.project_managed_summary(session))
    }

    pub async fn remove_context_chip(
        &self,
        session_id: &SessionId,
        chip_id: &str,
    ) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        session.summary.context_chips.retain(|c| c.id != chip_id);
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        self.heal_idle_managed_session(session);
        Ok(self.project_managed_summary(session))
    }

    pub async fn pin(&self, session_id: &SessionId, pinned: bool) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        session.summary.pinned = pinned;
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        self.heal_idle_managed_session(session);
        let summary = self.project_managed_summary(session);
        drop(guard);
        self.upsert_override_from_summary(&summary);
        Ok(self.with_external_activity(summary))
    }

    /// Renames a session while preserving `original_title`. When `reset == true`, clears
    /// `custom_title` and restores `original_title`. Persists the overlay in `session_overrides`
    /// so subsequent discovery scans never clobber user titles.
    pub async fn rename_session(
        &self,
        session_id: &SessionId,
        title: String,
        reset: bool,
    ) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;

        if session.summary.original_title.is_none() {
            session.summary.original_title = Some(session.summary.title.clone());
        }

        if reset {
            session.summary.custom_title = None;
            session.summary.title = session
                .summary
                .original_title
                .clone()
                .unwrap_or_else(|| format!("{} Session", session.summary.engine.display_name()));
        } else {
            let trimmed = title.trim();
            if trimmed.is_empty() {
                return Err(anyhow!("session title cannot be empty"));
            }
            session.summary.custom_title = Some(trimmed.to_owned());
            session.summary.title = trimmed.to_owned();
        }
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        self.heal_idle_managed_session(session);
        let summary = self.project_managed_summary(session);
        drop(guard);
        self.upsert_override_from_summary(&summary);
        Ok(self.with_external_activity(summary))
    }

    pub async fn rename(&self, session_id: &SessionId, title: String) -> Result<SessionSummary> {
        self.rename_session(session_id, title, false).await
    }

    /// Updates a session's automatic title reported by an engine or extension panel without
    /// creating a user custom title or SessionOverrideRecord.
    pub async fn update_reported_title(
        &self,
        session_id: &SessionId,
        title: String,
    ) -> Result<Option<SessionSummary>> {
        let cleaned: String = title
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(MAX_TITLE_CHARS)
            .collect();
        if cleaned.is_empty() {
            return Ok(None);
        }

        let mut guard = self.sessions.lock().await;
        let Some(session) = guard.get_mut(session_id) else {
            return Ok(None);
        };
        if super::is_generic_session_title(session.summary.engine, &cleaned)
            && !super::is_generic_session_title(session.summary.engine, &session.summary.title)
        {
            return Ok(None);
        }
        if session.summary.original_title.as_deref() == Some(cleaned.as_str())
            && (session.summary.custom_title.is_some() || session.summary.title == cleaned)
        {
            return Ok(None);
        }

        session.summary.original_title = Some(cleaned.clone());
        if session.summary.custom_title.is_some() {
            return Ok(None);
        }

        session.summary.title = cleaned;
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        self.heal_idle_managed_session(session);
        Ok(Some(self.project_managed_summary(session)))
    }

    /// Soft-hides a session from the default workspace list without killing its running turn
    /// or deleting any native on-disk transcripts (100% restorable via `restore_session`).
    pub async fn hide_session(
        &self,
        session_id: &SessionId,
        workspace_id: Option<WorkspaceId>,
    ) -> Result<SessionSummary> {
        let now = Utc::now().timestamp_millis();
        let summary = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
            session.summary.hidden = true;
            session.summary.hidden_at_ms = Some(now);
            if workspace_id.is_some() {
                session.summary.workspace_id = workspace_id;
            }
            session.summary.updated_at_ms = now;
            self.heal_idle_managed_session(session);
            self.project_managed_summary(session)
        };
        if let Ok(mut active_ui) = self.active_ui_session.write()
            && active_ui.as_ref() == Some(session_id)
        {
            *active_ui = None;
        }
        self.upsert_override_from_summary(&summary);
        Ok(self.with_external_activity(summary))
    }

    /// Restores a previously hidden session back into the visible workspace list.
    pub async fn restore_session(&self, session_id: &SessionId) -> Result<SessionSummary> {
        let now = Utc::now().timestamp_millis();
        let summary = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
            session.summary.hidden = false;
            session.summary.hidden_at_ms = None;
            session.summary.updated_at_ms = now;
            self.heal_idle_managed_session(session);
            self.project_managed_summary(session)
        };
        if let Ok(mut dismissed) = self.dismissed_external_ids.write() {
            dismissed.remove(session_id);
            if let Some(ext) = summary
                .external_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                dismissed.remove(&discovered_session_id_for_host(
                    &summary.host,
                    summary.engine,
                    ext,
                ));
            }
        }
        self.upsert_override_from_summary(&summary);
        Ok(self.with_external_activity(summary))
    }

    /// Restores every hidden session (optionally scoped to `workspace_id`) and clears hidden flags
    /// in persisted override records.
    pub async fn restore_all_hidden(
        &self,
        workspace_id: Option<&WorkspaceId>,
    ) -> Vec<SessionSummary> {
        let now = Utc::now().timestamp_millis();
        let mut restored = Vec::new();
        {
            let mut guard = self.sessions.lock().await;
            for session in guard.values_mut() {
                if !session.summary.hidden {
                    continue;
                }
                if workspace_id.is_some_and(|w| session.summary.workspace_id.as_ref() != Some(w)) {
                    continue;
                }
                session.summary.hidden = false;
                session.summary.hidden_at_ms = None;
                session.summary.updated_at_ms = now;
                self.heal_idle_managed_session(session);
                restored.push(self.project_managed_summary(session));
            }
        }
        if let Ok(mut ov_map) = self.session_overrides.write() {
            for ov in ov_map.values_mut() {
                if ov.hidden
                    && workspace_id.is_none_or(|w| ov.workspace_id.as_ref() == Some(w))
                {
                    ov.hidden = false;
                    ov.hidden_at_ms = None;
                    ov.updated_at_ms = now;
                }
            }
        }
        for s in &restored {
            self.upsert_override_from_summary(s);
        }
        restored
            .into_iter()
            .map(|s| self.with_external_activity(s))
            .collect()
    }

    /// Assigns (or clears) the `workspace_id` grouping for `session_id` and records the override.
    pub async fn assign_workspace(
        &self,
        session_id: &SessionId,
        workspace_id: Option<WorkspaceId>,
    ) -> Result<SessionSummary> {
        let now = Utc::now().timestamp_millis();
        let summary = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
            session.summary.workspace_id = workspace_id;
            session.summary.updated_at_ms = now;
            self.heal_idle_managed_session(session);
            self.project_managed_summary(session)
        };
        self.upsert_override_from_summary(&summary);
        Ok(self.with_external_activity(summary))
    }

    /// Updates the session's runtime execution mode (`NativePty` vs `HeadlessRpc`).
    pub async fn set_mode(
        &self,
        session_id: &SessionId,
        mode: SessionRuntimeMode,
    ) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        session.summary.runtime_mode = Some(mode);
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        self.heal_idle_managed_session(session);
        Ok(self.project_managed_summary(session))
    }

    /// Appends a local informational Markdown turn directly into the session's live event stream.
    pub async fn append_local_notice(
        &self,
        session_id: &SessionId,
        markdown: String,
    ) -> Result<()> {
        let obs_payload = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
            session.summary.updated_at_ms = Utc::now().timestamp_millis();
            session.has_in_memory_turns = true;
            let pushed = session
                .event_log
                .push(
                    SessionEventKind::AssistantDone {
                        text: markdown,
                        stop_reason: Some("local_command".to_owned()),
                    },
                    None,
                )
                .into_iter()
                .collect::<Vec<_>>();
            self.heal_idle_managed_session(session);
            (self.project_managed_summary(session), pushed)
        };
        if let Some(obs) = self.turn_observer.read().ok().and_then(|g| g.clone()) {
            obs(obs_payload.0, obs_payload.1, true);
        }
        Ok(())
    }

    /// Clears a session's in-memory transcript, external resume cursor, and context occupancy.
    pub async fn clear_session_history(&self, session_id: &SessionId) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        if session.active_turn.is_some()
            || self.lookup_live_external_meta(&session.summary).is_some()
            || self.external_writer_active(&session.summary)
        {
            return Err(anyhow!("cannot clear history while a turn is running"));
        }
        session.event_log.events.clear();
        session.event_log.dedup_keys_current.clear();
        session.event_log.dedup_keys_prev.clear();
        session.summary.external_session_id = None;
        if session.summary.pty_terminal_id.is_none() {
            session.summary.pid = None;
            if session.summary.state == SessionState::Running {
                session.summary.state = SessionState::Idle;
            }
        }
        session.summary.context_used_tokens = 0;
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        session.history_loaded = true;
        session.has_in_memory_turns = false;
        session.persisted_events_pending = false;
        session.ctx_tracker.context_used_tokens = 0;
        session.sync_summary_ctx();
        Ok(self.project_managed_summary(session))
    }

    pub async fn set_model(
        &self,
        session_id: &SessionId,
        model: String,
        effort: Option<ThinkingEffort>,
    ) -> Result<SessionSummary> {
        let engine = {
            let guard = self.sessions.lock().await;
            guard
                .get(session_id)
                .map(|s| s.summary.engine)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?
        };
        let (normalized_model, extracted_effort) =
            normalize_session_model_and_effort(engine, &model, effort);
        let cached_desc = self
            .probe_cache
            .cached_model_descriptor(engine, &normalized_model)
            .await;
        let dyn_efforts = cached_desc
            .as_ref()
            .map(|d| d.supported_efforts.as_slice());

        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        let clamped = clamp_effort_for_model(
            session.summary.engine,
            &normalized_model,
            extracted_effort.or(session.summary.effort),
            dyn_efforts,
        );
        let ctx_window = cached_desc
            .as_ref()
            .map(|d| d.context_window)
            .filter(|&w| w > 0)
            .unwrap_or_else(|| infer_context_window(&normalized_model));
        session.summary.model = Some(normalized_model);
        session.summary.effort = clamped;
        session.ctx_tracker.set_window(ctx_window);
        session.sync_summary_ctx();
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        self.heal_idle_managed_session(session);
        Ok(self.project_managed_summary(session))
    }

    /// Detaches the UI tab from a session.
    /// **INVARIANT**: Closing a tab ONLY detaches UI — it NEVER kills or interrupts a running turn!
    pub async fn detach_ui(&self, session_id: &SessionId) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        self.heal_idle_managed_session(session);
        session.ui_attached = false;
        if session.active_turn.is_none()
            && self.lookup_live_external_meta(&session.summary).is_none()
            && session.summary.state == SessionState::Idle
        {
            session.summary.state = SessionState::Detached;
            session.event_log.push(
                SessionEventKind::StateChanged {
                    state: SessionState::Detached,
                },
                None,
            );
        }
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        Ok(self.project_managed_summary(session))
    }

    pub async fn reattach_ui(&self, session_id: &SessionId) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        self.heal_idle_managed_session(session);
        session.ui_attached = true;
        if session.summary.state == SessionState::Detached {
            session.summary.state = SessionState::Idle;
            session.event_log.push(
                SessionEventKind::StateChanged {
                    state: SessionState::Idle,
                },
                None,
            );
        }
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        Ok(self.project_managed_summary(session))
    }

    /// Kills any running turn and removes the session from memory (recording a tombstone if it was
    /// externally discovered or bound to an external on-disk session ID). Does NOT touch disk files.
    pub async fn delete(&self, session_id: &SessionId) -> Result<()> {
        let mut guard = self.sessions.lock().await;
        let mut session = guard
            .remove(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        let was_external = session.is_external_discovered || session_id.as_str().starts_with("ext:");
        if let Ok(mut ext_ids) = self.external_discovered_ids.write() {
            ext_ids.remove(session_id);
        }
        if let Ok(mut ov_map) = self.session_overrides.write() {
            ov_map.remove(session_id);
        }
        if let Ok(mut modes) = self.session_modes.write() {
            modes.remove(session_id);
        }
        if let Ok(mut dismissed) = self.dismissed_external_ids.write() {
            if was_external {
                dismissed.insert(session_id.clone());
            }
            if let Some(ext_id) = session
                .summary
                .external_session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                dismissed.insert(discovered_session_id_for_host(
                    &session.summary.host,
                    session.summary.engine,
                    ext_id,
                ));
            }
        }
        if let Ok(mut active_ui) = self.active_ui_session.write()
            && active_ui.as_ref() == Some(session_id)
        {
            *active_ui = None;
        }
        if let Some(active) = session.active_turn.take() {
            active.interrupted.store(true, Ordering::SeqCst);
            let _ = active.handle.kill();
        }
        Ok(())
    }

    /// Permanently deletes a single session's native on-disk artifact (local or remote SSH) using
    /// `delete_native_session_artifact`, then removes and tombstones the session in memory.
    /// If native disk deletion fails (unless `force_local_only == true`), returns an error without
    /// silently removing the session.
    pub async fn delete_permanent(
        &self,
        session_id: &SessionId,
        force_local_only: bool,
    ) -> Result<NativeDeleteOutcome> {
        let summary = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
            if !force_local_only && session.active_turn.is_none() {
                if self.codex_writer_active(&session.summary) {
                    return Err(anyhow!(
                        "Finish the running turn in Codex before deleting its history."
                    ));
                }
                if self.external_writer_active(&session.summary) {
                    return Err(anyhow!(
                        "Finish the running turn in {} before deleting its history.",
                        session.summary.engine.display_name()
                    ));
                }
            }
            if let Some(active) = session.active_turn.take() {
                active.interrupted.store(true, Ordering::SeqCst);
                let _ = active.handle.kill();
            }
            session.summary.clone()
        };

        let outcome = if force_local_only || summary.external_session_id.is_none() {
            NativeDeleteOutcome::default()
        } else {
            delete_native_session_artifact(&summary, &self.host_specs).await?
        };

        self.mark_tombstoned(session_id).await;
        let _ = self.delete(session_id).await;
        Ok(outcome)
    }
}
