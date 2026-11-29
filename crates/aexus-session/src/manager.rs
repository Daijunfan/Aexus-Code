use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, RwLock as StdRwLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use aexus_contract::{
    ContextChip, EngineKind, HostId, SessionEvent, SessionEventKind, SessionId, SessionState,
    SessionSummary, ThinkingEffort,
};
use anyhow::{Result, anyhow};
use chrono::Utc;
use thiserror::Error;
use tokio::sync::{Mutex, Notify, broadcast, mpsc};

use crate::adapters::{AdapterEvent, EngineRuntime, NativeCliRuntime, TurnHandle, TurnRequest};
use crate::discovery::{EngineProbeCache, clamp_effort_for_model, infer_context_window};
use crate::local_discovery::{
    DiscoveredSession, HistoryRole, discover_all_local_sessions, discovered_session_id,
    load_discovered_history,
};
use crate::markdown::{IncrementalMarkdownProjector, MarkdownBlock};
use crate::usage::{NormalizedUsage, SingleTurnContextTracker};

const EVENT_BROADCAST_CAPACITY: usize = 512;

/// Typed errors for session lookup and on-disk history loading.
#[derive(Debug, Error)]
pub enum SessionError {
    #[error("session not found: {0}")]
    NotFound(SessionId),
    #[error("failed to load session history: {0}")]
    HistoryLoad(String),
}

/// Ordered, deduplicated per-session event log with broadcast support for GUI + CLI `session stream`.
pub struct SessionEventLog {
    session_id: SessionId,
    next_seq: u64,
    events: Vec<SessionEvent>,
    dedup_keys: HashSet<String>,
    tx: broadcast::Sender<SessionEvent>,
}

impl SessionEventLog {
    pub fn new(session_id: SessionId) -> Self {
        let (tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        Self {
            session_id,
            next_seq: 1,
            events: Vec::new(),
            dedup_keys: HashSet::new(),
            tx,
        }
    }

    /// Appends an event with a strictly monotonic `seq`. If `dedup_key` was already recorded,
    /// the event is ignored and `None` is returned.
    pub fn push(&mut self, kind: SessionEventKind, dedup_key: Option<&str>) -> Option<SessionEvent> {
        self.push_with_timestamp(kind, Utc::now().timestamp_millis(), dedup_key)
    }

    /// Appends an event with an explicit timestamp (used when hydrating historical transcripts).
    pub fn push_with_timestamp(
        &mut self,
        kind: SessionEventKind,
        timestamp_ms: i64,
        dedup_key: Option<&str>,
    ) -> Option<SessionEvent> {
        if let Some(key) = dedup_key
            && !self.dedup_keys.insert(key.to_owned())
        {
            return None;
        }
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        let ev = SessionEvent {
            seq,
            session_id: self.session_id.clone(),
            timestamp_ms,
            kind,
        };
        self.events.push(ev.clone());
        let _ = self.tx.send(ev.clone());
        Some(ev)
    }

    /// Replays events strictly after `since_seq` (or all events if `None`), capped by `limit`.
    pub fn replay(&self, since_seq: Option<u64>, limit: Option<usize>) -> Vec<SessionEvent> {
        let floor = since_seq.unwrap_or(0);
        let iter = self.events.iter().filter(|e| e.seq > floor).cloned();
        match limit {
            Some(n) => iter.take(n).collect(),
            None => iter.collect(),
        }
    }

    /// Subscribes to live events while atomically snapshotting the backlog strictly after `since_seq`.
    pub fn subscribe(
        &self,
        since_seq: Option<u64>,
    ) -> (Vec<SessionEvent>, broadcast::Receiver<SessionEvent>) {
        let rx = self.tx.subscribe();
        let backlog = self.replay(since_seq, None);
        (backlog, rx)
    }

    pub fn last_seq(&self) -> u64 {
        self.next_seq.saturating_sub(1)
    }
}

struct ActiveTurn {
    handle: TurnHandle,
    interrupted: Arc<AtomicBool>,
}

struct ManagedSession {
    summary: SessionSummary,
    ui_attached: bool,
    ctx_tracker: SingleTurnContextTracker,
    event_log: SessionEventLog,
    markdown: IncrementalMarkdownProjector,
    active_turn: Option<ActiveTurn>,
    turn_done_notify: Arc<Notify>,
    external_source_path: Option<PathBuf>,
    is_external_discovered: bool,
    history_loaded: bool,
}

impl ManagedSession {
    fn sync_summary_ctx(&mut self) {
        self.summary.context_used_tokens = self.ctx_tracker.context_used_tokens;
        self.summary.context_window_tokens = self.ctx_tracker.context_window_tokens;
    }
}

/// Request parameters for creating a new session.
#[derive(Debug, Clone)]
pub struct CreateSessionParams {
    pub engine: EngineKind,
    pub model: Option<String>,
    pub effort: Option<ThinkingEffort>,
    pub host: HostId,
    pub cwd: String,
    pub title: Option<String>,
}

/// Native Rust session manager coordinating all 8 BYO-CLI engines, ordered event logs,
/// single-turn CTX occupancy, incremental Markdown projection, 2-phase steering, and UI detach safety.
pub struct SessionManager {
    sessions: Arc<Mutex<HashMap<SessionId, ManagedSession>>>,
    external_discovered_ids: Arc<StdRwLock<HashSet<SessionId>>>,
    runtime: Arc<dyn EngineRuntime>,
    probe_cache: Arc<EngineProbeCache>,
}

impl Default for SessionManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionManager {
    pub fn new() -> Self {
        Self::with_runtime(Arc::new(NativeCliRuntime), Arc::new(EngineProbeCache::new()))
    }

