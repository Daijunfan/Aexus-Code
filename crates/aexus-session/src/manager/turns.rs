use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use aexus_contract::{
    ContextChip, SessionEvent, SessionEventKind, SessionId, SessionState, SessionSummary,
};
use anyhow::{Result, anyhow};
use chrono::Utc;
use tokio::sync::{Mutex, broadcast, mpsc};

use crate::adapters::{AdapterEvent, TurnRequest, compose_prompt_with_chips};
use crate::discovery::clamp_effort_for_model;
use crate::discovery::local::{
    MAX_TITLE_CHARS, discovered_session_id_for_host, first_line_truncated,
};
use crate::usage::NormalizedUsage;

use super::event_log::estimate_events_tokens;
use super::{
    ActiveTurn, ManagedSession, STREAM_DELTA_BATCH_INTERVAL, STREAM_DELTA_MAX_BUFFER_BYTES,
    SessionManager, TurnObserver,
};

impl SessionManager {
    async fn needs_external_history_load(&self, session_id: &SessionId) -> bool {
        let guard = self.sessions.lock().await;
        guard.get(session_id).is_some_and(|s| {
            s.can_load_external_history()
                && (!s.history_loaded
                    || self.should_refresh_running_external_history(session_id, &s.summary))
        })
    }

    pub async fn history(
        &self,
        session_id: &SessionId,
        since_seq: Option<u64>,
        limit: Option<usize>,
    ) -> Result<Vec<SessionEvent>> {
        self.ensure_persisted_events_loaded(session_id).await;
        if self.needs_external_history_load(session_id).await {
            let _ = self
                .ensure_history_loaded(session_id)
                .await
                .map_err(|e| anyhow!("{e}"))?;
        }
        let guard = self.sessions.lock().await;
        let session = guard
            .get(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        Ok(session.event_log.replay(since_seq, limit))
    }

    pub async fn stream(
        &self,
        session_id: &SessionId,
        since_seq: Option<u64>,
    ) -> Result<(Vec<SessionEvent>, broadcast::Receiver<SessionEvent>)> {
        self.ensure_persisted_events_loaded(session_id).await;
        if self.needs_external_history_load(session_id).await {
            let _ = self.ensure_history_loaded(session_id).await;
        }
        let guard = self.sessions.lock().await;
        let session = guard
            .get(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        Ok(session.event_log.subscribe(since_seq))
    }

    /// Sends a user prompt (combining any pending attached chips + `chips`) and starts a turn.
    pub async fn send(
        &self,
        session_id: &SessionId,
        text: String,
        mut chips: Vec<ContextChip>,
    ) -> Result<SessionSummary> {
        self.ensure_persisted_events_loaded(session_id).await;
        if self.needs_external_history_load(session_id).await {
            let _ = self.ensure_history_loaded(session_id).await;
        }
        let pre_model_lookup = {
            let guard = self.sessions.lock().await;
            guard
                .get(session_id)
                .map(|s| (s.summary.engine, s.summary.model.clone()))
        };
        let cached_desc = match pre_model_lookup {
            Some((eng, Some(ref m))) => self.probe_cache.cached_model_descriptor(eng, m).await,
            _ => None,
        };
        let dyn_efforts = cached_desc
            .as_ref()
            .map(|d| d.supported_efforts.as_slice());

        let (turn_req, initial_events, initial_summary) = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
            if session.active_turn.is_some() {
                return Err(anyhow!(
                    "session {session_id} already has a running turn; use steer or interrupt first"
                ));
            }
            if self.codex_writer_active(&session.summary) {
                return Err(anyhow!("This session is already running in another Codex client."));
            }
            if self.lookup_live_external_meta(&session.summary).is_some()
                || self.external_writer_active(&session.summary)
            {
                return Err(anyhow!(
                    "This session is already running in another {} client.",
                    session.summary.engine.display_name()
                ));
            }

            if let Some(ref model_id) = session.summary.model {
                session.summary.effort = clamp_effort_for_model(
                    session.summary.engine,
                    model_id,
                    session.summary.effort,
                    dyn_efforts,
                );
            }

            let mut combined_chips = std::mem::take(&mut session.summary.context_chips);
            combined_chips.append(&mut chips);

            let now = Utc::now().timestamp_millis();
            session.has_in_memory_turns = true;
            if session.summary.custom_title.is_none()
                && session.summary.title
                    == format!("{} Session", session.summary.engine.display_name())
            {
                let auto_title = first_line_truncated(&text, MAX_TITLE_CHARS);
                if !auto_title.is_empty() {
                    session.summary.title = auto_title.clone();
                    session.summary.original_title = Some(auto_title);
                }
            }
            session.summary.state = SessionState::Running;
            session.summary.updated_at_ms = now;
            session.summary.last_activity_at_ms = Some(now);

            let mut pushed = Vec::with_capacity(2);
            if let Some(ev1) = session.event_log.push(
                SessionEventKind::UserMessage {
                    text: text.clone(),
                    chips: combined_chips.clone(),
                },
                None,
            ) {
                pushed.push(ev1);
            }
            if let Some(ev2) = session.event_log.push(
                SessionEventKind::StateChanged {
                    state: SessionState::Running,
                },
                None,
            ) {
                pushed.push(ev2);
            }

            (
                TurnRequest {
                    session_id: session_id.clone(),
                    engine: session.summary.engine,
                    external_session_id: session.summary.external_session_id.clone(),
                    host: session.summary.host.clone(),
                    cwd: session.summary.cwd.clone(),
                    prompt: text,
                    chips: combined_chips,
                    model: session.summary.model.clone(),
                    effort: session.summary.effort,
                    execution_mode: self.session_mode(session_id),
                    binary_override: None,
                },
                pushed,
                session.summary.clone(),
            )
        };

        let observer_opt = self.turn_observer.read().ok().and_then(|g| g.clone());
        if let Some(ref obs) = observer_opt {
            obs(initial_summary, initial_events, true);
        }

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<AdapterEvent>();
        let handle = match self.runtime.start_turn(turn_req, ev_tx).await {
            Ok(h) => h,
            Err(err) => {
                let mut err_payload = None;
                {
                    let mut guard = self.sessions.lock().await;
                    if let Some(session) = guard.get_mut(session_id) {
                        session.summary.state = SessionState::Error;
                        let mut err_events = Vec::with_capacity(2);
                        if let Some(e1) = session.event_log.push(
                            SessionEventKind::Error {
                                message: err.to_string(),
                            },
                            None,
                        ) {
                            err_events.push(e1);
                        }
                        if let Some(e2) = session.event_log.push(
                            SessionEventKind::StateChanged {
                                state: SessionState::Error,
                            },
                            None,
                        ) {
                            err_events.push(e2);
                        }
                        err_payload = Some((session.summary.clone(), err_events));
                    }
                }
                if let (Some(obs), Some((sum, evs))) = (&observer_opt, err_payload) {
                    obs(sum, evs, true);
                }
                return Err(err);
            }
        };

        let interrupted = Arc::new(AtomicBool::new(false));
        let summary = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session removed: {session_id}"))?;
            session.active_turn = Some(ActiveTurn {
                handle,
                interrupted: Arc::clone(&interrupted),
            });
            session.summary.clone()
        };

        let sessions = Arc::clone(&self.sessions);
        let ext_discovered_ids = Arc::clone(&self.external_discovered_ids);
        let session_overrides = Arc::clone(&self.session_overrides);
        let sid = session_id.clone();
        let pump_observer = observer_opt;
        tokio::spawn(async move {
            let mut terminal_state = SessionState::Idle;
            let mut done_emitted = false;
            let mut saw_explicit_usage = false;
            let mut pending_delta: Option<(bool, String)> = None;
            let mut flush_deadline: Option<tokio::time::Instant> = None;

            let flush_delta = |session: &mut ManagedSession,
                               pending: &mut Option<(bool, String)>,
                               out_events: &mut Vec<SessionEvent>| {
                if let Some((is_thinking, text)) = pending.take()
                    && !text.is_empty()
                    && let Some(ev) = session.event_log.push(
                        SessionEventKind::AssistantDelta { text, is_thinking },
                        None,
                    )
                {
                    out_events.push(ev);
                }
            };

            loop {
                let maybe_ev = if let Some(deadline) = flush_deadline {
                    tokio::select! {
                        biased;
                        recv_res = ev_rx.recv() => Some(recv_res),
                        _ = tokio::time::sleep_until(deadline) => None,
                    }
                } else {
                    Some(ev_rx.recv().await)
                };

                match maybe_ev {
                    None => {
                        flush_deadline = None;
                        if !flush_pending_delta_and_notify(
                            &sessions,
                            &sid,
                            &mut pending_delta,
                            &pump_observer,
                        )
                        .await
                        {
                            break;
                        }
                    }
                    Some(None) => break,
                    Some(Some(first_ev)) => {
                        let mut queued = Vec::with_capacity(8);
                        queued.push(first_ev);
                        while queued.len() < 128 {
                            match ev_rx.try_recv() {
                                Ok(next_ev) => queued.push(next_ev),
                                Err(_) => break,
                            }
                        }

                        let has_boundary = queued.iter().any(|ev| {
                            !matches!(
                                ev,
                                AdapterEvent::Session(SessionEventKind::AssistantDelta { .. })
                            )
                        });

                        if !has_boundary {
                            let mut need_immediate_flush = false;
                            for ev in queued {
                                if let AdapterEvent::Session(SessionEventKind::AssistantDelta {
                                    text,
                                    is_thinking,
                                }) = ev
                                {
                                    if text.is_empty() {
                                        continue;
                                    }
                                    match &mut pending_delta {
                                        Some((prev_thinking, buf))
                                            if *prev_thinking == is_thinking =>
                                        {
                                            buf.push_str(&text);
                                            if buf.len() >= STREAM_DELTA_MAX_BUFFER_BYTES {
                                                need_immediate_flush = true;
                                            }
                                        }
                                        Some(_) => {
                                            let _ = flush_pending_delta_and_notify(
                                                &sessions,
                                                &sid,
                                                &mut pending_delta,
                                                &pump_observer,
                                            )
                                            .await;
                                            need_immediate_flush =
                                                text.len() >= STREAM_DELTA_MAX_BUFFER_BYTES;
                                            pending_delta = Some((is_thinking, text));
                                        }
                                        None => {
                                            need_immediate_flush =
                                                text.len() >= STREAM_DELTA_MAX_BUFFER_BYTES;
                                            pending_delta = Some((is_thinking, text));
                                        }
                                    }
                                }
                            }

                            if need_immediate_flush {
                                flush_deadline = None;
                                if !flush_pending_delta_and_notify(
                                    &sessions,
                                    &sid,
                                    &mut pending_delta,
                                    &pump_observer,
                                )
                                .await
                                {
                                    break;
                                }
                            } else if pending_delta.is_some() && flush_deadline.is_none() {
                                flush_deadline = Some(
                                    tokio::time::Instant::now() + STREAM_DELTA_BATCH_INTERVAL,
                                );
                            }
                            continue;
                        }

                        let mut obs_commit = None;
                        let mut summary_mutated = false;
                        let mut bound_ext_to_dedup: Option<String> = None;
                        {
                            let mut guard = sessions.lock().await;
                            let Some(session) = guard.get_mut(&sid) else {
                                break;
                            };
                            let now = Utc::now().timestamp_millis();
                            session.summary.updated_at_ms = now;
                            session.summary.last_activity_at_ms = Some(now);
                            let mut emitted = Vec::with_capacity(queued.len() + 1);

                            for adapter_ev in queued {
                                match adapter_ev {
                                    AdapterEvent::Session(SessionEventKind::AssistantDelta {
                                        text,
                                        is_thinking,
                                    }) => {
                                        if text.is_empty() {
                                            continue;
                                        }
                                        match &mut pending_delta {
                                            Some((prev, buf)) if *prev == is_thinking => {
                                                buf.push_str(&text);
                                            }
                                            Some(_) => {
                                                flush_delta(
                                                    session,
                                                    &mut pending_delta,
                                                    &mut emitted,
                                                );
                                                pending_delta = Some((is_thinking, text));
                                            }
                                            None => {
                                                pending_delta = Some((is_thinking, text));
                                            }
                                        }
                                    }
                                    AdapterEvent::ExternalSessionId(ext_id) => {
                                        if session.summary.external_session_id.as_ref()
                                            != Some(&ext_id)
                                        {
                                            session.summary.external_session_id =
                                                Some(ext_id.clone());
                                            summary_mutated = true;
                                        }
                                        bound_ext_to_dedup = Some(ext_id);
                                    }
                                    AdapterEvent::Session(kind) => {
                                        flush_delta(session, &mut pending_delta, &mut emitted);
                                        flush_deadline = None;

                                        match &kind {
                                            SessionEventKind::AssistantDone { .. } => {
                                                done_emitted = true;
                                                terminal_state = if session.ui_attached {
                                                    SessionState::Idle
                                                } else {
                                                    SessionState::Detached
                                                };
                                                summary_mutated = true;
                                            }
                                            SessionEventKind::Error { .. } => {
                                                if interrupted.load(Ordering::SeqCst) {
                                                    terminal_state = if session.ui_attached {
                                                        SessionState::Idle
                                                    } else {
                                                        SessionState::Detached
                                                    };
                                                    continue;
                                                }
                                                terminal_state = SessionState::Error;
                                                summary_mutated = true;
                                            }
                                            SessionEventKind::UsageUpdate {
                                                non_cached_input_tokens,
                                                cache_read_tokens,
                                                cache_write_tokens,
                                                output_tokens,
                                                total_tokens,
                                                context_window_tokens,
                                            } => {
                                                session.ctx_tracker.record_step(NormalizedUsage {
                                                    non_cached_input_tokens:
                                                        *non_cached_input_tokens,
                                                    cache_read_tokens: *cache_read_tokens,
                                                    cache_write_tokens: *cache_write_tokens,
                                                    output_tokens: *output_tokens,
                                                    total_tokens: *total_tokens,
                                                    context_window_tokens: *context_window_tokens,
                                                });
                                                if session.ctx_tracker.context_used_tokens > 0 {
                                                    saw_explicit_usage = true;
                                                }
                                                session.sync_summary_ctx();
                                                summary_mutated = true;
                                            }
                                            _ => {}
                                        }

                                        if let Some(ev) = session.event_log.push(kind, None) {
                                            emitted.push(ev);
                                        }
                                    }
                                }
                            }

                            if pending_delta.is_none() {
                                flush_deadline = None;
                            } else if flush_deadline.is_none() {
                                flush_deadline = Some(
                                    tokio::time::Instant::now() + STREAM_DELTA_BATCH_INTERVAL,
                                );
                            }

                            if !emitted.is_empty() || summary_mutated {
                                obs_commit = Some((session.summary.clone(), emitted));
                            }

                            if let Some(ext_id) = bound_ext_to_dedup {
                                let (host, engine) = {
                                    let s = guard.get(&sid).expect("session exists");
                                    (s.summary.host.clone(), s.summary.engine)
                                };
                                let discovered_id =
                                    discovered_session_id_for_host(&host, engine, &ext_id);
                                if discovered_id != sid
                                    && guard.get(&discovered_id).is_some_and(|s| {
                                        s.is_external_discovered
                                            && s.active_turn.is_none()
                                            && !s.ui_attached
                                    })
                                    && let Some(discovered) = guard.remove(&discovered_id)
                                    && let Some(managed) = guard.get_mut(&sid)
                                {
                                    if managed.external_source_path.is_none() {
                                        managed.external_source_path =
                                            discovered.external_source_path;
                                    }
                                    if managed.summary.source_path.is_none() {
                                        managed.summary.source_path =
                                            discovered.summary.source_path;
                                        summary_mutated = true;
                                    }
                                    if managed.summary.workspace_id.is_none()
                                        && discovered.summary.workspace_id.is_some()
                                    {
                                        managed.summary.workspace_id =
                                            discovered.summary.workspace_id;
                                        summary_mutated = true;
                                    }
                                    if discovered.summary.pinned && !managed.summary.pinned {
                                        managed.summary.pinned = true;
                                        summary_mutated = true;
                                    }
                                    if managed.summary.custom_title.is_none()
                                        && let Some(custom) = discovered
                                            .summary
                                            .custom_title
                                            .as_deref()
                                            .map(str::trim)
                                            .filter(|t| !t.is_empty())
                                    {
                                        managed.summary.custom_title = Some(custom.to_owned());
                                        managed.summary.title = custom.to_owned();
                                        summary_mutated = true;
                                    }
                                    if let Some(orig) = discovered
                                        .summary
                                        .original_title
                                        .as_deref()
                                        .map(str::trim)
                                        .filter(|t| {
                                            !t.is_empty()
                                                && !super::is_generic_session_title(engine, t)
                                        })
                                    {
                                        let managed_orig_generic = managed
                                            .summary
                                            .original_title
                                            .as_deref()
                                            .is_none_or(|cur| {
                                                super::is_generic_session_title(engine, cur)
                                            });
                                        if managed_orig_generic {
                                            managed.summary.original_title = Some(orig.to_owned());
                                            summary_mutated = true;
                                        }
                                        if managed.summary.custom_title.is_none()
                                            && super::is_generic_session_title(
                                                engine,
                                                &managed.summary.title,
                                            )
                                        {
                                            managed.summary.title = orig.to_owned();
                                            summary_mutated = true;
                                        }
                                    }
                                    let home_cwd = crate::discovery::local::default_home_cwd();
                                    if super::discovery_sync::should_upgrade_cwd(
                                        &managed.summary.cwd,
                                        &discovered.summary.cwd,
                                        &home_cwd,
                                    ) {
                                        managed.summary.cwd =
                                            discovered.summary.cwd.trim().to_owned();
                                        summary_mutated = true;
                                    }
                                    ext_discovered_ids
                                        .write()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .remove(&discovered_id);
                                    {
                                        let ext_for_ov =
                                            managed.summary.external_session_id.clone();
                                        let mut ov_guard = session_overrides
                                            .write()
                                            .unwrap_or_else(|e| e.into_inner());
                                        if let Some(mut disc_ov) = ov_guard.remove(&discovered_id) {
                                            ov_guard
                                                .entry(sid.clone())
                                                .and_modify(|existing_ov| {
                                                    if existing_ov.custom_title.is_none() {
                                                        existing_ov.custom_title =
                                                            disc_ov.custom_title.take();
                                                    }
                                                    if existing_ov.workspace_id.is_none() {
                                                        existing_ov.workspace_id =
                                                            disc_ov.workspace_id.take();
                                                    }
                                                    if disc_ov.pinned {
                                                        existing_ov.pinned = true;
                                                    }
                                                    if existing_ov.external_session_id.is_none() {
                                                        existing_ov.external_session_id =
                                                            ext_for_ov.clone();
                                                    }
                                                })
                                                .or_insert_with(|| {
                                                    disc_ov.session_id = sid.clone();
                                                    disc_ov.external_session_id = ext_for_ov;
                                                    disc_ov
                                                });
                                        }
                                    }
                                    if let Some((_, ref evs)) = obs_commit {
                                        obs_commit = Some((managed.summary.clone(), evs.clone()));
                                    } else if summary_mutated {
                                        obs_commit = Some((managed.summary.clone(), Vec::new()));
                                    }
                                }
                                if let Some(managed) = guard.get(&sid) {
                                    let mut ov_guard = session_overrides
                                        .write()
                                        .unwrap_or_else(|e| e.into_inner());
                                    if let Some(ov) = ov_guard.get_mut(&sid) {
                                        ov.external_session_id =
                                            managed.summary.external_session_id.clone();
                                    }
                                }
                            }
                        }

                        if let (Some(obs), Some((sum, evs))) = (&pump_observer, obs_commit) {
                            obs(sum, evs, summary_mutated);
                        }
                    }
                }
            }

            let mut final_obs = None;
            {
                let mut guard = sessions.lock().await;
                if let Some(session) = guard.get_mut(&sid) {
                    let mut final_events = Vec::new();
                    flush_delta(session, &mut pending_delta, &mut final_events);

                    let is_current_turn = session
                        .active_turn
                        .as_ref()
                        .is_some_and(|a| Arc::ptr_eq(&a.interrupted, &interrupted));
                    if is_current_turn {
                        session.active_turn = None;
                        if session.summary.pty_terminal_id.is_none() {
                            session.summary.pid = None;
                        }
                    }
                    if is_current_turn && interrupted.load(Ordering::SeqCst) {
                        if !done_emitted
                            && let Some(ev) = session.event_log.push(
                                SessionEventKind::AssistantDone {
                                    text: String::new(),
                                    stop_reason: Some("interrupted".to_owned()),
                                },
                                None,
                            )
                        {
                            final_events.push(ev);
                        }
                        terminal_state = if session.ui_attached {
                            SessionState::Idle
                        } else {
                            SessionState::Detached
                        };
                    }
                    if is_current_turn && session.summary.state == SessionState::Running {
                        session.summary.state = terminal_state;
                        if let Some(ev) = session.event_log.push(
                            SessionEventKind::StateChanged {
                                state: terminal_state,
                            },
                            None,
                        ) {
                            final_events.push(ev);
                        }
                    }
                    if !saw_explicit_usage || session.ctx_tracker.context_used_tokens == 0 {
                        let estimated = estimate_events_tokens(&session.event_log.events);
                        if estimated > 0 {
                            session.ctx_tracker.context_used_tokens =
                                session.ctx_tracker.context_used_tokens.max(estimated);
                            session.sync_summary_ctx();
                        }
                    }
                    session.turn_done_notify.notify_waiters();
                    final_obs = Some((session.summary.clone(), final_events));
                }
            }
            if let (Some(obs), Some((sum, evs))) = (&pump_observer, final_obs) {
                obs(sum, evs, true);
            }
        });

        Ok(summary)
    }

