pub mod discovery_sync;
pub mod event_log;
pub mod lifecycle;
pub mod native_delete;
#[cfg(test)]
mod native_delete_tests;
pub mod overrides;
#[cfg(test)]
mod tests;
pub mod turns;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock as StdRwLock};
use std::time::{Duration, Instant};

use aexus_contract::{
    EngineKind, HostId, HostSpec, SessionEvent, SessionId, SessionOverrideRecord,
    SessionRuntimeMode, SessionState, SessionSummary, TerminalId, ThinkingEffort, WorkspaceId,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{Mutex, Notify, watch};

use crate::adapters::{
    EngineRuntime, NativeCliRuntime, NativePtyLaunchSpec, TurnHandle, build_native_pty_launch_spec,
};
use crate::discovery::local::{DiscoveredSession, discovered_session_id_for_host};
use crate::discovery::{
    EngineProbeCache, normalize_antigravity_model_and_effort, normalize_claude_model_and_effort,
};
use crate::process::{
    HostSpecMap, insert_host_spec, lookup_host_spec, new_host_spec_map, remove_host_spec_from,
};
use crate::usage::SingleTurnContextTracker;

pub use event_log::{MAX_EVENTS_PER_SESSION, SessionEventLog};
pub use native_delete::{
    EngineStoreRoots, NativeDeleteOutcome, delete_native_session_artifact,
    delete_native_session_artifact_local_with_roots, validate_safe_external_id,
};

pub(crate) const STREAM_DELTA_BATCH_INTERVAL: Duration = Duration::from_millis(16);
pub(crate) const STREAM_DELTA_MAX_BUFFER_BYTES: usize = 16_384;
pub(crate) const LOCAL_DISCOVERY_SCOPE_TTL: Duration = Duration::from_secs(20);
pub(crate) const REMOTE_DISCOVERY_SCOPE_TTL: Duration = Duration::from_secs(45);
pub(crate) const RUNNING_EXTERNAL_HISTORY_REFRESH_INTERVAL: Duration = Duration::from_millis(1_000);
pub(crate) const MAX_CACHED_REMOTE_DISCOVERED: usize = 400;
/// Maximum number of non-running, non-active sessions whose loaded `event_log`s are kept warm in RAM.
pub(crate) const MAX_IDLE_LOADED_SESSIONS: usize = 4;

/// Serializable remote discovered session entry persisted to SQLite preferences for instant
/// cold-start SWR display before background SSH revalidation finishes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachedRemoteDiscoveredSession {
    pub host: HostId,
    pub session: DiscoveredSession,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct DiscoveryScopeKey {
    pub(crate) host: HostId,
    pub(crate) project_cwd: Option<String>,
}

impl DiscoveryScopeKey {
    pub(crate) fn new(host: &HostId, project_cwd: Option<&str>) -> Self {
        let norm_cwd = project_cwd
            .map(crate::discovery::local::normalize_cwd_for_match)
            .filter(|s| !s.is_empty());
        Self {
            host: host.clone(),
            project_cwd: norm_cwd,
        }
    }
}

pub type TurnObserver = Arc<dyn Fn(SessionSummary, Vec<SessionEvent>, bool) + Send + Sync>;
pub type PersistedEventsLoader = Arc<dyn Fn(&SessionId) -> Vec<SessionEvent> + Send + Sync>;
pub(crate) type DiscoveryInflightMap =
    HashMap<DiscoveryScopeKey, watch::Receiver<Option<std::result::Result<usize, String>>>>;

/// Typed errors for session lookup and on-disk history loading.
#[derive(Debug, Error)]
pub enum SessionError {
    #[error("session not found: {0}")]
    NotFound(SessionId),
    #[error("failed to load session history: {0}")]
    HistoryLoad(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ExternalActivityMeta {
    pub(crate) pid: Option<u32>,
    pub(crate) last_activity_at_ms: i64,
}

pub(crate) struct ActiveTurn {
    pub(crate) handle: TurnHandle,
    pub(crate) interrupted: Arc<AtomicBool>,
}

pub(crate) struct ManagedSession {
    pub(crate) summary: SessionSummary,
    pub(crate) ui_attached: bool,
    pub(crate) ctx_tracker: SingleTurnContextTracker,
    pub(crate) event_log: SessionEventLog,
    pub(crate) active_turn: Option<ActiveTurn>,
    pub(crate) turn_done_notify: Arc<Notify>,
    pub(crate) external_source_path: Option<PathBuf>,
    pub(crate) is_external_discovered: bool,
    pub(crate) history_loaded: bool,
    pub(crate) has_in_memory_turns: bool,
    pub(crate) persisted_events_pending: bool,
    pub(crate) last_accessed_seq: u64,
}

impl ManagedSession {
    pub(crate) fn sync_summary_ctx(&mut self) {
        self.summary.context_used_tokens = self.ctx_tracker.context_used_tokens;
        self.summary.context_window_tokens = self.ctx_tracker.context_window_tokens;
    }

    pub(crate) fn can_load_external_history(&self) -> bool {
        self.active_turn.is_none()
            && !self.has_in_memory_turns
            && (self.is_external_discovered
                || self
                    .summary
                    .external_session_id
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty()))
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

/// Filter options for listing sessions with visibility and workspace constraints.
#[derive(Debug, Clone, Default)]
pub struct SessionListFilter<'a> {
    pub engine: Option<EngineKind>,
    pub cwd: Option<&'a str>,
    pub include_hidden: bool,
    pub hidden_only: bool,
    pub workspace_id: Option<&'a WorkspaceId>,
}

/// Native Rust session manager coordinating all 8 BYO-CLI engines, ordered event logs,
/// single-turn CTX occupancy, 2-phase steering, lifecycle overrides, and UI detach safety.
pub struct SessionManager {
    pub(crate) sessions: Arc<Mutex<HashMap<SessionId, ManagedSession>>>,
    pub(crate) host_specs: HostSpecMap,
    pub(crate) session_overrides: Arc<StdRwLock<HashMap<SessionId, SessionOverrideRecord>>>,
    pub(crate) external_discovered_ids: Arc<StdRwLock<HashSet<SessionId>>>,
    pub(crate) dismissed_external_ids: Arc<StdRwLock<HashSet<SessionId>>>,
    pub(crate) running_local_external:
        StdRwLock<HashMap<(EngineKind, String), ExternalActivityMeta>>,
    pub(crate) running_external_refresh: Mutex<()>,
    pub(crate) running_remote_external:
        StdRwLock<HashMap<HostId, HashMap<(EngineKind, String), ExternalActivityMeta>>>,
    pub(crate) active_ui_session: Arc<StdRwLock<Option<SessionId>>>,
    pub(crate) session_modes: Arc<StdRwLock<HashMap<SessionId, String>>>,
    pub(crate) discovery_inflight: Arc<Mutex<DiscoveryInflightMap>>,
    pub(crate) discovery_timestamps: Arc<StdRwLock<HashMap<DiscoveryScopeKey, Instant>>>,
    pub(crate) external_history_sync_at: StdRwLock<HashMap<SessionId, Instant>>,
    pub(crate) turn_observer: Arc<StdRwLock<Option<TurnObserver>>>,
    pub(crate) persisted_events_loader: Arc<StdRwLock<Option<PersistedEventsLoader>>>,
    pub(crate) access_counter: AtomicU64,
    pub(crate) runtime: Arc<dyn EngineRuntime>,
    pub(crate) probe_cache: Arc<EngineProbeCache>,
}

impl Default for SessionManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SessionManager {
    pub fn new() -> Self {
        let host_specs = new_host_spec_map();
        let runtime = Arc::new(NativeCliRuntime::with_host_specs(Arc::clone(&host_specs)));
        Self::with_runtime_and_host_specs(runtime, Arc::new(EngineProbeCache::new()), host_specs)
    }

    pub fn with_runtime(
        runtime: Arc<dyn EngineRuntime>,
        probe_cache: Arc<EngineProbeCache>,
    ) -> Self {
        Self::with_runtime_and_host_specs(runtime, probe_cache, new_host_spec_map())
    }

    pub fn with_runtime_and_host_specs(
        runtime: Arc<dyn EngineRuntime>,
        probe_cache: Arc<EngineProbeCache>,
        host_specs: HostSpecMap,
    ) -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            host_specs,
            session_overrides: Arc::new(StdRwLock::new(HashMap::new())),
            external_discovered_ids: Arc::new(StdRwLock::new(HashSet::new())),
            dismissed_external_ids: Arc::new(StdRwLock::new(HashSet::new())),
            running_local_external: StdRwLock::new(HashMap::new()),
            running_external_refresh: Mutex::new(()),
            running_remote_external: StdRwLock::new(HashMap::new()),
            active_ui_session: Arc::new(StdRwLock::new(None)),
            session_modes: Arc::new(StdRwLock::new(HashMap::new())),
            discovery_inflight: Arc::new(Mutex::new(HashMap::new())),
            discovery_timestamps: Arc::new(StdRwLock::new(HashMap::new())),
            external_history_sync_at: StdRwLock::new(HashMap::new()),
            turn_observer: Arc::new(StdRwLock::new(None)),
            persisted_events_loader: Arc::new(StdRwLock::new(None)),
            access_counter: AtomicU64::new(1),
            runtime,
            probe_cache,
        }
    }

    pub(crate) fn next_access_seq(&self) -> u64 {
        self.access_counter.fetch_add(1, Ordering::Relaxed)
    }

    pub(crate) fn has_persisted_events_loader(&self) -> bool {
        self.persisted_events_loader
            .read()
            .ok()
            .is_some_and(|g| g.is_some())
    }

    pub fn set_persisted_events_loader(&self, loader: PersistedEventsLoader) {
        if let Ok(mut guard) = self.persisted_events_loader.write() {
            *guard = Some(loader);
        }
    }

    /// Registers a `HostSpec` on this manager's instance-scoped SSH registry (zero global state).
    pub fn register_host_spec(&self, spec: HostSpec) {
        let prev = self.lookup_host_spec(&spec.id);
        let spec_changed = prev.as_ref() != Some(&spec);
        let endpoint_changed = prev.as_ref().is_some_and(|old| {
            old.hostname != spec.hostname
                || old.port != spec.port
                || old.user != spec.user
                || old.proxy_jump != spec.proxy_jump
                || old.identity_file != spec.identity_file
                || !old.alias.eq_ignore_ascii_case(&spec.alias)
        });
        let host_id = spec.id.clone();
        let new_alias = spec.alias.trim().to_owned();
        let old_alias = prev.as_ref().map(|p| p.alias.trim().to_owned());

        if endpoint_changed {
            let _ = self.clear_remote_external_activity(&host_id);
            if let Some(ref alias) = old_alias
                && !alias.is_empty()
            {
                let _ = self.clear_remote_external_activity(&HostId::new(alias.clone()));
            }
        }

        insert_host_spec(&self.host_specs, spec);

        if spec_changed
            && let Ok(mut ts) = self.discovery_timestamps.write()
        {
            ts.retain(|k, _| {
                k.host != host_id
                    && (new_alias.is_empty() || !k.host.as_str().eq_ignore_ascii_case(&new_alias))
                    && old_alias
                        .as_deref()
                        .is_none_or(|oa| oa.is_empty() || !k.host.as_str().eq_ignore_ascii_case(oa))
            });
        }
        if endpoint_changed && !new_alias.is_empty() {
            let _ = self.clear_remote_external_activity(&HostId::new(new_alias));
        }
    }

    /// Removes a `HostSpec` from this manager's instance-scoped SSH registry.
    pub fn remove_host_spec(&self, host_id: &HostId) {
        let prev = self.lookup_host_spec(host_id);
        // Clear remote activity BEFORE removing `HostSpec` so alias <-> canonical ID equivalence resolves.
        let _ = self.clear_remote_external_activity(host_id);
        if let Some(ref spec) = prev {
            if &spec.id != host_id {
                let _ = self.clear_remote_external_activity(&spec.id);
            }
            let alias = spec.alias.trim();
            if !alias.is_empty() {
                let _ = self.clear_remote_external_activity(&HostId::new(alias.to_owned()));
            }
        }
        remove_host_spec_from(&self.host_specs, host_id);
        if let Some(ref spec) = prev
            && &spec.id != host_id
        {
            remove_host_spec_from(&self.host_specs, &spec.id);
        }
        if let Ok(mut ts) = self.discovery_timestamps.write() {
            ts.retain(|k, _| {
                if &k.host == host_id || k.host.as_str().eq_ignore_ascii_case(host_id.as_str()) {
                    return false;
                }
                if let Some(ref spec) = prev {
                    if k.host == spec.id
                        || k.host.as_str().eq_ignore_ascii_case(spec.id.as_str())
                        || (!spec.alias.trim().is_empty()
                            && k.host.as_str().eq_ignore_ascii_case(spec.alias.trim()))
                    {
                        return false;
                    }
                }
                true
            });
        }
    }

    /// Looks up an instance-scoped `HostSpec` registered on this `SessionManager`.
    pub fn lookup_host_spec(&self, host_id: &HostId) -> Option<HostSpec> {
        lookup_host_spec(&self.host_specs, host_id)
    }

    /// Returns a handle to this manager's instance-scoped `HostSpecMap`.
    pub fn host_specs(&self) -> &HostSpecMap {
        &self.host_specs
    }

    /// Seeds tombstoned external session IDs so previously deleted discovered sessions never resurrect.
    pub fn set_dismissed_external_ids<I>(&self, ids: I)
    where
        I: IntoIterator<Item = SessionId>,
    {
        if let Ok(mut guard) = self.dismissed_external_ids.write() {
            guard.clear();
            guard.extend(ids);
        }
    }

    /// Marks a session ID (and its external discovered ID if currently loaded) as permanently tombstoned
    /// so subsequent discovery scans or persisted hydrations never resurrect it.
    pub async fn mark_tombstoned(&self, session_id: &SessionId) {
        let ext_tombstone = {
            let guard = self.sessions.lock().await;
            guard.get(session_id).and_then(|s| {
                s.summary
                    .external_session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|e| !e.is_empty())
                    .map(|ext| discovered_session_id_for_host(&s.summary.host, s.summary.engine, ext))
            })
        };
        if let Ok(mut dismissed) = self.dismissed_external_ids.write() {
            dismissed.insert(session_id.clone());
            if let Some(ext_sid) = ext_tombstone {
                dismissed.insert(ext_sid);
            }
        }
    }

    /// Returns all currently tombstoned external session IDs in deterministic sorted order.
    pub fn dismissed_external_ids(&self) -> Vec<SessionId> {
        let mut out: Vec<SessionId> = self
            .dismissed_external_ids
            .read()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default();
        out.sort_by(|a, b| a.as_str().cmp(b.as_str()));
        out
    }

    pub fn set_turn_observer(&self, observer: TurnObserver) {
        if let Ok(mut guard) = self.turn_observer.write() {
            *guard = Some(observer);
        }
    }

    pub fn set_active_ui_session(&self, session_id: Option<SessionId>) {
        if let Ok(mut guard) = self.active_ui_session.write() {
            *guard = session_id;
        }
    }

    pub fn active_ui_session(&self) -> Option<SessionId> {
        self.active_ui_session.read().ok().and_then(|g| g.clone())
    }

    pub fn is_external_discovered(&self, id: &SessionId) -> bool {
        self.external_discovered_ids
            .read()
            .map(|g| g.contains(id))
            .unwrap_or(false)
    }

    pub fn probe_cache(&self) -> &Arc<EngineProbeCache> {
        &self.probe_cache
    }

    /// Returns the execution/permission mode configured for `session_id`, if any.
    pub fn session_mode(&self, session_id: &SessionId) -> Option<String> {
        self.session_modes
            .read()
            .ok()
            .and_then(|g| g.get(session_id).cloned())
    }

    /// Sets the execution/permission mode for `session_id` (wired to all 8 engine adapters).
    pub fn set_session_mode(&self, session_id: SessionId, mode: String) {
        if let Ok(mut g) = self.session_modes.write() {
            g.insert(session_id, mode);
        }
    }

    /// Resolves live external activity metadata across local and remote SSH engines,
    /// handling case-insensitive UUID matching, `ext:`/`ext-ssh:` fallback IDs, and
    /// remote `HostSpec` alias / endpoint equivalence.
    pub(crate) fn lookup_live_external_meta(
        &self,
        summary: &SessionSummary,
    ) -> Option<ExternalActivityMeta> {
        if let Some(exact) = self.external_activity_meta(summary) {
            return Some(exact);
        }
        let ext_id = summary
            .external_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| extract_external_id_from_deterministic_sid(&summary.id, summary.engine))?;

        if summary.host.is_local() {
            let running = self.running_local_external.read().ok()?;
            if let Some(hit) = running.get(&(summary.engine, ext_id.to_owned())).copied() {
                return Some(hit);
            }
            running.iter().find_map(|((eng, id), meta)| {
                (*eng == summary.engine && id.eq_ignore_ascii_case(ext_id)).then_some(*meta)
            })
        } else {
            let running = self.running_remote_external.read().ok()?;
            let target_spec = self.lookup_host_spec(&summary.host);
            for (rk, host_map) in running.iter() {
                if !self.hosts_match_for_live_activity(rk, &summary.host, target_spec.as_ref()) {
                    continue;
                }
                if let Some(hit) = host_map.get(&(summary.engine, ext_id.to_owned())).copied() {
                    return Some(hit);
                }
                if let Some(hit) = host_map.iter().find_map(|((eng, id), meta)| {
                    (*eng == summary.engine && id.eq_ignore_ascii_case(ext_id)).then_some(*meta)
                }) {
                    return Some(hit);
                }
            }
            None
        }
    }

    fn hosts_match_for_live_activity(
        &self,
        candidate: &HostId,
        target: &HostId,
        target_spec: Option<&HostSpec>,
    ) -> bool {
        if candidate == target || candidate.as_str().eq_ignore_ascii_case(target.as_str()) {
            return true;
        }
        if candidate.is_local() || target.is_local() {
            return false;
        }
        let cand_spec = self.lookup_host_spec(candidate);
        if let Some(ts) = target_spec {
            if ts.id == *candidate
                || ts.id.as_str().eq_ignore_ascii_case(candidate.as_str())
                || (!ts.alias.trim().is_empty()
                    && ts.alias.trim().eq_ignore_ascii_case(candidate.as_str()))
                || (!ts.hostname.trim().is_empty()
                    && ts.hostname.trim().eq_ignore_ascii_case(candidate.as_str()))
            {
                return true;
            }
            if let Some(ref cs) = cand_spec {
                if cs.id == ts.id {
                    return true;
                }
                if !cs.hostname.trim().is_empty()
                    && cs.hostname.trim().eq_ignore_ascii_case(ts.hostname.trim())
                    && cs.port == ts.port
                    && cs.user == ts.user
                {
                    return true;
                }
            }
        } else if let Some(cs) = cand_spec {
            if cs.id == *target
                || cs.id.as_str().eq_ignore_ascii_case(target.as_str())
                || (!cs.alias.trim().is_empty()
                    && cs.alias.trim().eq_ignore_ascii_case(target.as_str()))
                || (!cs.hostname.trim().is_empty()
                    && cs.hostname.trim().eq_ignore_ascii_case(target.as_str()))
            {
                return true;
            }
        }
        false
    }

    /// Scrubs any residual `Running` state or stale `pid` on a `ManagedSession` when neither an
    /// in-process turn, an attached native PTY, nor an external live turn is active.
    pub(crate) fn heal_idle_managed_session(&self, session: &mut ManagedSession) {
        if session.active_turn.is_none()
            && session.summary.pty_terminal_id.is_none()
            && self.lookup_live_external_meta(&session.summary).is_none()
        {
            session.summary.pid = None;
            if session.summary.state == SessionState::Running {
                session.summary.state = SessionState::Idle;
            }
        }
    }

    /// Projects a `ManagedSession` into an up-to-date `SessionSummary` with authoritative
    /// `Running`/`Idle` state, live `pid`, and monotonic `last_activity_at_ms`.
    pub(crate) fn project_managed_summary(&self, session: &ManagedSession) -> SessionSummary {
        let mut summary = session.summary.clone();
        if let Some(meta) = self.lookup_live_external_meta(&summary) {
            summary.state = SessionState::Running;
            summary.pid = if summary.pty_terminal_id.is_some() {
                summary.pid.or(meta.pid)
            } else {
                meta.pid
            };
            let eff_ts = if meta.last_activity_at_ms > 0 {
                meta.last_activity_at_ms
            } else {
                summary.updated_at_ms
            };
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
        } else if session.active_turn.is_some() {
            summary.state = SessionState::Running;
            if summary.pty_terminal_id.is_none() {
                summary.pid = None;
            }
            if summary.last_activity_at_ms.is_none() && summary.updated_at_ms > 0 {
                summary.last_activity_at_ms = Some(summary.updated_at_ms);
            }
        } else if summary.pty_terminal_id.is_none() {
            summary.pid = None;
            if summary.state == SessionState::Running {
                summary.state = SessionState::Idle;
            }
        }
        summary
    }

    /// Synchronizes an attached native Agent PTY's `terminal_id`, `pid`, and `last_activity_at_ms`
    /// into the in-memory `ManagedSession` summary.
    pub async fn attach_pty_state(
        &self,
        session_id: &SessionId,
        terminal_id: TerminalId,
        pid: Option<u32>,
        last_activity_at_ms: i64,
    ) -> Option<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let managed = guard.get_mut(session_id)?;
        managed.summary.runtime_mode = Some(SessionRuntimeMode::NativePty);
        managed.summary.pty_terminal_id = Some(terminal_id);
        managed.summary.pid = pid;
        if last_activity_at_ms > 0 {
            managed.summary.last_activity_at_ms = Some(
                managed
                    .summary
                    .last_activity_at_ms
                    .map_or(last_activity_at_ms, |prev| prev.max(last_activity_at_ms)),
            );
        }
        Some(self.project_managed_summary(managed))
    }

    /// Clears residual `pty_terminal_id = None` and dead `pid = None` in `SessionManager` memory
    /// when a managed Agent PTY exits, while preserving any active headless or external turn.
    pub async fn clear_exited_pty_state(&self, session_id: &SessionId) -> Option<SessionSummary> {
        let mut guard = self.sessions.lock().await;
        let managed = guard.get_mut(session_id)?;
        managed.summary.pty_terminal_id = None;
        let ext_meta = self.lookup_live_external_meta(&managed.summary);
        if managed.active_turn.is_none() {
            if let Some(meta) = ext_meta {
                managed.summary.state = SessionState::Running;
                managed.summary.pid = meta.pid;
                if meta.last_activity_at_ms > 0 {
                    managed.summary.last_activity_at_ms = Some(
                        managed
                            .summary
                            .last_activity_at_ms
                            .map_or(meta.last_activity_at_ms, |prev| {
                                prev.max(meta.last_activity_at_ms)
                            }),
                    );
                    if meta.last_activity_at_ms > managed.summary.updated_at_ms {
                        managed.summary.updated_at_ms = meta.last_activity_at_ms;
                    }
                }
            } else {
                managed.summary.pid = None;
                if managed.summary.state == SessionState::Running {
                    managed.summary.state = SessionState::Idle;
                }
            }
        } else {
            managed.summary.pid = ext_meta.and_then(|m| m.pid);
        }
        Some(self.project_managed_summary(managed))
    }

    /// Builds a `NativePtyLaunchSpec` for a managed session using this manager's instance-scoped `host_specs`.
    pub async fn native_pty_launch_spec(&self, session_id: &SessionId) -> Option<NativePtyLaunchSpec> {
        let summary = self.get(session_id).await?;
        let host_spec = self.lookup_host_spec(&summary.host);
        let mode = self.session_mode(session_id);
        let src_path = summary.source_path.as_deref().map(std::path::Path::new);
        let mut spec = build_native_pty_launch_spec(
            summary.engine,
            &summary.cwd,
            &summary.host,
            host_spec.as_ref(),
            summary.external_session_id.as_deref(),
            summary.model.as_deref(),
            summary.effort,
            mode.as_deref(),
            summary.custom_title.as_deref(),
            src_path,
        );
        if summary.engine == EngineKind::Codex
            && summary.host.is_local()
            && summary.external_session_id.is_none()
        {
            match crate::adapters::codex::prepare_pty_thread(
                &spec, summary.effective_title(), mode.as_deref(),
            ).await {
                Ok(native_id) => {
                    spec.args.splice(0..0, ["resume".to_owned(), native_id.clone()]);
                    spec.preassigned_external_id = Some(native_id);
                }
                Err(err) => {
                    #[cfg(debug_assertions)]
                    eprintln!("Codex CLI thread could not be prepared: {err:#}");
                    #[cfg(not(debug_assertions))]
                    let _ = err;
                }
            }
        }
        Some(spec)
    }

    pub(crate) fn evict_idle_event_logs(
        sessions: &mut HashMap<SessionId, ManagedSession>,
        keep_id: &SessionId,
        active_ui: Option<&SessionId>,
        has_persisted_loader: bool,
    ) {
        let mut candidates: Vec<(SessionId, u64)> = sessions
            .iter()
            .filter(|(id, s)| {
                *id != keep_id
                    && active_ui != Some(*id)
                    && s.active_turn.is_none()
                    && s.summary.state != SessionState::Running
                    && !s.event_log.events.is_empty()
                    && (s.is_external_discovered || has_persisted_loader)
            })
            .map(|(id, s)| (id.clone(), s.last_accessed_seq))
            .collect();

        if candidates.len() <= MAX_IDLE_LOADED_SESSIONS {
            return;
        }
        candidates.sort_by_key(|(_, seq)| *seq);
        let to_evict = candidates.len() - MAX_IDLE_LOADED_SESSIONS;
        for (id, _) in candidates.into_iter().take(to_evict) {
            if let Some(session) = sessions.get_mut(&id) {
                session.event_log = SessionEventLog::new(id.clone());
                session.has_in_memory_turns = false;
                if session.can_load_external_history() {
                    session.history_loaded = false;
                }
                if has_persisted_loader {
                    session.persisted_events_pending = true;
                }
            }
        }
    }
}

