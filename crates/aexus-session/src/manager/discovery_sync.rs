use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock as StdRwLock};
use std::time::Instant;

use aexus_contract::{
    EngineKind, HostId, SessionEvent, SessionEventKind, SessionId, SessionOverrideRecord,
    SessionRuntimeMode, SessionState, SessionSummary,
};
use tokio::sync::{Notify, watch};

use crate::discovery::local::codex_state::{running_codex_sessions, thread_writer_active};
use crate::discovery::local::{
    DiscoveredSession, HistoryRole, discover_all_local_sessions, discovered_session_id_for_host,
    load_discovered_history,
};
use crate::discovery::remote::{
    discover_remote_sessions_with_spec, load_remote_discovered_history_with_spec,
};
use crate::usage::SingleTurnContextTracker;

use super::event_log::{SessionEventLog, estimate_events_tokens};
use super::overrides::{apply_override_to_summary, find_override};
use super::{
    CachedRemoteDiscoveredSession, DiscoveryScopeKey, LOCAL_DISCOVERY_SCOPE_TTL,
    MAX_CACHED_REMOTE_DISCOVERED, ManagedSession, REMOTE_DISCOVERY_SCOPE_TTL, SessionError,
    SessionManager,
};

impl SessionManager {
    /// Refreshes cross-client Codex activity without going through the full engine catalog.
    pub async fn refresh_running_codex_sessions(&self) -> bool {
        let _refresh = self.running_codex_refresh.lock().await;
        let sessions = match tokio::task::spawn_blocking(running_codex_sessions).await {
            Ok(Some(sessions)) => sessions,
            _ => {
                // A failed probe does not prove a turn is running. Do not retain a stale
                // positive indefinitely; a later successful sample will restore it.
                let mut running = self.running_codex_ids.write().unwrap_or_else(|e| e.into_inner());
                let changed = !running.is_empty();
                running.clear();
                return changed;
            }
        };
        let ids: HashSet<_> = sessions.iter().map(|s| s.external_session_id.clone()).collect();
        let updated = self.merge_discovered_sessions(sessions).await;
        let mut running = self
            .running_codex_ids
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let activity_changed = *running != ids;
        *running = ids;
        activity_changed || updated > 0
    }

    pub fn codex_session_running(&self, summary: &SessionSummary) -> bool {
        if summary.engine != EngineKind::Codex {
            return false;
        }
        let Some(id) = &summary.external_session_id else { return false };
        if summary.host.is_local() {
            self.running_codex_ids.read().is_ok_and(|running| running.contains(id))
        } else {
            self.running_remote_codex_ids.read().is_ok_and(|running| {
                running.get(&summary.host).is_some_and(|ids| ids.contains(id))
            })
        }
    }

    pub fn codex_writer_active(&self, summary: &SessionSummary) -> bool {
        if !summary.host.is_local() {
            return self.codex_session_running(summary);
        }
        self.codex_session_running(summary)
            || (summary.engine == EngineKind::Codex
                && summary.external_session_id.as_deref().is_some_and(thread_writer_active))
    }

    /// Replaces one host's live activity after merging the discovered session metadata.
    pub async fn update_remote_codex_activity(
        &self, host: &HostId, sessions: Vec<DiscoveredSession>,
    ) -> bool {
        let ids: HashSet<_> = sessions.iter().map(|s| s.external_session_id.clone()).collect();
        let updated = self.merge_discovered_sessions_for_host(host.clone(), sessions).await;
        let mut running = self
            .running_remote_codex_ids
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let activity_changed = if ids.is_empty() {
            running.remove(host).is_some()
        } else if running.get(host) == Some(&ids) {
            false
        } else {
            running.insert(host.clone(), ids);
            true
        };
        activity_changed || updated > 0
    }

    pub fn clear_remote_codex_activity(&self, host: &HostId) -> bool {
        self.running_remote_codex_ids.write().is_ok_and(|mut running| running.remove(host).is_some())
    }