    /// 2-phase steering (native in-place steer for `pi`, interrupt+resume fallback otherwise).
    pub async fn steer(&self, session_id: &SessionId, text: String) -> Result<SessionSummary> {
        enum SteerAction {
            Idle,
            NativeDone(Box<SessionSummary>, Vec<SessionEvent>),
            FallbackWait,
        }

        let turn_notify = {
            let guard = self.sessions.lock().await;
            guard
                .get(session_id)
                .map(|s| Arc::clone(&s.turn_done_notify))
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?
        };
        // Register the Notified waiter BEFORE interrupting or releasing sessions lock so
        // Notify::notify_waiters() can never fire between interrupt() and .await.
        let mut notified = Box::pin(turn_notify.notified());
        notified.as_mut().enable();

        let action = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?;

            if let Some(ref active) = session.active_turn {
                if active.handle.supports_native_steer {
                    let combined_chips = std::mem::take(&mut session.summary.context_chips);
                    let wire_prompt = compose_prompt_with_chips(&text, &combined_chips);
                    if let Err(err) = active.handle.steer(wire_prompt) {
                        session.summary.context_chips = combined_chips;
                        return Err(err);
                    }
                    let mut pushed = Vec::with_capacity(1);
                    if let Some(ev) = session.event_log.push(
                        SessionEventKind::UserMessage {
                            text: text.clone(),
                            chips: combined_chips,
                        },
                        None,
                    ) {
                        pushed.push(ev);
                    }
                    let now = Utc::now().timestamp_millis();
                    session.summary.updated_at_ms = now;
                    session.summary.last_activity_at_ms = Some(now);
                    SteerAction::NativeDone(Box::new(session.summary.clone()), pushed)
                } else {
                    active.interrupted.store(true, Ordering::SeqCst);
                    let _ = active.handle.interrupt();
                    SteerAction::FallbackWait
                }
            } else {
                SteerAction::Idle
            }
        };

