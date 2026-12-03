mod grid;
mod io;
pub mod snapshot;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use aexus_contract::{
    HostId, HostSpec, SessionId, TerminalGridError, TerminalGridSpec, TerminalId, TerminalKind,
    TerminalRouteContext, TerminalRoutingLevel, TerminalSummary,
};

use crate::error::TerminalError;
use crate::pty_session::{PtySession, PtySpawnConfig, SshHostKeyPolicy};
use crate::routing::{lookup_host_spec, resolve_terminal_target_with_hosts};
use crate::vt_actor::VtNotifyCallback;

pub use snapshot::{SpawnTerminalRequest, TerminalGridPreset, TerminalRegistrySnapshot};

pub(super) const DEFAULT_SWITCH_READINESS_WINDOW: Duration = Duration::from_millis(60);
pub(super) const SWITCH_POLL_INTERVAL: Duration = Duration::from_millis(5);

pub(super) struct ManagedTerminal {
    pub(super) id: TerminalId,
    pub(super) title: String,
    pub(super) host: HostId,
    pub(super) cwd: String,
    pub(super) cols: u16,
    pub(super) rows: u16,
    pub(super) kind: TerminalKind,
    pub(super) session: Arc<PtySession>,
    pub(super) last_seen_generation: u64,
    pub(super) created_order: u64,
}

impl ManagedTerminal {
    pub(super) fn summary(&self, attached_cell: Option<usize>) -> TerminalSummary {
        let snap = self.session.snapshot();
        let title = snap
            .title
            .as_deref()
            .filter(|t| !t.trim().is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| self.title.clone());
        TerminalSummary {
            id: self.id.clone(),
            title,
            host: self.host.clone(),
            cwd: self.cwd.clone(),
            cols: self.cols,
            rows: self.rows,
            running: self.session.is_running(),
            exit_code: self.session.exit_code(),
            attached_cell,
            unread_output: snap.generation > self.last_seen_generation,
            kind: self.kind.clone(),
            pid: self.session.pid(),
            started_at_ms: self.session.started_at_ms(),
            last_output_at_ms: self.session.last_output_at_ms(),
            last_input_at_ms: self.session.last_input_at_ms(),
            last_bell_at_ms: self.session.last_bell_at_ms(),
        }
    }
}

/// Terminal session registry decoupled from 2D grid layouts (**Structural Fix #4**) with
/// strict `TerminalKind::Shell` vs `TerminalKind::AgentSession` separation and
/// generation-stamped `Arc<TerminalRegistrySnapshot>` caching (**PERF-05**).
pub struct TerminalRegistry {
    pub(super) sessions: HashMap<TerminalId, ManagedTerminal>,
    pub(super) grid: TerminalGridSpec,
    hosts: HashMap<HostId, HostSpec>,
    host_key_policies: HashMap<HostId, SshHostKeyPolicy>,
    next_order: u64,
    pub(super) dirty_notifier: Option<VtNotifyCallback>,
    generation: AtomicU64,
    cached_snapshot: RwLock<Option<Arc<TerminalRegistrySnapshot>>>,
}

impl Default for TerminalRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl TerminalRegistry {
    pub fn new() -> Self {
        Self {
            sessions: HashMap::new(),
            grid: TerminalGridSpec::default(),
            hosts: HashMap::new(),
            host_key_policies: HashMap::new(),
            next_order: 1,
            dirty_notifier: None,
            generation: AtomicU64::new(1),
            cached_snapshot: RwLock::new(None),
        }
    }

