use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex as StdMutex, OnceLock, RwLock as StdRwLock};
use std::time::Instant;

use aexus_contract::{
    EngineKind, HostId, SessionEvent, SessionEventKind, SessionId, SessionOverrideRecord,
    SessionRuntimeMode, SessionState, SessionSummary,
};
use tokio::sync::{Notify, watch};

use crate::discovery::local::codex_state::{
    codex_home, running_codex_sessions, thread_writer_active,
};
use crate::discovery::local::{
    DiscoveredSession, HistoryRole, LocalLiveSessionActivity, default_home_cwd,
    discover_all_local_sessions, discover_local_live_sessions,
    discover_local_sessions_for_engine, discovered_session_id_for_host, load_discovered_history,
    local_session_writer_active,
};
use crate::discovery::remote::{
    RemoteLiveSessionActivity, discover_remote_sessions_with_spec,
    load_remote_discovered_history_with_spec,
};
use crate::usage::SingleTurnContextTracker;

use super::event_log::{SessionEventLog, estimate_events_tokens};
use super::overrides::{apply_override_to_summary, find_override};
use super::{
    CachedRemoteDiscoveredSession, DiscoveryScopeKey, ExternalActivityMeta,
    LOCAL_DISCOVERY_SCOPE_TTL, MAX_CACHED_REMOTE_DISCOVERED, ManagedSession,
    REMOTE_DISCOVERY_SCOPE_TTL, SessionError, SessionManager,
};

const LIVE_ACTIVITY_TS_SIGNIFICANT_DELTA_MS: i64 = 1_500;

fn same_activity_entry(prev: &ExternalActivityMeta, next: &ExternalActivityMeta) -> bool {
    prev.pid == next.pid
        && next
            .last_activity_at_ms
            .saturating_sub(prev.last_activity_at_ms)
            .abs()
            < LIVE_ACTIVITY_TS_SIGNIFICANT_DELTA_MS
}

fn is_placeholder_cwd(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.is_empty() || trimmed == "~" || trimmed == "."
}

fn trim_trailing_slashes(raw: &str) -> &str {
    let t = raw.trim();
    if t == "/" {
        "/"
    } else {
        t.trim_end_matches('/')
    }
}

fn is_placeholder_or_home_cwd(raw: &str, local_home: &str) -> bool {
    if is_placeholder_cwd(raw) {
        return true;
    }
    let norm = trim_trailing_slashes(raw);
    if norm == "/" || norm == "/root" {
        return true;
    }
    if !local_home.is_empty() && norm == trim_trailing_slashes(local_home) {
        return true;
    }
    for prefix in ["/home/", "/Users/"] {
        if let Some(rest) = norm.strip_prefix(prefix)
            && !rest.is_empty()
            && !rest.contains('/')
        {
            return true;
        }
    }
    false
}

pub(crate) fn should_upgrade_cwd(existing_cwd: &str, incoming_cwd: &str, local_home: &str) -> bool {
    let inc = incoming_cwd.trim();
    if inc.is_empty() || is_placeholder_cwd(inc) {
        return false;
    }
    if existing_cwd.trim().is_empty() || is_placeholder_cwd(existing_cwd) {
        return true;
    }
    is_placeholder_or_home_cwd(existing_cwd, local_home)
        && !is_placeholder_or_home_cwd(inc, local_home)
}

fn is_transcript_jsonl_path(path: &Path) -> bool {
    let s = path.to_string_lossy().to_ascii_lowercase();
    s.ends_with(".jsonl") || s.ends_with(".jsonl.zstd") || s.ends_with(".jsonl.zst")
}

fn is_projcache_json_path(path: &Path) -> bool {
    let s = path.to_string_lossy().to_ascii_lowercase();
    s.ends_with(".json")
        && (s.contains("/projcache/")
            || s.contains("\\projcache\\")
            || s.starts_with("projcache/"))
}

fn should_replace_external_source_path(existing: Option<&Path>, incoming: &Path) -> bool {
    let Some(prev) = existing else {
        return true;
    };
    if prev == incoming {
        return false;
    }
    if is_transcript_jsonl_path(prev)
        && (is_projcache_json_path(incoming)
            || incoming
                .to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(".json"))
    {
        return false;
    }
    true
}

fn codex_lock_pid_cache() -> &'static StdMutex<HashMap<String, u32>> {
    static CACHE: OnceLock<StdMutex<HashMap<String, u32>>> = OnceLock::new();
    CACHE.get_or_init(|| StdMutex::new(HashMap::new()))
}