    /// Scans all 8 local CLI engines on a blocking worker thread with singleflight coalescing,
    /// merging discovered external sessions into `self.sessions` while preserving live turns,
    /// custom titles, hidden/pinned flags, and workspace assignments.
    pub async fn discover_local_sessions(&self, project_cwd: Option<&str>) -> usize {
        self.discover_local_sessions_cached(project_cwd, true).await
    }

    /// Per-project SWR-cached local session discovery across all 8 CLI engines.
    pub async fn discover_local_sessions_cached(
        &self,
        project_cwd: Option<&str>,
        force: bool,
    ) -> usize {
        let key = DiscoveryScopeKey::new(&HostId::local(), project_cwd);
        if !force
            && let Ok(ts) = self.discovery_timestamps.read()
            && ts
                .get(&key)
                .is_some_and(|at| at.elapsed() < LOCAL_DISCOVERY_SCOPE_TTL)
        {
            return 0;
        }

        let maybe_rx_or_tx = {
            let mut inflight = self.discovery_inflight.lock().await;
            if let Some(rx) = inflight.get(&key) {
                Err(rx.clone())
            } else {
                let (tx, rx) = watch::channel(None);
                inflight.insert(key.clone(), rx);
                Ok(tx)
            }
        };

        match maybe_rx_or_tx {
            Err(mut rx) => loop {
                if let Some(res) = rx.borrow().clone() {
                    return res.unwrap_or(0);
                }
                if rx.changed().await.is_err() {
                    return 0;
                }
            },
            Ok(tx) => {
                let cwd_for_scan = project_cwd.map(ToOwned::to_owned);
                let discovered = tokio::task::spawn_blocking(move || {
                    discover_all_local_sessions(cwd_for_scan.as_deref())
                })
                .await
                .unwrap_or_default();

                let merged = self
                    .merge_discovered_sessions_for_host(HostId::local(), discovered)
                    .await;
                if let Ok(mut ts) = self.discovery_timestamps.write() {
                    ts.insert(key.clone(), Instant::now());
                }
                {
                    let mut inflight = self.discovery_inflight.lock().await;
                    inflight.remove(&key);
                }
                let _ = tx.send(Some(Ok(merged)));
                merged
            }
        }
    }

    /// Per-project SWR-cached remote SSH session discovery across all 8 CLI engines on `host`,
    /// using this manager's instance-scoped `host_specs`.
    pub async fn discover_remote_sessions_cached(
        &self,
        host: &HostId,
        project_cwd: Option<&str>,
        force: bool,
    ) -> std::result::Result<usize, String> {
        if host.is_local() {
            return Ok(self.discover_local_sessions_cached(project_cwd, force).await);
        }

        let key = DiscoveryScopeKey::new(host, project_cwd);
        if !force
            && let Ok(ts) = self.discovery_timestamps.read()
            && ts
                .get(&key)
                .is_some_and(|at| at.elapsed() < REMOTE_DISCOVERY_SCOPE_TTL)
        {
            return Ok(0);
        }

        let maybe_rx_or_tx = {
            let mut inflight = self.discovery_inflight.lock().await;
            if let Some(rx) = inflight.get(&key) {
                Err(rx.clone())
            } else {
                let (tx, rx) = watch::channel(None);
                inflight.insert(key.clone(), rx);
                Ok(tx)
            }
        };

        match maybe_rx_or_tx {
            Err(mut rx) => loop {
                if let Some(res) = rx.borrow().clone() {
                    return res;
                }
                if rx.changed().await.is_err() {
                    return Ok(0);
                }
            },
            Ok(tx) => {
                let host_spec = self.lookup_host_spec(host);
                let res =
                    match discover_remote_sessions_with_spec(host, host_spec.as_ref(), project_cwd)
                        .await
                    {
                        Ok(discovered) => {
                            let merged = self
                                .merge_discovered_sessions_for_host(host.clone(), discovered)
                                .await;
                            if let Ok(mut ts) = self.discovery_timestamps.write() {
                                ts.insert(key.clone(), Instant::now());
                            }
                            Ok(merged)
                        }
                        Err(err) => Err(err),
                    };
                {
                    let mut inflight = self.discovery_inflight.lock().await;
                    inflight.remove(&key);
                }
                let _ = tx.send(Some(res.clone()));
                res
            }
        }
    }