    pub fn with_runtime(
        runtime: Arc<dyn EngineRuntime>,
        probe_cache: Arc<EngineProbeCache>,
    ) -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            external_discovered_ids: Arc::new(StdRwLock::new(HashSet::new())),
            runtime,
            probe_cache,
        }
    }

    /// Returns `true` if `id` was discovered from a local CLI engine's on-disk store.
    pub fn is_external_discovered(&self, id: &SessionId) -> bool {
        self.external_discovered_ids
            .read()
            .map(|g| g.contains(id))
            .unwrap_or(false)
    }

    /// Scans all 8 local CLI engines on a blocking worker thread and merges discovered
    /// external sessions into `self.sessions` while preserving live turns and pinned state.
    pub async fn discover_local_sessions(&self, project_cwd: Option<&str>) -> usize {
        let cwd_owned = project_cwd.map(ToOwned::to_owned);
        let discovered = tokio::task::spawn_blocking(move || {
            discover_all_local_sessions(cwd_owned.as_deref())
        })
        .await
        .unwrap_or_default();

        self.merge_discovered_sessions(discovered).await
    }

    /// Merges a batch of `DiscoveredSession` records into the manager, preserving existing
    /// in-memory turns, pinned state, and loaded histories.
    pub async fn merge_discovered_sessions(&self, discovered: Vec<DiscoveredSession>) -> usize {
        let count = discovered.len();
        if count == 0 {
            return 0;
        }

        let mut guard = self.sessions.lock().await;
        let mut ext_ids = self.external_discovered_ids.write().unwrap();

        for item in discovered {
            let deterministic_id =
                discovered_session_id(item.engine, &item.external_session_id);

            let existing_key = if guard.contains_key(&deterministic_id) {
                Some(deterministic_id.clone())
            } else {
                guard.iter().find_map(|(sid, managed)| {
                    if managed.summary.engine == item.engine
                        && managed.summary.external_session_id.as_deref()
                            == Some(item.external_session_id.as_str())
                    {
                        Some(sid.clone())
                    } else {
                        None
                    }
                })
            };

            if let Some(key) = existing_key {
                if let Some(existing) = guard.get_mut(&key) {
                    if existing.external_source_path.is_none() {
                        existing.external_source_path = item.source_path;
                    }
                    if item.updated_at_ms > existing.summary.updated_at_ms {
                        existing.summary.updated_at_ms = item.updated_at_ms;
                    }
                    if existing.summary.cwd.trim().is_empty() && !item.cwd.trim().is_empty() {
                        existing.summary.cwd = item.cwd;
                    }
                }
            } else {
                let summary = SessionSummary {
                    id: deterministic_id.clone(),
                    title: item.title,
                    engine: item.engine,
                    model: None,
                    effort: None,
                    host: HostId::local(),
                    cwd: item.cwd,
                    state: SessionState::Idle,
                    pinned: false,
                    context_used_tokens: 0,
                    context_window_tokens: 200_000,
                    external_session_id: Some(item.external_session_id),
                    updated_at_ms: item.updated_at_ms,
                    context_chips: Vec::new(),
                };
                let managed = ManagedSession {
                    summary,
                    ui_attached: false,
                    ctx_tracker: SingleTurnContextTracker::new(200_000),
                    event_log: SessionEventLog::new(deterministic_id.clone()),
                    markdown: IncrementalMarkdownProjector::new(),
                    active_turn: None,
                    turn_done_notify: Arc::new(Notify::new()),
                    external_source_path: item.source_path,
                    is_external_discovered: true,
                    history_loaded: false,
                };
                guard.insert(deterministic_id.clone(), managed);
                ext_ids.insert(deterministic_id);
            }
        }

        count
    }

    /// Lazily loads on-disk transcript history for a discovered external session on
    /// `spawn_blocking`, populates its `event_log` and `markdown` blocks, and returns
    /// the chronological events.
    pub async fn ensure_history_loaded(
        &self,
        id: &SessionId,
    ) -> std::result::Result<Vec<SessionEvent>, SessionError> {
        let load_target = {
            let guard = self.sessions.lock().await;
            let session = guard
                .get(id)
                .ok_or_else(|| SessionError::NotFound(id.clone()))?;
            if !session.is_external_discovered || session.history_loaded {
                return Ok(session.event_log.replay(None, None));
            }
            (
                session.summary.engine,
                session
                    .summary
                    .external_session_id
                    .clone()
                    .unwrap_or_else(|| id.as_str().to_owned()),
                session.external_source_path.clone(),
            )
        };

        let (engine, ext_id, source_path) = load_target;
        let parsed = tokio::task::spawn_blocking(move || {
            load_discovered_history(engine, &ext_id, source_path.as_deref())
        })
        .await
        .map_err(|e| SessionError::HistoryLoad(e.to_string()))?
        .map_err(|e| SessionError::HistoryLoad(e.to_string()))?;

        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(id)
            .ok_or_else(|| SessionError::NotFound(id.clone()))?;

        if !session.history_loaded {
            let mut last_assistant_text: Option<String> = None;
            for (idx, msg) in parsed.into_iter().enumerate() {
                let dedup = msg
                    .id
                    .as_deref()
                    .map(|mid| format!("ext-hist:{mid}"))
                    .unwrap_or_else(|| format!("ext-hist-idx:{idx}"));
                match msg.role {
                    HistoryRole::User => {
                        session.event_log.push_with_timestamp(
                            SessionEventKind::UserMessage {
                                text: msg.text,
                                chips: Vec::new(),
                            },
                            msg.timestamp_ms,
                            Some(&dedup),
                        );
                    }
                    HistoryRole::Assistant => {
                        last_assistant_text = Some(msg.text.clone());
                        session.event_log.push_with_timestamp(
                            SessionEventKind::AssistantDone {
                                text: msg.text,
                                stop_reason: Some("end_turn".to_owned()),
                            },
                            msg.timestamp_ms,
                            Some(&dedup),
                        );
                    }
                }
            }
            if let Some(latest_md) = last_assistant_text {
                session.markdown.reset();
                session.markdown.push_delta(&latest_md);
                session.markdown.finalize();
            }
            session.history_loaded = true;
        }

        Ok(session.event_log.replay(None, None))
    }

    pub fn probe_cache(&self) -> &Arc<EngineProbeCache> {
        &self.probe_cache
    }

    /// Creates a new session with clamped effort and inferred context window.
    pub async fn create(&self, params: CreateSessionParams) -> SessionSummary {
        let id = SessionId::generate();
        let clamped_effort = match (&params.model, params.effort) {
            (Some(model), Some(eff)) => clamp_effort_for_model(params.engine, model, Some(eff), None),
            (_, eff) => eff,
        };
        let ctx_window = params
            .model
            .as_deref()
            .map(infer_context_window)
            .unwrap_or(200_000);
        let now = Utc::now().timestamp_millis();
        let title = params
            .title
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| format!("{} Session", params.engine.display_name()));

        let summary = SessionSummary {
            id: id.clone(),
            title,
            engine: params.engine,
            model: params.model,
            effort: clamped_effort,
            host: params.host,
            cwd: params.cwd,
            state: SessionState::Idle,
            pinned: false,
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
            markdown: IncrementalMarkdownProjector::new(),
            active_turn: None,
            turn_done_notify: Arc::new(Notify::new()),
            external_source_path: None,
            is_external_discovered: false,
            history_loaded: true,
        };

        let mut guard = self.sessions.lock().await;
        guard.insert(id, managed);
        summary
    }

    /// Lists sessions, optionally filtered by `engine` and/or `cwd`, pinned first then newest first.
    pub async fn list(
        &self,
        engine: Option<EngineKind>,
        cwd: Option<&str>,
    ) -> Vec<SessionSummary> {
        let guard = self.sessions.lock().await;
        let mut out: Vec<SessionSummary> = guard
            .values()
            .filter(|s| engine.is_none_or(|e| s.summary.engine == e))
            .filter(|s| cwd.is_none_or(|c| s.summary.cwd == c))
            .map(|s| s.summary.clone())
            .collect();
        out.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
        });
        out
    }

    pub async fn get(&self, session_id: &SessionId) -> Option<SessionSummary> {
        let guard = self.sessions.lock().await;
        guard.get(session_id).map(|s| s.summary.clone())
    }

    /// Attaches a context chip to the session composer.
    ///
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
        Ok(session.summary.clone())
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
        Ok(session.summary.clone())
    }

    pub async fn pin(&self, session_id: &SessionId, pinned: bool) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        session.summary.pinned = pinned;
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        Ok(session.summary.clone())
    }

    pub async fn rename(&self, session_id: &SessionId, title: String) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        session.summary.title = title;
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        Ok(session.summary.clone())
    }

    pub async fn set_model(
        &self,
        session_id: &SessionId,
        model: String,
        effort: Option<ThinkingEffort>,
    ) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        let clamped = clamp_effort_for_model(
            session.summary.engine,
            &model,
            effort.or(session.summary.effort),
            None,
        );
        let ctx_window = infer_context_window(&model);
        session.summary.model = Some(model);
        session.summary.effort = clamped;
        session.ctx_tracker.set_window(ctx_window);
        session.sync_summary_ctx();
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        Ok(session.summary.clone())
    }

    /// Detaches the UI tab from a session.
    ///
    /// **INVARIANT**: Closing a tab ONLY detaches UI — it NEVER kills or interrupts a running turn!
    pub async fn detach_ui(&self, session_id: &SessionId) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        session.ui_attached = false;
        if session.summary.state == SessionState::Idle {
            session.summary.state = SessionState::Detached;
            session.event_log.push(
                SessionEventKind::StateChanged {
                    state: SessionState::Detached,
                },
                None,
            );
        }
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        Ok(session.summary.clone())
    }

    pub async fn reattach_ui(&self, session_id: &SessionId) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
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
        Ok(session.summary.clone())
    }

    pub async fn history(
        &self,
        session_id: &SessionId,
        since_seq: Option<u64>,
        limit: Option<usize>,
    ) -> Result<Vec<SessionEvent>> {
        if self.is_external_discovered(session_id) {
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
        let guard = self.sessions.lock().await;
        let session = guard
            .get(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        Ok(session.event_log.subscribe(since_seq))
    }

    /// Returns the 0-jump incrementally projected Markdown blocks for the active/latest assistant turn.
    pub async fn markdown_blocks(&self, session_id: &SessionId) -> Result<Vec<Arc<MarkdownBlock>>> {
        let guard = self.sessions.lock().await;
        let session = guard
            .get(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        Ok(session.markdown.blocks())
    }

    /// Sends a user prompt (combining any pending attached chips + `chips`) and starts a turn.
    pub async fn send(
        &self,
        session_id: &SessionId,
        text: String,
        mut chips: Vec<ContextChip>,
    ) -> Result<SessionSummary> {
        let turn_req = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
            if session.active_turn.is_some() {
                return Err(anyhow!(
                    "session {session_id} already has a running turn; use steer or interrupt first"
                ));
            }

            // Drain any pending chips attached via `attach_context_chip`
            let mut combined_chips = std::mem::take(&mut session.summary.context_chips);
            combined_chips.append(&mut chips);

            session.markdown.reset();
            session.summary.state = SessionState::Running;
            session.summary.updated_at_ms = Utc::now().timestamp_millis();

            session.event_log.push(
                SessionEventKind::UserMessage {
                    text: text.clone(),
                    chips: combined_chips.clone(),
                },
                None,
            );
            session.event_log.push(
                SessionEventKind::StateChanged {
                    state: SessionState::Running,
                },
                None,
            );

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
                binary_override: None,
            }
        };

        let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<AdapterEvent>();
        let handle = match self.runtime.start_turn(turn_req, ev_tx).await {
            Ok(h) => h,
            Err(err) => {
                let mut guard = self.sessions.lock().await;
                if let Some(session) = guard.get_mut(session_id) {
                    session.summary.state = SessionState::Error;
                    session.event_log.push(
                        SessionEventKind::Error {
                            message: err.to_string(),
                        },
                        None,
                    );
                    session.event_log.push(
                        SessionEventKind::StateChanged {
                            state: SessionState::Error,
                        },
                        None,
                    );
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

        // Background event pump: projects deltas into IncrementalMarkdownProjector, updates
        // SingleTurnContextTracker, records into SessionEventLog, and cleans up on turn end.
        let sessions = Arc::clone(&self.sessions);
        let sid = session_id.clone();
        tokio::spawn(async move {
            let mut terminal_state = SessionState::Idle;
            let mut done_emitted = false;
            while let Some(adapter_ev) = ev_rx.recv().await {
                let mut guard = sessions.lock().await;
                let Some(session) = guard.get_mut(&sid) else {
                    break;
                };
                session.summary.updated_at_ms = Utc::now().timestamp_millis();

                match adapter_ev {
                    AdapterEvent::ExternalSessionId(ext_id) => {
                        session.summary.external_session_id = Some(ext_id);
                    }
                    AdapterEvent::Session(kind) => {
                        match &kind {
                            SessionEventKind::AssistantDelta {
                                text,
                                is_thinking: false,
                            } => {
                                session.markdown.push_delta(text);
                            }
                            SessionEventKind::AssistantDone { .. } => {
                                done_emitted = true;
                                session.markdown.finalize();
                                terminal_state = if session.ui_attached {
                                    SessionState::Idle
                                } else {
                                    SessionState::Detached
                                };
                            }
                            SessionEventKind::Error { .. } => {
                                session.markdown.finalize();
                                if interrupted.load(Ordering::SeqCst) {
                                    terminal_state = if session.ui_attached {
                                        SessionState::Idle
                                    } else {
                                        SessionState::Detached
                                    };
                                    continue;
                                }
                                terminal_state = SessionState::Error;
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
                                    non_cached_input_tokens: *non_cached_input_tokens,
                                    cache_read_tokens: *cache_read_tokens,
                                    cache_write_tokens: *cache_write_tokens,
                                    output_tokens: *output_tokens,
                                    total_tokens: *total_tokens,
                                    context_window_tokens: *context_window_tokens,
                                });
                                session.sync_summary_ctx();
                            }
                            _ => {}
                        }
                        session.event_log.push(kind, None);
                    }
                }
            }

            let mut guard = sessions.lock().await;
            if let Some(session) = guard.get_mut(&sid) {
                let is_current_turn = session
                    .active_turn
                    .as_ref()
                    .is_some_and(|a| Arc::ptr_eq(&a.interrupted, &interrupted));
                if is_current_turn {
                    session.active_turn = None;
                }
                session.markdown.finalize();
                if is_current_turn && interrupted.load(Ordering::SeqCst) {
                    if !done_emitted {
                        session.event_log.push(
                            SessionEventKind::AssistantDone {
                                text: String::new(),
                                stop_reason: Some("interrupted".to_owned()),
                            },
                            None,
                        );
                    }
                    terminal_state = if session.ui_attached {
                        SessionState::Idle
                    } else {
                        SessionState::Detached
                    };
                }
                if is_current_turn && session.summary.state == SessionState::Running {
                    session.summary.state = terminal_state;
                    session.event_log.push(
                        SessionEventKind::StateChanged {
                            state: terminal_state,
                        },
                        None,
                    );
                }
                session.turn_done_notify.notify_waiters();
            }
        });

        Ok(summary)
    }

    /// 2-phase steering:
    /// - Phase 1 (native): if active turn supports native in-place steer (`pi`), sends `steer` in-place.
    /// - Phase 2 (fallback): soft-interrupts the active turn preserving `external_session_id`, waits for
    ///   turn teardown, and re-prompts with `text`.
    /// - If idle, behaves like `send`.
    pub async fn steer(&self, session_id: &SessionId, text: String) -> Result<SessionSummary> {
        enum SteerAction {
            Idle,
            NativeDone(SessionSummary),
            FallbackWait(Arc<Notify>),
        }

        let action = {
            let mut guard = self.sessions.lock().await;
            let session = guard
                .get_mut(session_id)
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?;

            if let Some(ref active) = session.active_turn {
                if active.handle.supports_native_steer {
                    active.handle.steer(text.clone())?;
                    session.event_log.push(
                        SessionEventKind::UserMessage {
                            text: text.clone(),
                            chips: Vec::new(),
                        },
                        None,
                    );
                    session.summary.updated_at_ms = Utc::now().timestamp_millis();
                    SteerAction::NativeDone(session.summary.clone())
                } else {
                    active.interrupted.store(true, Ordering::SeqCst);
                    let _ = active.handle.interrupt();
                    SteerAction::FallbackWait(Arc::clone(&session.turn_done_notify))
                }
            } else {
                SteerAction::Idle
            }
        };

        match action {
            SteerAction::NativeDone(summary) => Ok(summary),
            SteerAction::Idle => self.send(session_id, text, Vec::new()).await,
            SteerAction::FallbackWait(notify) => {
                // Wait briefly for interrupted turn to clear `active_turn`
                let _ = tokio::time::timeout(Duration::from_secs(3), notify.notified()).await;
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
        Ok(session.summary.clone())
    }

    /// Hard-kills the active turn's process group cleanly.
    pub async fn kill(&self, session_id: &SessionId) -> Result<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let session = guard
            .get_mut(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        if let Some(active) = session.active_turn.take() {
            active.interrupted.store(true, Ordering::SeqCst);
            let _ = active.handle.kill();
        }
        let next_state = if session.ui_attached {
            SessionState::Idle
        } else {
            SessionState::Detached
        };
        session.summary.state = next_state;
        session.event_log.push(
            SessionEventKind::StateChanged { state: next_state },
            None,
        );
        session.summary.updated_at_ms = Utc::now().timestamp_millis();
        Ok(session.summary.clone())
    }

    /// Kills any running turn and removes the session.
    pub async fn delete(&self, session_id: &SessionId) -> Result<()> {
        let mut guard = self.sessions.lock().await;
        let mut session = guard
            .remove(session_id)
            .ok_or_else(|| anyhow!("session not found: {session_id}"))?;
        if let Ok(mut ext_ids) = self.external_discovered_ids.write() {
            ext_ids.remove(session_id);
        }
        if let Some(active) = session.active_turn.take() {
            active.interrupted.store(true, Ordering::SeqCst);
            let _ = active.handle.kill();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::atomic::AtomicUsize;

    use aexus_contract::ContextChipKind;

    use super::*;
    use crate::adapters::TurnCommand;

    struct FakeRuntime {
        starts: Arc<AtomicUsize>,
        native_steer: bool,
        steers_received: Arc<Mutex<Vec<String>>>,
        resumed_ext_ids: Arc<Mutex<Vec<Option<String>>>>,
        hold_turn: bool,
    }

    impl EngineRuntime for FakeRuntime {
        fn start_turn(
            &self,
            req: TurnRequest,
            event_tx: mpsc::UnboundedSender<AdapterEvent>,
        ) -> Pin<Box<dyn Future<Output = Result<TurnHandle>> + Send + '_>> {
            let starts = Arc::clone(&self.starts);
            let native_steer = self.native_steer;
            let steers_received = Arc::clone(&self.steers_received);
            let resumed_ext_ids = Arc::clone(&self.resumed_ext_ids);
            let hold_turn = self.hold_turn;

            Box::pin(async move {
                starts.fetch_add(1, Ordering::SeqCst);
                resumed_ext_ids.lock().await.push(req.external_session_id.clone());

                let ext_id = req
                    .external_session_id
                    .clone()
                    .unwrap_or_else(|| "ext-session-42".to_owned());
                let _ = event_tx.send(AdapterEvent::ExternalSessionId(ext_id));

                let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TurnCommand>();
                let handle = TurnHandle::new(native_steer, cmd_tx);

                tokio::spawn(async move {
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                        text: format!("# Reply\n\nEcho: {}", req.prompt),
                        is_thinking: false,
                    }));
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::UsageUpdate {
                        non_cached_input_tokens: 100,
                        cache_read_tokens: 400,
                        cache_write_tokens: 0,
                        output_tokens: 50,
                        total_tokens: 550,
                        context_window_tokens: Some(128_000),
                    }));

                    if hold_turn {
                        loop {
                            tokio::select! {
                                Some(cmd) = cmd_rx.recv() => {
                                    match cmd {
                                        TurnCommand::Steer(s) => {
                                            steers_received.lock().await.push(s.clone());
                                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                                                text: format!("\n\nSteered: {s}"),
                                                is_thinking: false,
                                            }));
                                        }
                                        TurnCommand::Interrupt | TurnCommand::Kill => {
                                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                                                text: "interrupted".to_owned(),
                                                stop_reason: Some("interrupted".to_owned()),
                                            }));
                                            break;
                                        }
                                    }
                                }
                                _ = tokio::time::sleep(Duration::from_millis(120)) => {
                                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                                        text: format!("Echo: {}", req.prompt),
                                        stop_reason: Some("end_turn".to_owned()),
                                    }));
                                    break;
                                }
                            }
                        }
                    } else {
                        let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                            text: format!("Echo: {}", req.prompt),
                            stop_reason: Some("end_turn".to_owned()),
                        }));
                    }
                });

                Ok(handle)
            })
        }
    }

    #[test]
    fn event_log_orders_dedups_and_replays_from_since_seq() {
        let mut log = SessionEventLog::new(SessionId::new("s-log"));
        let e1 = log
            .push(
                SessionEventKind::StateChanged {
                    state: SessionState::Running,
                },
                Some("k1"),
            )
            .unwrap();
        assert_eq!(e1.seq, 1);

        // Duplicate dedup key is ignored
        assert!(log
            .push(
                SessionEventKind::StateChanged {
                    state: SessionState::Running,
                },
                Some("k1"),
            )
            .is_none());

        let e2 = log
            .push(
                SessionEventKind::AssistantDelta {
                    text: "hi".to_owned(),
                    is_thinking: false,
                },
                None,
            )
            .unwrap();
        assert_eq!(e2.seq, 2);

        let replay = log.replay(Some(1), None);
        assert_eq!(replay.len(), 1);
        assert_eq!(replay[0].seq, 2);
    }

    #[tokio::test]
    async fn context_drop_attaches_chip_and_never_auto_sends() {
        let starts = Arc::new(AtomicUsize::new(0));
        let runtime = Arc::new(FakeRuntime {
            starts: Arc::clone(&starts),
            native_steer: false,
            steers_received: Arc::new(Mutex::new(vec![])),
            resumed_ext_ids: Arc::new(Mutex::new(vec![])),
            hold_turn: false,
        });
        let mgr = SessionManager::with_runtime(runtime, Arc::new(EngineProbeCache::new()));
        let sess = mgr
            .create(CreateSessionParams {
                engine: EngineKind::Claude,
                model: Some("deepseek-flash".to_owned()),
                effort: Some(ThinkingEffort::Low),
                host: HostId::local(),
                cwd: "/tmp".to_owned(),
                title: None,
            })
            .await;

        let updated = mgr
            .attach_context_chip(
                &sess.id,
                ContextChip {
                    id: "chip-1".to_owned(),
                    label: "main.rs:1-10".to_owned(),
                    kind: ContextChipKind::Selection,
                    payload: "fn main() {}".to_owned(),
                },
            )
            .await
            .unwrap();

        assert_eq!(updated.context_chips.len(), 1);
        assert_eq!(updated.state, SessionState::Idle);
        assert_eq!(starts.load(Ordering::SeqCst), 0, "attach_context_chip must NEVER auto-send");
        assert!(mgr.history(&sess.id, None, None).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn detach_ui_never_kills_a_running_turn() {
        let starts = Arc::new(AtomicUsize::new(0));
        let runtime = Arc::new(FakeRuntime {
            starts: Arc::clone(&starts),
            native_steer: false,
            steers_received: Arc::new(Mutex::new(vec![])),
            resumed_ext_ids: Arc::new(Mutex::new(vec![])),
            hold_turn: true,
        });
        let mgr = SessionManager::with_runtime(runtime, Arc::new(EngineProbeCache::new()));
        let sess = mgr
            .create(CreateSessionParams {
                engine: EngineKind::Antigravity,
                model: Some("gemini-4-carbon".to_owned()),
                effort: Some(ThinkingEffort::XHigh), // should clamp to High!
                host: HostId::local(),
                cwd: "/tmp".to_owned(),
                title: None,
            })
            .await;
        assert_eq!(sess.effort, Some(ThinkingEffort::High));

        mgr.send(&sess.id, "long task".to_owned(), vec![])
            .await
            .unwrap();

        // Detach UI while running — state MUST remain Running!
        let detached = mgr.detach_ui(&sess.id).await.unwrap();
        assert_eq!(detached.state, SessionState::Running);

        // Wait for background turn to finish naturally without being killed
        tokio::time::sleep(Duration::from_millis(200)).await;
        let final_sess = mgr.get(&sess.id).await.unwrap();
        assert_eq!(final_sess.state, SessionState::Detached);
        assert_eq!(final_sess.context_used_tokens, 550);

        let events = mgr.history(&sess.id, None, None).await.unwrap();
        assert!(events.iter().any(|e| matches!(
            &e.kind,
            SessionEventKind::AssistantDone { stop_reason: Some(r), .. } if r == "end_turn"
        )));
    }

    #[tokio::test]
    async fn two_phase_steer_preserves_external_session_id_and_native_steer_works_in_place() {
        // 1) Fallback 2-phase steer (e.g. Claude/ACP)
        let starts = Arc::new(AtomicUsize::new(0));
        let resumed = Arc::new(Mutex::new(vec![]));
        let runtime = Arc::new(FakeRuntime {
            starts: Arc::clone(&starts),
            native_steer: false,
            steers_received: Arc::new(Mutex::new(vec![])),
            resumed_ext_ids: Arc::clone(&resumed),
            hold_turn: true,
        });
        let mgr = SessionManager::with_runtime(runtime, Arc::new(EngineProbeCache::new()));
        let sess = mgr
            .create(CreateSessionParams {
                engine: EngineKind::Claude,
                model: Some("deepseek-flash".to_owned()),
                effort: Some(ThinkingEffort::Low),
                host: HostId::local(),
                cwd: "/tmp".to_owned(),
                title: None,
            })
            .await;

        mgr.send(&sess.id, "initial".to_owned(), vec![])
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;

        mgr.steer(&sess.id, "pivot now".to_owned()).await.unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;

        assert_eq!(starts.load(Ordering::SeqCst), 2);
        let ext_ids = resumed.lock().await.clone();
        assert_eq!(ext_ids, vec![None, Some("ext-session-42".to_owned())]);

        // 2) Native in-place steer (Pi)
        let pi_starts = Arc::new(AtomicUsize::new(0));
        let pi_steers = Arc::new(Mutex::new(vec![]));
        let pi_runtime = Arc::new(FakeRuntime {
            starts: Arc::clone(&pi_starts),
            native_steer: true,
            steers_received: Arc::clone(&pi_steers),
            resumed_ext_ids: Arc::new(Mutex::new(vec![])),
            hold_turn: true,
        });
        let pi_mgr = SessionManager::with_runtime(pi_runtime, Arc::new(EngineProbeCache::new()));
        let pi_sess = pi_mgr
            .create(CreateSessionParams {
                engine: EngineKind::Pi,
                model: None,
                effort: None,
                host: HostId::local(),
                cwd: "/tmp".to_owned(),
                title: None,
            })
            .await;
        pi_mgr
            .send(&pi_sess.id, "start".to_owned(), vec![])
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        pi_mgr
            .steer(&pi_sess.id, "native redirect".to_owned())
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;

        // Native steer did NOT spawn a second turn!
        assert_eq!(pi_starts.load(Ordering::SeqCst), 1);
        assert_eq!(pi_steers.lock().await.clone(), vec!["native redirect".to_owned()]);
    }

    struct KilledProcessErrorRuntime;

    impl EngineRuntime for KilledProcessErrorRuntime {
        fn start_turn(
            &self,
            _req: TurnRequest,
            event_tx: mpsc::UnboundedSender<AdapterEvent>,
        ) -> Pin<Box<dyn Future<Output = Result<TurnHandle>> + Send + '_>> {
            Box::pin(async move {
                let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TurnCommand>();
                let handle = TurnHandle::new(false, cmd_tx);

                tokio::spawn(async move {
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                        text: "Partial output...".to_owned(),
                        is_thinking: false,
                    }));

                    if let Some(TurnCommand::Interrupt | TurnCommand::Kill) = cmd_rx.recv().await {
                        // Simulate real CLI subprocess exiting with signal/non-zero error on interrupt
                        let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                            message: "process exited with signal 15 (SIGTERM)".to_owned(),
                        }));
                    }
                });

                Ok(handle)
            })
        }
    }

    #[tokio::test]
    async fn interrupt_on_killed_process_error_ends_idle_with_zero_error_events() {
        let runtime = Arc::new(KilledProcessErrorRuntime);
        let mgr = SessionManager::with_runtime(runtime, Arc::new(EngineProbeCache::new()));
        let sess = mgr
            .create(CreateSessionParams {
                engine: EngineKind::Claude,
                model: Some("deepseek-flash".to_owned()),
                effort: Some(ThinkingEffort::Low),
                host: HostId::local(),
                cwd: "/tmp".to_owned(),
                title: Some("Interrupt Test".to_owned()),
            })
            .await;

        mgr.send(&sess.id, "Write a long essay".to_owned(), vec![])
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;

        mgr.interrupt(&sess.id).await.unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;

        let final_sess = mgr.get(&sess.id).await.unwrap();
        assert_eq!(
            final_sess.state,
            SessionState::Idle,
            "interrupted session must transition cleanly to Idle, not Error"
        );

        let events = mgr.history(&sess.id, None, None).await.unwrap();
        assert!(
            !events
                .iter()
                .any(|e| matches!(&e.kind, SessionEventKind::Error { .. })),
            "interrupted turn must emit zero SessionEventKind::Error events, got: {events:?}"
        );
        assert!(
            events.iter().any(|e| matches!(
                &e.kind,
                SessionEventKind::AssistantDone { stop_reason: Some(r), .. } if r == "interrupted"
            )),
            "interrupted turn should emit AssistantDone with stop_reason=\"interrupted\""
        );
        assert!(matches!(
            events.last().map(|e| &e.kind),
            Some(SessionEventKind::StateChanged {
                state: SessionState::Idle
            })
        ));
    }

    #[tokio::test]
    async fn manager_merges_discovered_sessions_and_loads_history_lazily() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "aexus-mgr-disc-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let jsonl = dir.join("claude-lazy.jsonl");
        let lines = [
            r#"{"type":"user","uuid":"u1","sessionId":"ext-lazy-1","cwd":"/tmp/proj","timestamp":"2026-05-05T10:00:00Z","message":{"content":"Explain Rust lifetimes"}}"#,
            r##"{"type":"assistant","uuid":"a1","sessionId":"ext-lazy-1","timestamp":"2026-05-05T10:00:05Z","message":{"content":"# Lifetimes\n\nLifetimes ensure references remain valid."}}"##,
        ]
        .join("\n");
        std::fs::write(&jsonl, lines).unwrap();

        let mgr = SessionManager::new();
        let discovered = vec![DiscoveredSession {
            engine: EngineKind::Claude,
            external_session_id: "ext-lazy-1".to_owned(),
            title: "Rust Lifetimes".to_owned(),
            cwd: "/tmp/proj".to_owned(),
            created_at_ms: 1_777_975_200_000,
            updated_at_ms: 1_777_975_205_000,
            source_path: Some(jsonl.clone()),
        }];

        let count = mgr.merge_discovered_sessions(discovered.clone()).await;
        assert_eq!(count, 1);

        let sid = discovered_session_id(EngineKind::Claude, "ext-lazy-1");
        assert!(mgr.is_external_discovered(&sid));

        // Pin the session, then re-merge — pinned state must be preserved.
        mgr.pin(&sid, true).await.unwrap();
        mgr.merge_discovered_sessions(discovered).await;
        let summary = mgr.get(&sid).await.unwrap();
        assert!(summary.pinned);
        assert_eq!(summary.external_session_id.as_deref(), Some("ext-lazy-1"));

        // Lazy history loading populates events and markdown blocks.
        let events = mgr.ensure_history_loaded(&sid).await.unwrap();
        assert_eq!(events.len(), 2);
        assert!(matches!(
            &events[0].kind,
            SessionEventKind::UserMessage { text, .. } if text == "Explain Rust lifetimes"
        ));
        assert!(matches!(
            &events[1].kind,
            SessionEventKind::AssistantDone { text, .. } if text.contains("Lifetimes ensure")
        ));

        let blocks = mgr.markdown_blocks(&sid).await.unwrap();
        assert!(!blocks.is_empty());

        // Calling ensure_history_loaded again is idempotent (no duplicate events).
        let events_again = mgr.ensure_history_loaded(&sid).await.unwrap();
        assert_eq!(events_again.len(), 2);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