pub(crate) fn is_generic_session_title(engine: EngineKind, raw: &str) -> bool {
    let t = raw.trim();
    if t.is_empty() {
        return true;
    }
    let low = t.to_ascii_lowercase();
    if matches!(
        low.as_str(),
        "claude"
            | "claude code"
            | "claude session"
            | "claude code session"
            | "codex"
            | "openai codex"
            | "chatgpt"
            | "codex session"
            | "kilo"
            | "kilo code"
            | "kilo session"
            | "kilo code session"
            | "opencode"
            | "open code"
            | "opencode session"
            | "dsh"
            | "deepseek"
            | "deepseek harness"
            | "dsh session"
            | "deepseek harness session"
            | "antigravity"
            | "antigravity cli"
            | "antigravity ide"
            | "gemini"
            | "gemini cli"
            | "antigravity session"
            | "cline"
            | "claude dev"
            | "cline session"
            | "pi"
            | "pi coding agent"
            | "pi session"
            | "new chat"
            | "new session"
            | "new conversation"
            | "untitled"
            | "untitled session"
            | "untitled conversation"
            | "agent session"
            | "conversation"
            | "chat"
    ) {
        return true;
    }
    if low.starts_with("new session - ") || low.starts_with("new chat - ") {
        return true;
    }
    let disp_session = format!("{} session", engine.display_name().to_ascii_lowercase());
    let kind_session = format!("{} session", engine.as_str().to_ascii_lowercase());
    if low == disp_session || low == kind_session {
        return true;
    }
    for prefix in [
        "claude session ",
        "codex session ",
        "kilo session ",
        "opencode session ",
        "dsh session ",
        "antigravity session ",
        "cline session ",
        "pi session ",
    ] {
        if let Some(rest) = low.strip_prefix(prefix)
            && !rest.is_empty()
            && rest.len() <= 16
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return true;
        }
    }
    false
}