    /// Merges locally discovered `DiscoveredSession` records into the manager, preserving
    /// live turns, custom titles, hidden/pinned flags, workspace assignments, and loaded histories.
    pub async fn merge_discovered_sessions(&self, discovered: Vec<DiscoveredSession>) -> usize {
        self.merge_discovered_sessions_for_host(HostId::local(), discovered)
            .await
    }

    /// Merges `DiscoveredSession` records for `host` into the manager, applying persisted
    /// `SessionOverrideRecord` overlays without ever clobbering user custom titles or hidden states.
    pub async fn merge_discovered_sessions_for_host(
        &self,
        host: HostId,
        discovered: Vec<DiscoveredSession>,
    ) -> usize {
        if discovered.is_empty() {
            return 0;
        }
        let mut guard = self.sessions.lock().await;
        Self::merge_discovered_into_map(
            &mut guard,
            &self.external_discovered_ids,
            &self.dismissed_external_ids,
            &self.session_overrides,
            host,
            discovered,
        )
    }

    fn merge_discovered_into_map(
        guard: &mut HashMap<SessionId, ManagedSession>,
        external_discovered_ids: &StdRwLock<HashSet<SessionId>>,
        dismissed_external_ids: &StdRwLock<HashSet<SessionId>>,
        session_overrides: &StdRwLock<HashMap<SessionId, SessionOverrideRecord>>,
        host: HostId,
        discovered: Vec<DiscoveredSession>,
    ) -> usize {
        let mut ext_ids = external_discovered_ids
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let dismissed = dismissed_external_ids
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        let overrides = session_overrides
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();

        let mut by_external: HashMap<(HostId, EngineKind, String), SessionId> =
            HashMap::with_capacity(guard.len());
        for (sid, managed) in guard.iter() {
            if let Some(ref ext) = managed.summary.external_session_id {
                by_external.insert(
                    (
                        managed.summary.host.clone(),
                        managed.summary.engine,
                        ext.clone(),
                    ),
                    sid.clone(),
                );
            }
        }
        let mut merged_count = 0usize;

        for item in discovered {
            let deterministic_id =
                discovered_session_id_for_host(&host, item.engine, &item.external_session_id);
            if dismissed.contains(&deterministic_id) {
                continue;
            }

            let existing_key = if guard.contains_key(&deterministic_id) {
                Some(deterministic_id.clone())
            } else {
                by_external
                    .get(&(
                        host.clone(),
                        item.engine,
                        item.external_session_id.clone(),
                    ))
                    .cloned()
            };

            if let Some(existing) = existing_key.and_then(|key| guard.get_mut(&key)) {
                let mut changed = false;
                if let Some(ref path) = item.source_path
                    && existing.external_source_path.as_ref() != Some(path)
                    && (existing.external_source_path.is_none() || existing.is_external_discovered)
                {
                    existing.external_source_path = Some(path.clone());
                    existing.summary.source_path = Some(path.to_string_lossy().into_owned());
                    changed = true;
                }
                let incoming_title = item.title.trim();
                let incoming_is_generic =
                    super::is_generic_session_title(item.engine, incoming_title);
                let existing_has_specific_orig = existing
                    .summary
                    .original_title
                    .as_deref()
                    .is_some_and(|orig| !super::is_generic_session_title(item.engine, orig));
                if !incoming_title.is_empty()
                    && !(incoming_is_generic && existing_has_specific_orig)
                    && existing.summary.original_title.as_deref() != Some(incoming_title)
                {
                    existing.summary.original_title = Some(incoming_title.to_owned());
                    if existing.summary.custom_title.is_none() {
                        existing.summary.title = incoming_title.to_owned();
                    }
                    changed = true;
                }
                if item.updated_at_ms > existing.summary.updated_at_ms {
                    existing.summary.updated_at_ms = item.updated_at_ms;
                    if existing.is_external_discovered {
                        existing.summary.last_activity_at_ms = Some(item.updated_at_ms);
                        if existing.active_turn.is_none() && !existing.has_in_memory_turns {
                            existing.history_loaded = false;
                        }
                    }
                    changed = true;
                }
                if existing.summary.cwd.trim().is_empty() && !item.cwd.trim().is_empty() {
                    existing.summary.cwd = item.cwd;
                    changed = true;
                }
                merged_count += usize::from(changed);
            } else {
                let ext_key = (
                    host.clone(),
                    item.engine,
                    item.external_session_id.clone(),
                );
                let src_str = item
                    .source_path
                    .as_ref()
                    .map(|p| p.to_string_lossy().into_owned());
                let mut summary = SessionSummary {
                    id: deterministic_id.clone(),
                    title: item.title.clone(),
                    original_title: Some(item.title),
                    custom_title: None,
                    engine: item.engine,
                    model: None,
                    effort: None,
                    host: host.clone(),
                    cwd: item.cwd,
                    state: SessionState::Idle,
                    pinned: false,
                    hidden: false,
                    hidden_at_ms: None,
                    workspace_id: None,
                    source_path: src_str,
                    runtime_mode: Some(SessionRuntimeMode::NativePty),
                    pty_terminal_id: None,
                    pid: None,
                    last_activity_at_ms: Some(item.updated_at_ms),
                    context_used_tokens: 0,
                    context_window_tokens: 200_000,
                    external_session_id: Some(item.external_session_id),
                    updated_at_ms: item.updated_at_ms,
                    context_chips: Vec::new(),
                };
                if let Some(ov) = find_override(
                    &overrides,
                    &summary.id,
                    &summary.host,
                    summary.engine,
                    summary.external_session_id.as_deref(),
                ) {
                    apply_override_to_summary(&mut summary, &ov);
                }

                let managed = ManagedSession {
                    summary,
                    ui_attached: false,
                    ctx_tracker: SingleTurnContextTracker::new(200_000),
                    event_log: SessionEventLog::new(deterministic_id.clone()),
                    active_turn: None,
                    turn_done_notify: Arc::new(Notify::new()),
                    external_source_path: item.source_path,
                    is_external_discovered: true,
                    history_loaded: false,
                    has_in_memory_turns: false,
                    persisted_events_pending: false,
                    last_accessed_seq: 0,
                };
                guard.insert(deterministic_id.clone(), managed);
                by_external.insert(ext_key, deterministic_id.clone());
                ext_ids.insert(deterministic_id);
                merged_count += 1;
            }
        }

        merged_count
    }