#[cfg(unix)]
fn unix_pid_is_alive(pid: u32) -> bool {
    if pid <= 1 || pid == std::process::id() {
        return false;
    }
    let Ok(pid_i32) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: `kill(pid, 0)` performs a read-only existence check without sending any signal.
    let rc = unsafe { libc::kill(pid_i32, 0) };
    rc == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(target_os = "linux")]
fn probe_lock_holder_pid_os(lock_path: &Path) -> Option<u32> {
    let canon = std::fs::canonicalize(lock_path).unwrap_or_else(|_| lock_path.to_path_buf());
    let self_pid = std::process::id();
    // SAFETY: `geteuid` has no preconditions.
    let my_uid = unsafe { libc::geteuid() };
    let entries = std::fs::read_dir("/proc").ok()?;
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Ok(pid) = name.parse::<u32>() else {
            continue;
        };
        if pid <= 1 || pid == self_pid {
            continue;
        }
        use std::os::unix::fs::MetadataExt as _;
        if entry.metadata().ok().is_none_or(|m| m.uid() != my_uid) {
            continue;
        }
        let Ok(fds) = std::fs::read_dir(entry.path().join("fd")) else {
            continue;
        };
        for fd in fds.flatten() {
            if let Ok(target) = std::fs::read_link(fd.path())
                && (target == canon || target == lock_path)
            {
                return Some(pid);
            }
        }
    }
    None
}

#[cfg(all(unix, not(target_os = "linux")))]
fn probe_lock_holder_pid_os(lock_path: &Path) -> Option<u32> {
    use std::os::unix::process::CommandExt as _;
    use std::process::{Command, Stdio};

    let canon = std::fs::canonicalize(lock_path).unwrap_or_else(|_| lock_path.to_path_buf());
    let self_pid = std::process::id();
    let mut cmd = Command::new("lsof");
    cmd.args(["-w", "-nP", "-Fp", "--"])
        .arg(&canon)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0);
    let out = cmd.output().ok()?;
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        if let Some(rest) = line.strip_prefix('p')
            && let Ok(pid) = rest.trim().parse::<u32>()
            && pid > 1
            && pid != self_pid
        {
            return Some(pid);
        }
    }
    None
}

#[cfg(unix)]
fn fallback_live_codex_pid() -> Option<u32> {
    use std::os::unix::process::CommandExt as _;
    use std::process::{Command, Stdio};

    let self_pid = std::process::id();
    // SAFETY: `geteuid` has no preconditions.
    let my_uid = unsafe { libc::geteuid() };
    let mut cmd = Command::new("ps");
    cmd.args(["-axo", "uid=,pid=,command="])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0);
    let out = cmd.output().ok()?;
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let mut parts = line.split_whitespace();
        let Some(uid_str) = parts.next() else {
            continue;
        };
        let Some(pid_str) = parts.next() else {
            continue;
        };
        let Ok(uid) = uid_str.parse::<u32>() else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        if uid != my_uid || pid <= 1 || pid == self_pid {
            continue;
        }
        let rest_low = parts.collect::<Vec<_>>().join(" ").to_ascii_lowercase();
        if rest_low.contains("codex (aperitif)") || rest_low.contains("--type=renderer") {
            continue;
        }
        if rest_low.contains("codex") {
            return Some(pid);
        }
    }
    None
}

fn resolve_codex_lock_holder_pid(ext_id: &str, fallback_codex_pid: Option<u32>) -> Option<u32> {
    #[cfg(unix)]
    {
        if let Ok(guard) = codex_lock_pid_cache().lock()
            && let Some(&cached) = guard.get(ext_id)
            && unix_pid_is_alive(cached)
        {
            return Some(cached);
        }
        let probed = dirs::home_dir()
            .map(|h| {
                codex_home(&h)
                    .join("thread-writer-locks")
                    .join(format!("{ext_id}.lock"))
            })
            .filter(|p| p.is_file())
            .and_then(|p| probe_lock_holder_pid_os(&p))
            .or(fallback_codex_pid)
            .or_else(fallback_live_codex_pid);
        if let Some(pid) = probed
            && let Ok(mut guard) = codex_lock_pid_cache().lock()
        {
            if guard.len() >= 64 && !guard.contains_key(ext_id) {
                guard.clear();
            }
            guard.insert(ext_id.to_owned(), pid);
        }
        probed
    }
    #[cfg(not(unix))]
    {
        let _ = ext_id;
        let _ = codex_lock_pid_cache;
        let _ = codex_home;
        fallback_codex_pid
    }
}