        match action {
            SteerAction::NativeDone(summary, pushed) => {
                drop(notified);
                drop(turn_notify);
                let summary = *summary;
                if let Some(obs) = self.turn_observer.read().ok().and_then(|g| g.clone()) {
                    obs(summary.clone(), pushed, true);
                }
                Ok(summary)
            }
            SteerAction::Idle => {
                drop(notified);
                drop(turn_notify);
                self.send(session_id, text, Vec::new()).await
            }
            SteerAction::FallbackWait => {
                let _ = tokio::time::timeout(Duration::from_secs(3), &mut notified).await;
                drop(notified);
                drop(turn_notify);
                {
                    let mut guard = self.sessions.lock().await;
                    if let Some(session) = guard.get_mut(session_id) {
                        session.active_turn = None;
                    }
                }
                self.send(session_id, text, Vec::new()).await
            }
        }
    }

    /// Soft-interrupts a running turn while preserving `external_session_id`.
    pub async fn interrupt(&self, session_id: &SessionId) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        if let Some(ref active) = session.active_turn {
            active.interrupted.store(true, Ordering::SeqCst);
            let _ = active.handle.interrupt();
        }
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        Ok(self.project_managed_summary(session))
    }

    /// Hard-kills the active turn's process group cleanly.
    pub async fn kill(&self, session_id: &SessionId) -> Result<SessionSummary> {
        let (summary, pushed_events) = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
            if let Some(active) = session.active_turn.take() {
                active.interrupted.store(true, Ordering::SeqCst);
                let _ = active.handle.kill();
            }
            if session.summary.pty_terminal_id.is_none() {
                session.summary.pid = None;
            }
            let next_state = if session.ui_attached {
                SessionState::Idle
            } else {
                SessionState::Detached
            };
            session.summary.state = next_state;
            let pushed: Vec<SessionEvent> = session
                .event_log
                .push(SessionEventKind::StateChanged { state: next_state }, None)
                .into_iter()
                .collect();
            session.summary.updated_at_ms = Utc::now().timestamp_millis();
            session.turn_done_notify.notify_waiters();
            (self.project_managed_summary(session), pushed)
        };
        if let Some(obs) = self.turn_observer.read().ok().and_then(|g| g.clone()) {
            obs(summary.clone(), pushed_events, true);
        }
        Ok(self.with_external_activity(summary))
    }
}

async fn flush_pending_delta_and_notify(
    sessions: &Arc<Mutex<HashMap<SessionId, ManagedSession>>>,
    sid: &SessionId,
    pending_delta: &mut Option<(bool, String)>,
    observer: &Option<TurnObserver>,
) -> bool {
    let mut obs_batch = None;
    {
        let mut guard = sessions.lock().await;
        let Some(session) = guard.get_mut(sid) else {
            return false;
        };
        let now = Utc::now().timestamp_millis();
        session.summary.updated_at_ms = now;
        session.summary.last_activity_at_ms = Some(now);
        if let Some((is_thinking, text)) = pending_delta.take()
            && !text.is_empty()
            && let Some(ev) = session.event_log.push(
                SessionEventKind::AssistantDelta { text, is_thinking },
                None,
            )
        {
            obs_batch = Some((session.summary.clone(), vec![ev]));
        }
    }
    if let (Some(obs), Some((sum, evs))) = (observer, obs_batch) {
        obs(sum, evs, false);
    }
    true
}