    /// Exports the most recent remote discovered sessions (with their remote `source_path`)
    /// for lightweight SQLite preference persistence across app restarts.
    pub async fn snapshot_remote_discovered_cache(&self) -> Vec<CachedRemoteDiscoveredSession> {
        let guard = self.sessions.lock().await;
        let mut out: Vec<CachedRemoteDiscoveredSession> = guard
            .values()
            .filter(|m| m.is_external_discovered && !m.summary.host.is_local())
            .filter_map(|m| {
                let ext_id = m.summary.external_session_id.clone()?;
                let raw_title = m
                    .summary
                    .original_title
                    .clone()
                    .unwrap_or_else(|| m.summary.title.clone());
                Some(CachedRemoteDiscoveredSession {
                    host: m.summary.host.clone(),
                    session: DiscoveredSession {
                        engine: m.summary.engine,
                        external_session_id: ext_id,
                        title: raw_title,
                        cwd: m.summary.cwd.clone(),
                        created_at_ms: m.summary.updated_at_ms,
                        updated_at_ms: m.summary.updated_at_ms,
                        source_path: m.external_source_path.clone(),
                    },
                })
            })
            .collect();
        out.sort_by_key(|e| std::cmp::Reverse(e.session.updated_at_ms));
        out.truncate(MAX_CACHED_REMOTE_DISCOVERED);
        out
    }