impl SessionManager {
    fn remote_hosts_equivalent(&self, a: &HostId, b: &HostId) -> bool {
        if a == b {
            return true;
        }
        if a.is_local() || b.is_local() {
            return false;
        }
        if a.as_str().eq_ignore_ascii_case(b.as_str()) {
            return true;
        }
        let Some(spec_a) = self.lookup_host_spec(a) else {
            return false;
        };
        if spec_a.id == *b
            || spec_a.id.as_str().eq_ignore_ascii_case(b.as_str())
            || spec_a.alias.eq_ignore_ascii_case(b.as_str())
        {
            return true;
        }
        self.lookup_host_spec(b)
            .is_some_and(|spec_b| spec_b.id == spec_a.id)
    }

    /// Refreshes live external/WebView session activity across all 8 local CLI engines.
    pub async fn refresh_running_external_sessions(&self) -> bool {
        let _refresh = self.running_external_refresh.lock().await;
        let live_items = match tokio::task::spawn_blocking(|| {
            let local_home = default_home_cwd();
            let mut items = discover_local_live_sessions();
            let fallback_codex_pid = items
                .iter()
                .find(|it| it.session.engine == EngineKind::Codex && it.pid.is_some())
                .and_then(|it| it.pid);
            if let Some(codex_sessions) = running_codex_sessions() {
                for session in codex_sessions {
                    if let Some(existing) = items.iter_mut().find(|it| {
                        it.session.engine == session.engine
                            && it.session.external_session_id == session.external_session_id
                    }) {
                        if existing.pid.is_none() {
                            existing.pid = resolve_codex_lock_holder_pid(
                                &session.external_session_id,
                                fallback_codex_pid,
                            );
                        }
                        if session.updated_at_ms > existing.session.updated_at_ms {
                            existing.session.updated_at_ms = session.updated_at_ms;
                        }
                        if session.updated_at_ms > existing.last_activity_at_ms {
                            existing.last_activity_at_ms = session.updated_at_ms;
                        }
                        if let Some(ref inc_path) = session.source_path
                            && should_replace_external_source_path(
                                existing.session.source_path.as_deref(),
                                inc_path,
                            )
                        {
                            existing.session.source_path = Some(inc_path.clone());
                        }
                        if should_upgrade_cwd(&existing.session.cwd, &session.cwd, &local_home) {
                            existing.session.cwd = session.cwd.trim().to_owned();
                        }
                        if super::is_generic_session_title(
                            existing.session.engine,
                            &existing.session.title,
                        ) && !super::is_generic_session_title(session.engine, &session.title)
                        {
                            existing.session.title = session.title;
                        }
                    } else {
                        let resolved_pid = resolve_codex_lock_holder_pid(
                            &session.external_session_id,
                            fallback_codex_pid,
                        );
                        let last_activity_at_ms = session.updated_at_ms;
                        items.push(LocalLiveSessionActivity {
                            session,
                            pid: resolved_pid,
                            last_activity_at_ms,
                        });
                    }
                }
            }
            items
        })
        .await
        {
            Ok(items) => items,
            Err(_) => {
                // A failed probe does not prove a turn is running. Do not retain a stale
                // positive indefinitely; a later successful sample will restore it.
                let (changed, ended_keys) = {
                    let mut running = self
                        .running_local_external
                        .write()
                        .unwrap_or_else(|e| e.into_inner());
                    let ended: Vec<(EngineKind, String)> = running.keys().cloned().collect();
                    let non_empty = !running.is_empty();
                    running.clear();
                    (non_empty, ended)
                };
                if !ended_keys.is_empty() {
                    self.invalidate_completed_external_histories(&HostId::local(), &ended_keys)
                        .await;
                }
                return changed;
            }
        };

        self.apply_local_external_activity(live_items).await
    }

    /// Replaces the local external live-activity table with `live_items`, merging discovered
    /// metadata and invalidating cached transcripts for sessions whose external turn just completed.
    pub async fn set_local_external_activity(
        &self,
        live_items: Vec<LocalLiveSessionActivity>,
    ) -> bool {
        let _refresh = self.running_external_refresh.lock().await;
        self.apply_local_external_activity(live_items).await
    }