    /// Returns the monotonic structural/lifecycle mutation generation of this registry.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Relaxed)
    }

    /// Invalidates the cached [`TerminalRegistrySnapshot`] and bumps [`Self::generation`].
    pub fn invalidate_snapshot(&mut self) {
        self.generation.fetch_add(1, Ordering::Relaxed);
        if let Ok(slot) = self.cached_snapshot.get_mut() {
            *slot = None;
        }
    }

    fn has_process_state_drift(&self, cached: &TerminalRegistrySnapshot) -> bool {
        if cached.terminals.len() != self.sessions.len() {
            return true;
        }
        for sum in &cached.terminals {
            let Some(managed) = self.sessions.get(&sum.id) else {
                return true;
            };
            if managed.session.is_running() != sum.running
                || managed.session.exit_code() != sum.exit_code
                || managed.session.last_bell_at_ms() != sum.last_bell_at_ms
                || (managed.session.last_input_at_ms() > 0) != (sum.last_input_at_ms > 0)
            {
                return true;
            }
            let snap = managed.session.snapshot();
            let unread = snap.generation > managed.last_seen_generation;
            if managed.last_seen_generation > 0 && unread != sum.unread_output {
                return true;
            }
            let effective_title = snap
                .title
                .as_deref()
                .filter(|t| !t.trim().is_empty())
                .unwrap_or(managed.title.as_str());
            if effective_title != sum.title.as_str() {
                return true;
            }
        }
        false
    }

    /// Returns the cached generation-stamped `Arc<TerminalRegistrySnapshot>` (**PERF-05**).
    /// Rebuilt lazily only on mutation (or child exit transition) so 60Hz/120Hz render frames
    /// perform zero HashMaps/sorts/clones.
    pub fn registry_snapshot(&self) -> Arc<TerminalRegistrySnapshot> {
        let current_gen = self.generation();
        if let Ok(guard) = self.cached_snapshot.read()
            && let Some(cached) = guard.as_ref()
            && cached.generation == current_gen
        {
            if !self.has_process_state_drift(cached) {
                return Arc::clone(cached);
            }
            let _ = self.generation.compare_exchange(
                current_gen,
                current_gen.saturating_add(1),
                Ordering::Relaxed,
                Ordering::Relaxed,
            );
        }
        self.refresh_snapshot()
    }

    /// Rebuilds and caches a fresh `Arc<TerminalRegistrySnapshot>` capturing current live
    /// PTY telemetry (`running`, `exit_code`, `last_output_at_ms`, `unread_output`, `title`).
    pub fn refresh_snapshot(&self) -> Arc<TerminalRegistrySnapshot> {
        let current_gen = self.generation();
        if let Ok(guard) = self.cached_snapshot.read()
            && let Some(cached) = guard.as_ref()
            && cached.generation == current_gen
        {
            let _ = self.generation.compare_exchange(
                current_gen,
                current_gen.saturating_add(1),
                Ordering::Relaxed,
                Ordering::Relaxed,
            );
        }
        let built = Arc::new(self.build_registry_snapshot());
        if let Ok(mut guard) = self.cached_snapshot.write() {
            *guard = Some(Arc::clone(&built));
        }
        built
    }

    fn build_registry_snapshot(&self) -> TerminalRegistrySnapshot {
        let mut entries: Vec<&ManagedTerminal> = self.sessions.values().collect();
        entries.sort_by_key(|m| m.created_order);

        let mut terminals = Vec::with_capacity(entries.len());
        let mut shells = Vec::new();
        let mut agent_sessions = Vec::new();
        let mut index_by_id = HashMap::with_capacity(entries.len());
        let mut shell_index_by_id = HashMap::new();
        let mut cell_to_shell_index = HashMap::with_capacity(self.grid.cells.len());

        for managed in entries {
            let cell = if managed.kind.is_shell() {
                self.attached_cell_of(&managed.id)
            } else {
                None
            };
            let summary = managed.summary(cell);
            let all_idx = terminals.len();
            index_by_id.insert(summary.id.clone(), all_idx);

            if summary.kind.is_shell() {
                let shell_idx = shells.len();
                shell_index_by_id.insert(summary.id.clone(), shell_idx);
                if let Some(cell_idx) = cell {
                    cell_to_shell_index.insert(cell_idx, shell_idx);
                }
                shells.push(summary.clone());
            } else {
                agent_sessions.push(summary.clone());
            }
            terminals.push(summary);
        }

        TerminalRegistrySnapshot {
            generation: self.generation(),
            grid: self.grid.clone(),
            terminals,
            shells,
            agent_sessions,
            index_by_id,
            shell_index_by_id,
            cell_to_shell_index,
        }
    }

    /// Registers an event-driven 120Hz frame dirty callback for all current and future PTY sessions,
    /// eliminating idle UI polling timers.
    pub fn set_dirty_notifier(&mut self, notifier: Option<VtNotifyCallback>) {
        self.dirty_notifier = notifier.clone();
        for managed in self.sessions.values() {
            managed.session.set_notifier(notifier.clone());
        }
    }

    /// Registers or updates a `HostSpec` used for remote SSH terminal spawns and host switches.
    pub fn register_host_spec(&mut self, spec: HostSpec) {
        self.hosts.insert(spec.id.clone(), spec);
    }

    /// Removes a previously registered `HostSpec`.
    pub fn remove_host_spec(&mut self, host_id: &HostId) -> Option<HostSpec> {
        self.hosts.remove(host_id)
    }

    /// Registers or updates a per-host OpenSSH `StrictHostKeyChecking` policy override.
    pub fn set_host_key_policy(&mut self, host_id: HostId, policy: SshHostKeyPolicy) {
        self.host_key_policies.insert(host_id, policy);
    }

    /// Removes a per-host OpenSSH `StrictHostKeyChecking` policy override.
    pub fn remove_host_key_policy(&mut self, host_id: &HostId) -> Option<SshHostKeyPolicy> {
        self.host_key_policies.remove(host_id)
    }

    /// Looks up any explicit `SshHostKeyPolicy` configured for `host` / `spec`.
    pub fn host_key_policy_for(
        &self,
        host: &HostId,
        spec: Option<&HostSpec>,
    ) -> Option<SshHostKeyPolicy> {
        if let Some(&policy) = self.host_key_policies.get(host) {
            return Some(policy);
        }
        let spec = spec?;
        if let Some(&policy) = self.host_key_policies.get(&spec.id) {
            return Some(policy);
        }
        self.host_key_policies
            .iter()
            .find(|(k, _)| {
                let ks = k.as_str();
                (!spec.alias.is_empty() && ks.eq_ignore_ascii_case(&spec.alias))
                    || (!spec.hostname.is_empty() && ks.eq_ignore_ascii_case(&spec.hostname))
                    || (!spec.name.is_empty() && ks.eq_ignore_ascii_case(&spec.name))
            })
            .map(|(_, &policy)| policy)
    }

    /// Resolves a registered `HostSpec` by exact `id`, exact `alias`, case-insensitive `alias`,
    /// exact `hostname`, or case-insensitive `name` (matching `HostCatalog::resolve`).
    pub fn resolve_host_spec(&self, host: &HostId) -> Option<&HostSpec> {
        lookup_host_spec(&self.hosts, host)
    }

    /// Spawns a new live terminal session.
    ///
    /// - `TerminalKind::Shell`: optionally attaches to `req.cell_index` in the bottom grid.
    /// - `TerminalKind::AgentSession`: NEVER auto-assigned into the bottom shell grid.
    pub fn spawn(&mut self, req: SpawnTerminalRequest) -> Result<TerminalSummary, TerminalError> {
        let effective_cell_index = if req.kind.is_shell() {
            if let Some(cell_index) = req.cell_index {
                let total = self.grid.cell_count();
                if cell_index >= total {
                    return Err(TerminalError::Grid(TerminalGridError::CellOutOfBounds {
                        index: cell_index,
                        total,
                    }));
                }
            }
            req.cell_index
        } else {
            None
        };

        let cols = req.cols.max(1);
        let rows = req.rows.max(1);
        let host_spec = self.resolve_host_spec(&req.host).cloned();
        let ssh_host_key_policy = req
            .ssh_host_key_policy
            .or_else(|| self.host_key_policy_for(&req.host, host_spec.as_ref()));
        let cwd_display = req.cwd.clone().unwrap_or_else(|| {
            if req.host.is_local() {
                dirs::home_dir()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|| ".".to_owned())
            } else {
                "~".to_owned()
            }
        });

        let kind = req.kind.clone();
        let session = PtySession::spawn_with_notifier(
            PtySpawnConfig {
                host: req.host.clone(),
                host_spec,
                cwd: req.cwd.clone(),
                cols,
                rows,
                scrollback_lines: req.scrollback_lines,
                channel_capacity: req.channel_capacity,
                env: req.env,
                env_remove: req.env_remove,
                program_override: req.program_override,
                remote_command: req.remote_command,
                ssh_host_key_policy,
                kind: req.kind,
            },
            self.dirty_notifier.clone(),
        )?;

        let id = TerminalId::generate();
        let order = self.next_order;
        self.next_order = self.next_order.saturating_add(1);

        let title = req
            .title
            .filter(|t| !t.trim().is_empty())
            .unwrap_or_else(|| format!("Terminal {order}"));

        let managed = ManagedTerminal {
            id: id.clone(),
            title,
            host: req.host,
            cwd: cwd_display,
            cols,
            rows,
            kind,
            session: Arc::new(session),
            last_seen_generation: 0,
            created_order: order,
        };

        self.sessions.insert(id.clone(), managed);

        if let Some(cell_index) = effective_cell_index {
            self.assign_cell_internal(cell_index, &id);
        }
        self.invalidate_snapshot();

        let attached_cell = self.attached_cell_of(&id);
        Ok(self.sessions[&id].summary(attached_cell))
    }

    /// Resolves target host/cwd via 5-level smart routing and spawns a shell terminal there.
    pub fn spawn_from_route(
        &mut self,
        ctx: &TerminalRouteContext,
        title: Option<String>,
        cols: u16,
        rows: u16,
        cell_index: Option<usize>,
    ) -> Result<(TerminalSummary, TerminalRoutingLevel), TerminalError> {
        let (host, cwd, level) = resolve_terminal_target_with_hosts(ctx, Some(&self.hosts));
        let summary = self.spawn(SpawnTerminalRequest {
            host,
            cwd: Some(cwd),
            title,
            cols,
            rows,
            cell_index,
            ..Default::default()
        })?;
        Ok((summary, level))
    }

    /// Explicitly kills and removes a terminal session from the registry.
    /// If a bottom-grid shell occupied a cell, auto-reattaches the most recent remaining
    /// detached `TerminalKind::Shell` session (NEVER an `AgentSession`).
    pub fn kill(&mut self, terminal_id: &TerminalId) -> Result<(), TerminalError> {
        let managed = self.remove_terminal_entry(terminal_id)?;
        managed.session.kill()
    }

    /// Gracefully terminates (`SIGTERM` -> grace -> `SIGKILL`) and removes a terminal session.
    pub fn terminate(&mut self, terminal_id: &TerminalId) -> Result<(), TerminalError> {
        let managed = self.remove_terminal_entry(terminal_id)?;
        managed.session.terminate()
    }

    /// Removes a terminal from the registry (updating grid fallback and invalidating the cached
    /// snapshot in microseconds) and returns its `Arc<PtySession>` so callers can run blocking
    /// `terminate()` / `kill()` outside `RwLockWriteGuard<TerminalRegistry>`.
    pub fn take_for_termination(
        &mut self,
        terminal_id: &TerminalId,
    ) -> Result<Arc<PtySession>, TerminalError> {
        let managed = self.remove_terminal_entry(terminal_id)?;
        Ok(managed.session)
    }

    pub(super) fn bump_generation_shared(&self) {
        self.generation.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut guard) = self.cached_snapshot.write() {
            *guard = None;
        }
    }

    fn remove_terminal_entry(
        &mut self,
        terminal_id: &TerminalId,
    ) -> Result<ManagedTerminal, TerminalError> {
        let freed_cell = self.attached_cell_of(terminal_id);
        let managed = self
            .sessions
            .remove(terminal_id)
            .ok_or_else(|| TerminalError::NotFound(terminal_id.clone()))?;
        let freed_dims = (managed.cols.max(1), managed.rows.max(1));
        self.grid
            .cells
            .retain(|assignment| &assignment.terminal_id != terminal_id);

        if let Some(cell_idx) = freed_cell {
            let mut candidates: Vec<(&TerminalId, u64)> = self
                .sessions
                .iter()
                .filter(|(id, m)| m.kind.is_shell() && self.attached_cell_of(id).is_none())
                .map(|(id, m)| (id, m.created_order))
                .collect();
            candidates.sort_by_key(|(_, ord)| std::cmp::Reverse(*ord));
            if let Some((fallback_id, _)) = candidates.first() {
                let fid = (*fallback_id).clone();
                if let Some(promoted) = self.sessions.get_mut(&fid)
                    && (promoted.cols != freed_dims.0 || promoted.rows != freed_dims.1)
                {
                    if promoted.session.is_running() {
                        let _ = promoted.session.resize(freed_dims.0, freed_dims.1);
                    }
                    promoted.cols = freed_dims.0;
                    promoted.rows = freed_dims.1;
                }
                self.assign_cell_internal(cell_idx, &fid);
            }
        }
        self.invalidate_snapshot();
        Ok(managed)
    }

    /// Returns a summary for a single terminal if present.
    pub fn get(&self, terminal_id: &TerminalId) -> Option<TerminalSummary> {
        let attached_cell = self.attached_cell_of(terminal_id);
        self.sessions
            .get(terminal_id)
            .map(|m| m.summary(attached_cell))
    }

    /// Lists all terminals in creation order (shells + native agent sessions).
    pub fn list(&self) -> Vec<TerminalSummary> {
        let mut entries: Vec<&ManagedTerminal> = self.sessions.values().collect();
        entries.sort_by_key(|m| m.created_order);
        entries
            .into_iter()
            .map(|m| {
                let cell = self.attached_cell_of(&m.id);
                m.summary(cell)
            })
            .collect()
    }

    /// Lists ONLY bottom-panel user shell terminals (`TerminalKind::Shell`) in creation order.
    pub fn list_shells(&self) -> Vec<TerminalSummary> {
        let mut entries: Vec<&ManagedTerminal> =
            self.sessions.values().filter(|m| m.kind.is_shell()).collect();
        entries.sort_by_key(|m| m.created_order);
        entries
            .into_iter()
            .map(|m| {
                let cell = self.attached_cell_of(&m.id);
                m.summary(cell)
            })
            .collect()
    }

    /// Lists ONLY native coding-agent PTY terminals (`TerminalKind::AgentSession`) in creation order.
    pub fn list_agent_sessions(&self) -> Vec<TerminalSummary> {
        let mut entries: Vec<&ManagedTerminal> = self
            .sessions
            .values()
            .filter(|m| m.kind.is_agent_session())
            .collect();
        entries.sort_by_key(|m| m.created_order);
        entries.into_iter().map(|m| m.summary(None)).collect()
    }

    /// Resolves the live (or most recent) `TerminalId` bound to `session_id`.
    pub fn terminal_for_session(&self, session_id: &SessionId) -> Option<TerminalId> {
        let mut matches: Vec<&ManagedTerminal> = self
            .sessions
            .values()
            .filter(|m| m.kind.agent_session_id() == Some(session_id))
            .collect();
        if matches.is_empty() {
            return None;
        }
        matches.sort_by_key(|m| (m.session.is_running(), m.created_order));
        matches.last().map(|m| m.id.clone())
    }

    /// Total number of terminal sessions currently managed (attached + detached).
    pub fn session_count(&self) -> usize {
        self.sessions.len()
    }

    /// Number of currently running (alive) terminal sessions.
    pub fn live_count(&self) -> usize {
        self.sessions
            .values()
            .filter(|m| m.session.is_running())
            .count()
    }

    pub(super) fn attached_cell_of(&self, terminal_id: &TerminalId) -> Option<usize> {
        self.grid
            .cells
            .iter()
            .find(|a| &a.terminal_id == terminal_id)
            .map(|a| a.cell_index)
    }
}