    /// Synchronously hydrates previously cached remote discovered sessions at startup so cloud
    /// projects render cached sessions in 0ms before background SSH SWR revalidation runs.
    pub fn hydrate_remote_discovered_cache_sync(
        &self,
        entries: Vec<CachedRemoteDiscoveredSession>,
    ) -> usize {
        if entries.is_empty() {
            return 0;
        }
        let mut by_host: HashMap<HostId, Vec<DiscoveredSession>> = HashMap::new();
        for entry in entries {
            if entry.host.is_local() {
                continue;
            }
            by_host.entry(entry.host).or_default().push(entry.session);
        }
        let mut guard = match self.sessions.try_lock() {
            Ok(g) => g,
            Err(_) => match tokio::runtime::Handle::try_current() {
                Ok(h) if h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
                    tokio::task::block_in_place(|| self.sessions.blocking_lock())
                }
                Ok(h) => {
                    let queued: usize = by_host.values().map(Vec::len).sum();
                    let sessions = Arc::clone(&self.sessions);
                    let ext_ids = Arc::clone(&self.external_discovered_ids);
                    let dismissed = Arc::clone(&self.dismissed_external_ids);
                    let overrides = Arc::clone(&self.session_overrides);
                    h.spawn(async move {
                        let mut guard = sessions.lock().await;
                        for (host, list) in by_host {
                            Self::merge_discovered_into_map(
                                &mut guard,
                                &ext_ids,
                                &dismissed,
                                &overrides,
                                host,
                                list,
                            );
                        }
                    });
                    return queued;
                }
                Err(_) => self.sessions.blocking_lock(),
            },
        };
        let mut total = 0usize;
        for (host, list) in by_host {
            total += Self::merge_discovered_into_map(
                &mut guard,
                &self.external_discovered_ids,
                &self.dismissed_external_ids,
                &self.session_overrides,
                host,
                list,
            );
        }
        total
    }

    /// Lazily loads on-disk (local) or SSH (remote) transcript history for a discovered external
    /// session, populates its `event_log`, and returns the chronological events.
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
                session.summary.host.clone(),
                session.summary.engine,
                session
                    .summary
                    .external_session_id
                    .clone()
                    .unwrap_or_else(|| id.as_str().to_owned()),
                session.external_source_path.clone(),
            )
        };

        let (host, engine, ext_id, source_path) = load_target;
        let parsed = if host.is_local() {
            tokio::task::spawn_blocking(move || {
                load_discovered_history(engine, &ext_id, source_path.as_deref())
            })
            .await
            .map_err(|e| SessionError::HistoryLoad(e.to_string()))?
            .map_err(|e| SessionError::HistoryLoad(e.to_string()))?
        } else {
            let host_spec = self.lookup_host_spec(&host);
            load_remote_discovered_history_with_spec(
                &host,
                host_spec.as_ref(),
                engine,
                &ext_id,
                source_path.as_deref(),
            )
            .await
            .map_err(SessionError::HistoryLoad)?
        };

        let mut guard = self.sessions.lock().await;
        let result = {
            let session = guard
                .get_mut(id)
                .ok_or_else(|| SessionError::NotFound(id.clone()))?;

            session.last_accessed_seq = self.next_access_seq();
            if !session.history_loaded {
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
                if session.ctx_tracker.context_used_tokens == 0 {
                    let estimated = estimate_events_tokens(&session.event_log.events);
                    if estimated > 0 {
                        session.ctx_tracker.context_used_tokens = estimated;
                        session.sync_summary_ctx();
                    }
                }
                session.history_loaded = true;
            } else if session.ctx_tracker.context_used_tokens == 0 {
                let estimated = estimate_events_tokens(&session.event_log.events);
                if estimated > 0 {
                    session.ctx_tracker.context_used_tokens = estimated;
                    session.sync_summary_ctx();
                }
            }

            session.event_log.replay(None, None)
        };

        let active_ui = self.active_ui_session();
        let has_loader = self.has_persisted_events_loader();
        Self::evict_idle_event_logs(&mut guard, id, active_ui.as_ref(), has_loader);

        Ok(result)
    }
}