    async fn apply_local_external_activity(
        &self,
        live_items: Vec<LocalLiveSessionActivity>,
    ) -> bool {
        let prev_snapshot: HashMap<(EngineKind, String), ExternalActivityMeta> = self
            .running_local_external
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let mut next_map: HashMap<(EngineKind, String), ExternalActivityMeta> =
            HashMap::with_capacity(live_items.len());
        let mut sessions = Vec::with_capacity(live_items.len());

        for LocalLiveSessionActivity {
            mut session,
            pid,
            last_activity_at_ms,
        } in live_items
        {
            let ext_id = session.external_session_id.trim().to_owned();
            if ext_id.is_empty() {
                continue;
            }
            session.external_session_id = ext_id.clone();
            let raw_effective_ts = last_activity_at_ms.max(session.updated_at_ms);
            let key = (session.engine, ext_id);
            let candidate = ExternalActivityMeta {
                pid,
                last_activity_at_ms: raw_effective_ts,
            };
            let debounced_ts = if let Some(prev) = prev_snapshot.get(&key)
                && same_activity_entry(prev, &candidate)
            {
                prev.last_activity_at_ms
            } else {
                raw_effective_ts
            };
            if debounced_ts > session.updated_at_ms {
                session.updated_at_ms = debounced_ts;
            }
            next_map
                .entry(key)
                .and_modify(|prev| {
                    if prev.pid.is_none() {
                        prev.pid = pid;
                    }
                    prev.last_activity_at_ms = prev.last_activity_at_ms.max(debounced_ts);
                })
                .or_insert(ExternalActivityMeta {
                    pid,
                    last_activity_at_ms: debounced_ts,
                });
            sessions.push(session);
        }

        // Publish `running_local_external` BEFORE merging `sessions` so `merge_discovered_into_map`
        // (and any concurrent static `discover_local_sessions` finishing right after) sees the live
        // running overlay immediately and never clobbers `Running` state or `pid`.
        let (activity_changed, ended_keys) = {
            let mut running = self
                .running_local_external
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let ended: Vec<(EngineKind, String)> = running
                .keys()
                .filter(|k| !next_map.contains_key(*k))
                .cloned()
                .collect();
            let same_activity = running.len() == next_map.len()
                && running
                    .iter()
                    .all(|(k, v)| next_map.get(k).is_some_and(|nv| same_activity_entry(v, nv)));
            *running = next_map;
            (!same_activity, ended)
        };

        let updated = self.merge_discovered_sessions(sessions).await;

        if !ended_keys.is_empty() {
            self.invalidate_completed_external_histories(&HostId::local(), &ended_keys)
                .await;
        }
        activity_changed || updated > 0
    }

    /// Backward-compatible entry point delegating to [`Self::refresh_running_external_sessions`].
    pub async fn refresh_running_codex_sessions(&self) -> bool {
        self.refresh_running_external_sessions().await
    }

    pub(crate) fn external_activity_meta(
        &self,
        summary: &SessionSummary,
    ) -> Option<ExternalActivityMeta> {
        let ext_id = summary
            .external_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let key = (summary.engine, ext_id.to_owned());
        if summary.host.is_local() {
            self.running_local_external
                .read()
                .ok()
                .and_then(|running| running.get(&key).copied())
        } else {
            self.running_remote_external.read().ok().and_then(|running| {
                running
                    .get(&summary.host)
                    .and_then(|host_map| host_map.get(&key).copied())
                    .or_else(|| {
                        running.iter().find_map(|(rk, host_map)| {
                            self.remote_hosts_equivalent(rk, &summary.host)
                                .then(|| host_map.get(&key).copied())
                                .flatten()
                        })
                    })
            })
        }
    }

    /// Returns `true` when `summary` currently has an active external CLI/WebView turn on its host.
    pub fn external_session_running(&self, summary: &SessionSummary) -> bool {
        self.external_activity_meta(summary).is_some()
    }

    /// Returns `true` when `summary` has a live external turn whose transcript may be incrementally
    /// reloaded after `RUNNING_EXTERNAL_HISTORY_REFRESH_INTERVAL`.
    pub(crate) fn should_refresh_running_external_history(
        &self,
        id: &SessionId,
        summary: &SessionSummary,
    ) -> bool {
        if !self.external_session_running(summary) {
            return false;
        }
        self.external_history_sync_at
            .read()
            .ok()
            .and_then(|g| g.get(id).copied())
            .is_none_or(|last| last.elapsed() >= super::RUNNING_EXTERNAL_HISTORY_REFRESH_INTERVAL)
    }

    /// Returns the live OS process ID driving `summary`'s external turn when known.
    pub fn external_session_pid(&self, summary: &SessionSummary) -> Option<u32> {
        self.external_activity_meta(summary).and_then(|m| m.pid)
    }

    /// Backward-compatible external running query across all 8 engines for UI & CLI callers.
    pub fn codex_session_running(&self, summary: &SessionSummary) -> bool {
        self.external_session_running(summary)
    }

    /// Strictly checks whether a `Codex` session has an active cross-client writer lock or turn.
    pub fn codex_writer_active(&self, summary: &SessionSummary) -> bool {
        if summary.engine != EngineKind::Codex {
            return false;
        }
        if !summary.host.is_local() {
            return self.external_session_running(summary);
        }
        self.external_session_running(summary)
            || summary
                .external_session_id
                .as_deref()
                .is_some_and(thread_writer_active)
    }