pub(crate) fn extract_external_id_from_deterministic_sid(
    sid: &SessionId,
    engine: EngineKind,
) -> Option<&str> {
    let raw = sid.as_str();
    let engine_tag = engine.as_str();
    if let Some(rest) = raw.strip_prefix("ext:") {
        if let Some(after_eng) = rest.strip_prefix(engine_tag).and_then(|s| s.strip_prefix(':')) {
            let trimmed = after_eng.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
        let marker = format!(":{engine_tag}:");
        if let Some(pos) = rest.find(&marker) {
            let trimmed = rest[pos + marker.len()..].trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
        return None;
    }
    if let Some(rest) = raw.strip_prefix("ext-ssh:") {
        let marker = format!(":{engine_tag}:");
        let pos = rest.find(&marker)?;
        let after_eng = &rest[pos + marker.len()..];
        let trimmed = after_eng.trim();
        return (!trimmed.is_empty()).then_some(trimmed);
    }
    None
}

pub(crate) fn normalize_session_model_and_effort(
    engine: EngineKind,
    raw_model: &str,
    explicit_effort: Option<ThinkingEffort>,
) -> (String, Option<ThinkingEffort>) {
    match engine {
        EngineKind::Antigravity => {
            normalize_antigravity_model_and_effort(raw_model, explicit_effort)
        }
        EngineKind::Claude => normalize_claude_model_and_effort(raw_model, explicit_effort),
        _ => (raw_model.trim().to_owned(), explicit_effort),
    }
}