    /// Checks whether any of the 8 engines currently holds an active external writer/turn on `summary`.
    pub fn external_writer_active(&self, summary: &SessionSummary) -> bool {
        if summary.engine == EngineKind::Codex {
            return self.codex_writer_active(summary);
        }
        if !summary.host.is_local() {
            return self.external_session_running(summary);
        }
        if self.external_session_running(summary) {
            return true;
        }
        let Some(ext_id) = summary
            .external_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return false;
        };
        let src_path = summary.source_path.as_deref().map(std::path::Path::new);
        local_session_writer_active(summary.engine, ext_id, src_path)
    }

    /// Replaces one remote host's live external session activity across all 8 engines,
    /// preserving optional remote process IDs and live activity timestamps.
    pub async fn update_remote_live_activity(
        &self,
        host: &HostId,
        live_items: Vec<RemoteLiveSessionActivity>,
    ) -> bool {
        let prev_remote_snapshot: HashMap<(EngineKind, String), ExternalActivityMeta> = {
            let running = self
                .running_remote_external
                .read()
                .unwrap_or_else(|e| e.into_inner());
            let mut combined = running.get(host).cloned().unwrap_or_default();
            for (rk, alias_map) in running.iter() {
                if rk != host && self.remote_hosts_equivalent(rk, host) {
                    for (k, v) in alias_map {
                        combined.entry(k.clone()).or_insert(*v);
                    }
                }
            }
            combined
        };
        let mut next_map: HashMap<(EngineKind, String), ExternalActivityMeta> =
            HashMap::with_capacity(live_items.len());
        let mut clean_sessions = Vec::with_capacity(live_items.len());
        for RemoteLiveSessionActivity {
            mut session,
            pid,
            last_activity_at_ms,
        } in live_items
        {
            let ext_id = session.external_session_id.trim().to_owned();
            if ext_id.is_empty() {
                continue;
            }
            session.external_session_id = ext_id.clone();
            let raw_effective_ts = last_activity_at_ms.max(session.updated_at_ms);
            let key = (session.engine, ext_id);
            let candidate = ExternalActivityMeta {
                pid,
                last_activity_at_ms: raw_effective_ts,
            };
            let debounced_ts = if let Some(prev) = prev_remote_snapshot.get(&key)
                && same_activity_entry(prev, &candidate)
            {
                prev.last_activity_at_ms
            } else {
                raw_effective_ts
            };
            if debounced_ts > session.updated_at_ms {
                session.updated_at_ms = debounced_ts;
            }
            next_map
                .entry(key)
                .and_modify(|prev| {
                    if prev.pid.is_none() {
                        prev.pid = pid;
                    }
                    prev.last_activity_at_ms = prev.last_activity_at_ms.max(debounced_ts);
                })
                .or_insert(ExternalActivityMeta {
                    pid,
                    last_activity_at_ms: debounced_ts,
                });
            clean_sessions.push(session);
        }

        // Publish `running_remote_external` BEFORE merging `clean_sessions` so `merge_discovered_into_map`
        // (and any concurrent static `discover_remote_sessions` finishing right after) sees the live
        // running overlay immediately and never clobbers `Running` state or `pid`.
        let (activity_changed, ended_keys) = {
            let mut running = self
                .running_remote_external
                .write()
                .unwrap_or_else(|e| e.into_inner());
            let alias_keys: Vec<HostId> = running
                .keys()
                .filter(|rk| *rk != host && self.remote_hosts_equivalent(rk, host))
                .cloned()
                .collect();
            let mut prev_combined: HashMap<(EngineKind, String), ExternalActivityMeta> =
                running.get(host).cloned().unwrap_or_default();
            let had_prev_entry = running.contains_key(host) || !alias_keys.is_empty();
            for ak in &alias_keys {
                if let Some(alias_map) = running.remove(ak) {
                    for (k, v) in alias_map {
                        prev_combined.entry(k).or_insert(v);
                    }
                }
            }
            let ended: Vec<(EngineKind, String)> = prev_combined
                .keys()
                .filter(|k| !next_map.contains_key(*k))
                .cloned()
                .collect();
            let changed = if next_map.is_empty() {
                let removed_exact = running.remove(host).is_some();
                (removed_exact || !alias_keys.is_empty()) && !prev_combined.is_empty()
            } else if had_prev_entry {
                let same = prev_combined.len() == next_map.len()
                    && prev_combined
                        .iter()
                        .all(|(k, v)| next_map.get(k).is_some_and(|nv| same_activity_entry(v, nv)));
                running.insert(host.clone(), next_map);
                !same
            } else {
                running.insert(host.clone(), next_map);
                true
            };
            (changed, ended)
        };

        let updated = self
            .merge_discovered_sessions_for_host(host.clone(), clean_sessions)
            .await;

        if !ended_keys.is_empty() {
            self.invalidate_completed_external_histories(host, &ended_keys)
                .await;
        }
        activity_changed || updated > 0
    }

    /// Replaces one remote host's live external session activity across all 8 engines.
    pub async fn update_remote_external_activity(
        &self,
        host: &HostId,
        sessions: Vec<DiscoveredSession>,
    ) -> bool {
        let items = sessions
            .into_iter()
            .map(|s| {
                let last_activity_at_ms = s.updated_at_ms;
                RemoteLiveSessionActivity {
                    session: s,
                    pid: None,
                    last_activity_at_ms,
                }
            })
            .collect();
        self.update_remote_live_activity(host, items).await
    }

    /// Backward-compatible remote activity updater delegating to [`Self::update_remote_external_activity`].
    pub async fn update_remote_codex_activity(
        &self,
        host: &HostId,
        sessions: Vec<DiscoveredSession>,
    ) -> bool {
        self.update_remote_external_activity(host, sessions).await
    }

    /// Clears all live external activity tracked for `host`.
    pub fn clear_remote_external_activity(&self, host: &HostId) -> bool {
        let matching_keys: Vec<HostId> = self
            .running_remote_external
            .read()
            .map(|running| {
                running
                    .keys()
                    .filter(|rk| self.remote_hosts_equivalent(rk, host))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let mut cleared = false;
        if let Ok(mut running) = self.running_remote_external.write() {
            if let Some(m) = running.remove(host)
                && !m.is_empty()
            {
                cleared = true;
            }
            for key in matching_keys {
                if let Some(m) = running.remove(&key)
                    && !m.is_empty()
                {
                    cleared = true;
                }
            }
        }
        if cleared && let Ok(mut guard) = self.sessions.try_lock() {
            let mut cleared_ids = Vec::new();
            for (sid, managed) in guard.iter_mut() {
                if self.remote_hosts_equivalent(&managed.summary.host, host)
                    && managed.active_turn.is_none()
                {
                    if managed.summary.pty_terminal_id.is_none() {
                        managed.summary.pid = None;
                        if managed.summary.state == SessionState::Running {
                            managed.summary.state = SessionState::Idle;
                        }
                    }
                    if managed.can_load_external_history() {
                        managed.history_loaded = false;
                        cleared_ids.push(sid.clone());
                    }
                }
            }
            if !cleared_ids.is_empty()
                && let Ok(mut sync_at) = self.external_history_sync_at.write()
            {
                for sid in cleared_ids {
                    sync_at.remove(&sid);
                }
            }
        }
        cleared
    }

    /// Backward-compatible alias for [`Self::clear_remote_external_activity`].
    pub fn clear_remote_codex_activity(&self, host: &HostId) -> bool {
        self.clear_remote_external_activity(host)
    }

    async fn invalidate_completed_external_histories(
        &self,
        host: &HostId,
        ended_keys: &[(EngineKind, String)],
    ) {
        if ended_keys.is_empty() {
            return;
        }
        let ended_set: HashSet<(EngineKind, &str)> = ended_keys
            .iter()
            .map(|(eng, id)| (*eng, id.as_str()))
            .collect();
        let mut invalidated_ids = Vec::new();
        {
            let mut guard = self.sessions.lock().await;
            for (sid, managed) in guard.iter_mut() {
                let host_matches = if host.is_local() {
                    managed.summary.host.is_local()
                } else {
                    self.remote_hosts_equivalent(&managed.summary.host, host)
                };
                if !host_matches {
                    continue;
                }
                if let Some(ext_id) = managed
                    .summary
                    .external_session_id
                    .as_deref()
                    .map(str::trim)
                    && ended_set.contains(&(managed.summary.engine, ext_id))
                {
                    if managed.can_load_external_history() {
                        managed.history_loaded = false;
                        invalidated_ids.push(sid.clone());
                    }
                    if managed.active_turn.is_none() && managed.summary.pty_terminal_id.is_none() {
                        managed.summary.pid = None;
                        if managed.summary.state == SessionState::Running {
                            managed.summary.state = SessionState::Idle;
                        }
                    }
                }
            }
        }
        if !invalidated_ids.is_empty()
            && let Ok(mut sync_at) = self.external_history_sync_at.write()
        {
            for sid in invalidated_ids {
                sync_at.remove(&sid);
            }
        }
        if let Ok(mut ts) = self.discovery_timestamps.write() {
            ts.retain(|k, _| {
                if host.is_local() {
                    !k.host.is_local()
                } else {
                    !self.remote_hosts_equivalent(&k.host, host)
                }
            });
        }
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
        let active_for_host: HashMap<(EngineKind, String), ExternalActivityMeta> =
            if host.is_local() {
                self.running_local_external
                    .read()
                    .map(|g| g.clone())
                    .unwrap_or_default()
            } else {
                self.running_remote_external
                    .read()
                    .map(|running| {
                        let mut combined = running.get(&host).cloned().unwrap_or_default();
                        for (rk, alias_map) in running.iter() {
                            if rk != &host && self.remote_hosts_equivalent(rk, &host) {
                                for (k, v) in alias_map {
                                    combined.entry(k.clone()).or_insert(*v);
                                }
                            }
                        }
                        combined
                    })
                    .unwrap_or_default()
            };
        Self::merge_discovered_into_map(
            &mut guard,
            &self.external_discovered_ids,
            &self.dismissed_external_ids,
            &self.session_overrides,
            Some(&active_for_host),
            host,
            discovered,
        )
    }

    fn merge_discovered_into_map(
        guard: &mut HashMap<SessionId, ManagedSession>,
        external_discovered_ids: &StdRwLock<HashSet<SessionId>>,
        dismissed_external_ids: &StdRwLock<HashSet<SessionId>>,
        session_overrides: &StdRwLock<HashMap<SessionId, SessionOverrideRecord>>,
        active_overlay: Option<&HashMap<(EngineKind, String), ExternalActivityMeta>>,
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
        let local_home = default_home_cwd();
        let mut merged_count = 0usize;

        for item in discovered {
            let trimmed_ext = item.external_session_id.trim().to_owned();
            let live_meta = active_overlay
                .and_then(|m| m.get(&(item.engine, trimmed_ext.clone())))
                .copied();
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
                    && should_replace_external_source_path(
                        existing.external_source_path.as_deref(),
                        path,
                    )
                    && (existing.external_source_path.is_none()
                        || existing.is_external_discovered
                        || (existing
                            .external_source_path
                            .as_deref()
                            .is_some_and(is_projcache_json_path)
                            && is_transcript_jsonl_path(path)))
                {
                    existing.external_source_path = Some(path.clone());
                    existing.summary.source_path = Some(path.to_string_lossy().into_owned());
                    if existing.can_load_external_history() {
                        existing.history_loaded = false;
                    }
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
                let existing_title_is_generic = super::is_generic_session_title(
                    existing.summary.engine,
                    &existing.summary.title,
                );
                if !incoming_title.is_empty()
                    && !(incoming_is_generic
                        && (existing_has_specific_orig || !existing_title_is_generic))
                    && (existing.summary.original_title.as_deref() != Some(incoming_title)
                        || (existing.summary.custom_title.is_none()
                            && existing.summary.title != incoming_title))
                {
                    existing.summary.original_title = Some(incoming_title.to_owned());
                    if existing.summary.custom_title.is_none() {
                        existing.summary.title = incoming_title.to_owned();
                    }
                    changed = true;
                }
                if item.updated_at_ms > existing.summary.updated_at_ms {
                    existing.summary.updated_at_ms = item.updated_at_ms;
                    existing.summary.last_activity_at_ms = Some(
                        existing
                            .summary
                            .last_activity_at_ms
                            .map_or(item.updated_at_ms, |prev| prev.max(item.updated_at_ms)),
                    );
                    if existing.can_load_external_history() {
                        existing.history_loaded = false;
                    }
                    changed = true;
                }
                let inc_cwd = item.cwd.trim();
                if should_upgrade_cwd(&existing.summary.cwd, inc_cwd, &local_home) {
                    existing.summary.cwd = inc_cwd.to_owned();
                    changed = true;
                }
                if let Some(meta) = live_meta {
                    if existing.summary.state != SessionState::Running {
                        existing.summary.state = SessionState::Running;
                        changed = true;
                    }
                    if existing.summary.pty_terminal_id.is_none()
                        && meta.pid.is_some()
                        && existing.summary.pid != meta.pid
                    {
                        existing.summary.pid = meta.pid;
                        changed = true;
                    }
                    if meta.last_activity_at_ms > existing.summary.updated_at_ms {
                        existing.summary.updated_at_ms = meta.last_activity_at_ms;
                        changed = true;
                    }
                    if meta.last_activity_at_ms > 0 {
                        let next_act = existing
                            .summary
                            .last_activity_at_ms
                            .map_or(meta.last_activity_at_ms, |prev| {
                                prev.max(meta.last_activity_at_ms)
                            });
                        if existing.summary.last_activity_at_ms != Some(next_act) {
                            existing.summary.last_activity_at_ms = Some(next_act);
                            changed = true;
                        }
                    }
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
                let eff_updated_ms = live_meta.map_or(item.updated_at_ms, |m| {
                    item.updated_at_ms.max(m.last_activity_at_ms)
                });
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
                    state: if live_meta.is_some() {
                        SessionState::Running
                    } else {
                        SessionState::Idle
                    },
                    pinned: false,
                    hidden: false,
                    hidden_at_ms: None,
                    workspace_id: None,
                    source_path: src_str,
                    runtime_mode: Some(SessionRuntimeMode::NativePty),
                    pty_terminal_id: None,
                    pid: live_meta.and_then(|m| m.pid),
                    last_activity_at_ms: Some(eff_updated_ms),
                    context_used_tokens: 0,
                    context_window_tokens: 200_000,
                    external_session_id: Some(item.external_session_id),
                    updated_at_ms: eff_updated_ms,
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
                                None,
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
                None,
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
            if !session.can_load_external_history() {
                return Ok(session.event_log.replay(None, None));
            }
            let live_refresh = session.history_loaded
                && self.should_refresh_running_external_history(id, &session.summary);
            if session.history_loaded && !live_refresh {
                return Ok(session.event_log.replay(None, None));
            }
            if let Ok(mut sync_at) = self.external_history_sync_at.write() {
                sync_at.insert(id.clone(), Instant::now());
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
                live_refresh,
            )
        };

        let (host, engine, ext_id, source_path, live_refresh) = load_target;
        let (parsed, resolved_local_path) = if host.is_local() {
            tokio::task::spawn_blocking(move || {
                let resolved_path = source_path.or_else(|| {
                    discover_local_sessions_for_engine(engine, None)
                        .into_iter()
                        .find(|s| s.external_session_id == ext_id)
                        .and_then(|s| s.source_path)
                });
                let msgs = load_discovered_history(engine, &ext_id, resolved_path.as_deref())?;
                Ok::<_, anyhow::Error>((msgs, resolved_path))
            })
            .await
            .map_err(|e| SessionError::HistoryLoad(e.to_string()))?
            .map_err(|e| SessionError::HistoryLoad(e.to_string()))?
        } else {
            let host_spec = self.lookup_host_spec(&host);
            let msgs = load_remote_discovered_history_with_spec(
                &host,
                host_spec.as_ref(),
                engine,
                &ext_id,
                source_path.as_deref(),
            )
            .await
            .map_err(SessionError::HistoryLoad)?;
            (msgs, None)
        };

        let mut guard = self.sessions.lock().await;
        let result = {
            let session = guard
                .get_mut(id)
                .ok_or_else(|| SessionError::NotFound(id.clone()))?;

            session.last_accessed_seq = self.next_access_seq();
            if session.external_source_path.is_none()
                && let Some(path) = resolved_local_path
            {
                session.summary.source_path = Some(path.to_string_lossy().into_owned());
                session.external_source_path = Some(path);
            }
            if (!session.history_loaded || live_refresh) && session.can_load_external_history() {
                let parsed_is_empty = parsed.is_empty();
                let sync_items: Vec<(SessionEventKind, i64, String)> = parsed
                    .into_iter()
                    .enumerate()
                    .map(|(idx, msg)| {
                        let dedup = msg
                            .id
                            .as_deref()
                            .map(|mid| format!("ext-hist:{mid}"))
                            .unwrap_or_else(|| format!("ext-hist-idx:{idx}"));
                        let kind = match msg.role {
                            HistoryRole::User => SessionEventKind::UserMessage {
                                text: msg.text,
                                chips: Vec::new(),
                            },
                            HistoryRole::Assistant => SessionEventKind::AssistantDone {
                                text: msg.text,
                                stop_reason: Some("end_turn".to_owned()),
                            },
                        };
                        (kind, msg.timestamp_ms, dedup)
                    })
                    .collect();
                session.event_log.sync_external_transcript(sync_items);
                let estimated = estimate_events_tokens(&session.event_log.events);
                if estimated > 0 {
                    session.ctx_tracker.context_used_tokens =
                        session.ctx_tracker.context_used_tokens.max(estimated);
                    session.sync_summary_ctx();
                }
                if session.is_external_discovered || !parsed_is_empty {
                    session.history_loaded = true;
                }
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
