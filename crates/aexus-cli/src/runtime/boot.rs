use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::{Duration, Instant};

use aexus_contract::{
    ActiveSessionActivity, AppLayoutState, CenterViewKind, HostId, HostSpec, ResourceId,
    SessionEventKind, SessionId, SessionState, TerminalId, TerminalKind, WorkspaceFolder,
    WorkspaceId, default_ipc_socket_path,
};
use aexus_doc::DocumentStore;
use aexus_remote::{ControlMasterConfig, HostCatalog, RemoteCache, RemoteService};
use aexus_review::ReviewBasket;
use aexus_session::SessionManager;
use aexus_store::AexusStore;
use aexus_surface::{SurfaceContext, SurfaceHost};
use aexus_terminal::TerminalRegistry;
use chrono::Utc;
use tokio::sync::{broadcast, watch};

use super::host_ops::parse_host_key_policy_pair;
use super::session_pty::classify_pty_activity;
use super::{
    AexusRuntime, DEFAULT_WINDOW_HEIGHT_PX, DEFAULT_WINDOW_WIDTH_PX, RuntimeUiEvent,
    UI_EVENTS_BROADCAST_CAPACITY,
};

impl AexusRuntime {
    /// Boots the runtime using the default SQLite WAL database (`~/.aexus-code/aexus-code.db`),
    /// automatically importing legacy cloud hosts & settings if needed and merging `~/.ssh/config`.
    pub fn boot_default(handle: tokio::runtime::Handle) -> anyhow::Result<Self> {
        let store = Arc::new(AexusStore::open_default()?);
        Self::boot_with_store(store, handle)
    }

    /// Boots the default runtime configured with an explicit active IPC socket path so
    /// status snapshots and surface metadata immediately reflect the live endpoint.
    pub fn boot_with_socket(
        socket_path: impl Into<String>,
        handle: tokio::runtime::Handle,
    ) -> anyhow::Result<Self> {
        let runtime = Self::boot_default(handle)?;
        runtime.set_ipc_socket_path(socket_path);
        Ok(runtime)
    }

    /// Boots the runtime with optional custom SQLite DB path and explicit IPC socket path.
    ///
    /// When `db_path` is `Some`, opens that isolated database without importing legacy user
    /// state or `~/.ssh/config` so tests never pollute `~/.aexus-code/aexus-code.db`.
    pub fn boot_with_options(
        db_path: Option<PathBuf>,
        socket_path: PathBuf,
        tokio: tokio::runtime::Handle,
    ) -> anyhow::Result<Self> {
        let (store, run_legacy_import, load_ssh_config) = match db_path {
            Some(path) => (Arc::new(AexusStore::open(&path)?), false, false),
            None => (Arc::new(AexusStore::open_default()?), true, true),
        };
        let runtime = Self::boot_with_store_options(
            store,
            Arc::new(SessionManager::new()),
            run_legacy_import,
            load_ssh_config,
            true,
            tokio,
        )?;
        runtime.set_ipc_socket_path(socket_path.to_string_lossy().into_owned());
        Ok(runtime)
    }

    /// Boots the runtime using a caller-provided `AexusStore`.
    ///
    /// For file-backed stores, runs idempotent legacy import (non-fatal) and merges `~/.ssh/config`.
    /// For in-memory stores (`store.path().is_none()`), runs isolated without reading user home files.
    pub fn boot_with_store(
        store: impl Into<Arc<AexusStore>>,
        handle: tokio::runtime::Handle,
    ) -> anyhow::Result<Self> {
        let store = store.into();
        let is_file_backed = store.path().is_some();
        Self::boot_with_store_options(
            store,
            Arc::new(SessionManager::new()),
            is_file_backed,
            is_file_backed,
            is_file_backed,
            handle,
        )
    }

    /// Boots an isolated in-memory runtime (ideal for deterministic unit & integration tests).
    pub fn boot_in_memory(handle: tokio::runtime::Handle) -> anyhow::Result<Self> {
        let store = Arc::new(AexusStore::open_in_memory()?);
        Self::boot_with_store_options(
            store,
            Arc::new(SessionManager::new()),
            false,
            false,
            false,
            handle,
        )
    }

    /// Full constructor allowing custom `SessionManager` (e.g. mock engine runtime) and boot flags.
    pub fn boot_with_store_options(
        store: Arc<AexusStore>,
        sessions: Arc<SessionManager>,
        run_legacy_import: bool,
        load_ssh_config: bool,
        discover_local_sessions: bool,
        handle: tokio::runtime::Handle,
    ) -> anyhow::Result<Self> {
        if run_legacy_import && let Err(err) = store.import_legacy_if_needed() {
            tracing::warn!("legacy import skipped/non-fatal error: {err}");
        }

        let layout = store.load_layout_state_or_default()?;

        let ws_records = store.list_workspaces()?;
        let mut active_workspace = None;
        let workspaces: Vec<WorkspaceFolder> = ws_records
            .iter()
            .enumerate()
            .map(|(idx, rec)| {
                let is_active = idx == 0;
                if is_active {
                    active_workspace = Some(rec.id.clone());
                }
                rec.to_workspace_folder(is_active)
            })
            .collect();

        let restored_focused_ws = store
            .get_pref::<Option<String>>("aexus.ide.focusedWorkspace")
            .ok()
            .flatten()
            .flatten()
            .and_then(|raw| {
                let wid = WorkspaceId::new(raw);
                workspaces.iter().any(|w| w.id == wid).then_some(wid)
            });

        let stored_hosts = store.list_cloud_hosts()?;
        let remote = if load_ssh_config {
            match RemoteService::load_with_ssh_config(stored_hosts.clone(), None) {
                Ok(svc) => Arc::new(svc),
                Err(err) => {
                    tracing::warn!("failed to load ~/.ssh/config ({err}); using stored hosts only");
                    let mut catalog = HostCatalog::default();
                    for h in stored_hosts {
                        catalog.upsert_host(h);
                    }
                    Arc::new(RemoteService::new(
                        catalog,
                        ControlMasterConfig::default(),
                        RemoteCache::default(),
                    ))
                }
            }
        } else {
            let mut catalog = HostCatalog::default();
            for h in stored_hosts {
                catalog.upsert_host(h);
            }
            Arc::new(RemoteService::new(
                catalog,
                ControlMasterConfig::default(),
                RemoteCache::default(),
            ))
        };

        let mut terminal_registry = TerminalRegistry::new();
        for host in remote.list_hosts() {
            terminal_registry.register_host_spec(host.clone());
            sessions.register_host_spec(host);
        }

        // Restore persisted per-host SSH key policies across both RemoteService & TerminalRegistry.
        if let Ok(Some(policy_map)) =
            store.get_pref::<HashMap<String, String>>("aexus.remote.hostKeyPolicies")
        {
            for (host_str, policy_str) in policy_map {
                if let Ok((remote_pol, term_pol, _)) = parse_host_key_policy_pair(&policy_str) {
                    let hid = HostId::new(host_str);
                    remote.set_host_key_policy(hid.clone(), remote_pol);
                    terminal_registry.set_host_key_policy(hid, term_pol);
                }
            }
        }

        let mut basket = ReviewBasket::new();
        {
            let mut seen_resources = HashSet::new();
            seen_resources.insert(ResourceId::local("."));
            for ws in &workspaces {
                seen_resources.insert(ws.root.clone());
            }
            if let Ok(notes) = store.list_review_notes(None) {
                for note in notes {
                    seen_resources.insert(note.resource.clone());
                    basket.insert_note(note);
                }
            }
            for res in seen_resources {
                if let Ok(hunks) = store.list_review_hunks(&res) {
                    for h in hunks {
                        if h.reviewed {
                            basket.mark_reviewed(h.hunk_id);
                        }
                    }
                }
            }
        }

        let initial_ws_path = workspaces.first().map(|w| w.root.path.clone());
        let initial_host = workspaces
            .first()
            .map(|w| w.root.host.clone())
            .unwrap_or_else(HostId::local);

        let socket_path = default_ipc_socket_path();
        let surface_ctx = SurfaceContext::new(initial_ws_path, initial_host.clone())
            .with_ipc_socket_path(socket_path.clone());
        let surfaces = SurfaceHost::with_builtins_and_context(surface_ctx);

        let docs = Arc::new(DocumentStore::new());
        let (ui_events_tx, _) = broadcast::channel(UI_EVENTS_BROADCAST_CAPACITY);

        // 1. Hydrate SQLite v2 `session_overrides` BEFORE hydrating sessions or running discovery
        //    so user custom titles, hidden flags, pins, and workspace assignments are preserved.
        if let Ok(overrides) = store.list_session_overrides()
            && !overrides.is_empty()
        {
            sessions.hydrate_overrides_sync(overrides);
        }

        // 2. Restore tombstones from SQLite v2 `deleted_session_tombstones` AND legacy `kv_prefs`.
        let mut tombstones: HashSet<SessionId> = HashSet::new();
        if let Ok(stored_tombstones) = store.list_deleted_tombstones() {
            for t in stored_tombstones {
                tombstones.insert(t.session_id);
            }
        }
        if let Ok(Some(dismissed)) =
            store.get_pref::<Vec<SessionId>>("aexus.sessions.dismissedExternalIds")
        {
            tombstones.extend(dismissed);
        }
        if !tombstones.is_empty() {
            sessions.set_dismissed_external_ids(tombstones);
        }

        // 3. Wire lazy persisted-event loader and hydrate persisted session summaries in O(1)
        //    queries at boot.
        {
            let store_for_events = Arc::clone(&store);
            sessions.set_persisted_events_loader(Arc::new(move |sid| {
                store_for_events
                    .list_session_events(sid, None, None)
                    .unwrap_or_default()
            }));
        }
        if let Ok(stored_sessions) = store.list_sessions()
            && !stored_sessions.is_empty()
        {
            // Clear stale previous-process PTY/PID handles and zombie Running/Detached flags on cold boot;
            // live external sessions are immediately restored by the boot live-activity pass.
            let mut zombies_to_clean = Vec::new();
            let sanitized_sessions: Vec<_> = stored_sessions
                .into_iter()
                .map(|mut s| {
                    let was_zombie =
                        matches!(s.state, SessionState::Running | SessionState::Detached);
                    s.pty_terminal_id = None;
                    s.pid = None;
                    if was_zombie {
                        s.state = SessionState::Idle;
                        zombies_to_clean.push(s.clone());
                    }
                    s
                })
                .collect();
            sessions.hydrate_persisted_summaries_sync(sanitized_sessions);
            for mut z in zombies_to_clean {
                if let Some(ov) = sessions.get_override(&z.id) {
                    if let Some(ct) = ov
                        .custom_title
                        .as_deref()
                        .map(str::trim)
                        .filter(|t| !t.is_empty())
                    {
                        z.custom_title = Some(ct.to_owned());
                        z.title = ct.to_owned();
                    }
                    z.pinned = ov.pinned;
                    z.hidden = ov.hidden;
                    z.hidden_at_ms = if ov.hidden { ov.hidden_at_ms } else { None };
                    if ov.workspace_id.is_some() {
                        z.workspace_id = ov.workspace_id;
                    }
                }
                let _ = store.upsert_session_async(&z);
            }
        }
        if let Ok(Some(cached_remote)) = store
            .get_pref::<Vec<aexus_session::CachedRemoteDiscoveredSession>>(
                "aexus.remote_discovered_sessions.v1",
            )
        {
            sessions.hydrate_remote_discovered_cache_sync(cached_remote);
        }

        // 4. Wire live turn observer for WAL persistence, external buffer sync, and UI events.
        {
            let store_for_turns = Arc::clone(&store);
            let docs_for_turns = Arc::clone(&docs);
            let ui_tx_for_turns = ui_events_tx.clone();
            let handle_for_turns = handle.clone();
            sessions.set_turn_observer(Arc::new(move |summary, events, notify_ui| {
                let _ = store_for_turns.upsert_session_async(&summary);
                let mut check_disk_sync = false;
                let mut turn_completed = false;
                if !events.is_empty() {
                    for ev in &events {
                        match ev.kind {
                            SessionEventKind::ToolResult { .. } => {
                                check_disk_sync = true;
                            }
                            SessionEventKind::AssistantDone { .. } => {
                                check_disk_sync = true;
                                turn_completed = true;
                            }
                            _ => {}
                        }
                    }
                    let _ = store_for_turns.append_session_events_async(&events);
                }
                if notify_ui {
                    let _ = ui_tx_for_turns.send(RuntimeUiEvent::SessionChanged);
                }
                if check_disk_sync {
                    let docs_bg = Arc::clone(&docs_for_turns);
                    let ui_bg = ui_tx_for_turns.clone();
                    handle_for_turns.spawn_blocking(move || {
                        let reloaded = docs_bg.sync_external_changes();
                        if !reloaded.is_empty() {
                            let _ = ui_bg.send(RuntimeUiEvent::EditorChanged);
                        }
                        if turn_completed {
                            let _ = ui_bg.send(RuntimeUiEvent::ReviewChanged);
                        }
                    });
                }
            }));
        }

        let terminals = Arc::new(RwLock::new(terminal_registry));
        let layout = Arc::new(RwLock::new(layout));
        let workspaces = Arc::new(RwLock::new(workspaces));
        let last_remote_live_poll_ms = Arc::new(AtomicI64::new(0));

        let (discovery_done_tx, discovery_done_rx) = watch::channel(!discover_local_sessions);
        if discover_local_sessions {
            // 1. Initial boot barrier (sequential catalog -> live running overlay, zero race)
            //    + 10s incremental local catalog discovery across all 8 engines.
            let sessions_bg = Arc::downgrade(&sessions);
            let ui_tx_bg = ui_events_tx.clone();
            handle.spawn(async move {
                let mut boot_changed = false;
                if let Some(sessions) = sessions_bg.upgrade() {
                    let discovered = sessions.discover_local_sessions(None).await;
                    let live_changed = sessions.refresh_running_external_sessions().await;
                    boot_changed = discovered > 0 || live_changed;
                }
                let _ = discovery_done_tx.send_if_modified(|done| {
                    let changed = !*done;
                    *done = true;
                    changed
                });
                if boot_changed {
                    let _ = ui_tx_bg.send(RuntimeUiEvent::SessionChanged);
                }

                let mut timer = tokio::time::interval(Duration::from_secs(10));
                timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                timer.tick().await;
                loop {
                    timer.tick().await;
                    let Some(sessions) = sessions_bg.upgrade() else { break };
                    if sessions.discover_local_sessions(None).await > 0 {
                        let _ = ui_tx_bg.send(RuntimeUiEvent::SessionChanged);
                    }
                }
            });

            // 2. High-frequency (1000ms) live turn activity poller for all 8 local engines + monitored SSH hosts.
            let sessions_bg = Arc::downgrade(&sessions);
            let store_bg = Arc::downgrade(&store);
            let remote_bg = Arc::downgrade(&remote);
            let workspaces_bg = Arc::downgrade(&workspaces);
            let terminals_bg = Arc::downgrade(&terminals);
            let remote_poll_ts = Arc::clone(&last_remote_live_poll_ms);
            let ui_tx_bg = ui_events_tx.clone();
            let mut boot_gate_rx = discovery_done_rx.clone();
            handle.spawn(async move {
                if !*boot_gate_rx.borrow() {
                    let _ = boot_gate_rx.wait_for(|done| *done).await;
                }
                let mut timer = tokio::time::interval(Duration::from_millis(1000));
                timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                timer.tick().await;
                let mut remote_next_due: HashMap<HostId, Instant> = HashMap::new();
                let mut remote_fail_counts: HashMap<HostId, u8> = HashMap::new();
                let mut remote_inflight: HashSet<HostId> = HashSet::new();
                let mut remote_tasks: tokio::task::JoinSet<(
                    HostId,
                    Result<
                        Result<Vec<aexus_session::RemoteLiveSessionActivity>, String>,
                        tokio::time::error::Elapsed,
                    >,
                )> = tokio::task::JoinSet::new();

                loop {
                    tokio::select! {
                        Some(join_res) = remote_tasks.join_next(), if !remote_tasks.is_empty() => {
                            let Some(sessions) = sessions_bg.upgrade() else { break };
                            if let Ok((hid, outcome)) = join_res {
                                remote_inflight.remove(&hid);
                                let finish_now = Instant::now();
                                let finish_ms = Utc::now().timestamp_millis();
                                let remote_changed = match outcome {
                                    Ok(Ok(live)) => {
                                        remote_fail_counts.remove(&hid);
                                        remote_poll_ts.store(finish_ms, Ordering::Relaxed);
                                        remote_next_due
                                            .insert(hid.clone(), finish_now + Duration::from_secs(3));
                                        sessions.update_remote_live_activity(&hid, live).await
                                    }
                                    Ok(Err(_)) | Err(_) => {
                                        let fails = remote_fail_counts
                                            .entry(hid.clone())
                                            .and_modify(|c| *c = c.saturating_add(1))
                                            .or_insert(1);
                                        remote_poll_ts.store(
                                            finish_ms.saturating_add(8_000),
                                            Ordering::Relaxed,
                                        );
                                        if *fails >= 2 {
                                            remote_next_due.insert(
                                                hid.clone(),
                                                finish_now + Duration::from_secs(15),
                                            );
                                            sessions.clear_remote_external_activity(&hid)
                                        } else {
                                            remote_next_due.insert(
                                                hid.clone(),
                                                finish_now + Duration::from_secs(5),
                                            );
                                            false
                                        }
                                    }
                                };
                                if remote_changed {
                                    let _ = ui_tx_bg.send(RuntimeUiEvent::SessionChanged);
                                }
                            }
                        }
                        _ = timer.tick() => {
                            let Some(sessions) = sessions_bg.upgrade() else { break };
                            let mut changed = sessions.refresh_running_external_sessions().await;

                            if let (Some(store), Some(remote), Some(workspaces), Some(terminals)) = (
                                store_bg.upgrade(),
                                remote_bg.upgrade(),
                                workspaces_bg.upgrade(),
                                terminals_bg.upgrade(),
                            ) {
                                let specs = collect_monitored_remote_hosts(
                                    &store,
                                    &remote,
                                    &workspaces,
                                    &terminals,
                                    load_ssh_config,
                                );
                                let active_host_ids: HashSet<HostId> =
                                    specs.iter().map(|s| s.id.clone()).collect();
                                remote_fail_counts.retain(|hid, _| active_host_ids.contains(hid));
                                remote_next_due.retain(|hid, _| {
                                    let keep = active_host_ids.contains(hid);
                                    if !keep && remote.get_host(hid).is_none() {
                                        changed |= sessions.clear_remote_external_activity(hid);
                                    }
                                    keep
                                });

                                let available_slots = 4usize.saturating_sub(remote_inflight.len());
                                if available_slots > 0 {
                                    let now = Instant::now();
                                    let due_specs: Vec<HostSpec> = specs
                                        .into_iter()
                                        .filter(|s| {
                                            !remote_inflight.contains(&s.id)
                                                && remote_next_due
                                                    .get(&s.id)
                                                    .is_none_or(|&due| now >= due)
                                        })
                                        .take(available_slots)
                                        .collect();
                                    if !due_specs.is_empty() {
                                        remote_poll_ts.store(
                                            Utc::now().timestamp_millis(),
                                            Ordering::Relaxed,
                                        );
                                        for spec in due_specs {
                                            remote_inflight.insert(spec.id.clone());
                                            sessions.register_host_spec(spec.clone());
                                            remote_tasks.spawn(async move {
                                                let res = tokio::time::timeout(
                                                    Duration::from_secs(10),
                                                    aexus_session::discover_remote_live_sessions(&spec),
                                                )
                                                .await;
                                                (spec.id, res)
                                            });
                                        }
                                    }
                                }
                            }

                            if changed {
                                let _ = ui_tx_bg.send(RuntimeUiEvent::SessionChanged);
                            }
                        }
                    }
                }
            });
        }

        // 3. Lightweight PTY lifecycle & Agent PTY activity-bucket transition supervisor.
        spawn_pty_state_supervisor(
            &handle,
            Arc::downgrade(&terminals),
            Arc::downgrade(&sessions),
            Arc::downgrade(&store),
            Arc::downgrade(&layout),
            ui_events_tx.clone(),
        );

        Ok(Self {
            store,
            remote,
            docs,
            review_basket: Arc::new(RwLock::new(basket)),
            multibuffer: Arc::new(RwLock::new(None)),
            terminals,
            sessions,
            surfaces: Arc::new(Mutex::new(surfaces)),
            layout,
            workspaces,
            active_workspace: Arc::new(RwLock::new(active_workspace)),
            active_host: Arc::new(RwLock::new(initial_host)),
            jump_to_line_request: Arc::new(RwLock::new(None)),
            jump_to_col_request: Arc::new(RwLock::new(None)),
            focus_editor_seq: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            ui_events_tx,
            started_at: Instant::now(),
            focused_workspace: RwLock::new(restored_focused_ws),
            closed_doc_stack: RwLock::new(Vec::new()),
            open_center_sessions: RwLock::new(Vec::new()),
            ui_harness_bridge: RwLock::new(None),
            discover_on_workspace_open: discover_local_sessions,
            load_ssh_config_enabled: load_ssh_config,
            last_remote_live_poll_ms,
            runtime_handle: handle,
            socket_path: RwLock::new(socket_path),
            window_width: RwLock::new(DEFAULT_WINDOW_WIDTH_PX),
            window_height: RwLock::new(DEFAULT_WINDOW_HEIGHT_PX),
            discovery_done_rx,
        })
    }
}

/// Resolves the candidate remote SSH `HostSpec`s that should be polled for active sessions,
/// honoring explicit `aexus.ade.activeSessions.monitoredHosts` user selection or automatically
/// selecting active remote workspaces, live remote terminals, reachable probed hosts, and `bupt208`.
pub(super) fn collect_monitored_remote_hosts(
    store: &AexusStore,
    remote: &RemoteService,
    workspaces: &RwLock<Vec<WorkspaceFolder>>,
    terminals: &RwLock<TerminalRegistry>,
    load_ssh_config_enabled: bool,
) -> Vec<HostSpec> {
    const MONITORED_HOSTS_PREF: &str = "aexus.ade.activeSessions.monitoredHosts";
    let mut candidate_ids: HashSet<HostId> = HashSet::new();

    if let Ok(Some(Some(saved))) = store.get_pref::<Option<Vec<HostId>>>(MONITORED_HOSTS_PREF) {
        for hid in saved {
            if !hid.is_local() {
                candidate_ids.insert(hid);
            }
        }
    } else {
        if load_ssh_config_enabled
            && let Some(bupt) = remote
                .get_host(&HostId::new("bupt208"))
                .or_else(|| remote.resolve_host("bupt208"))
        {
            candidate_ids.insert(bupt.id);
        }
        {
            let ws_guard = workspaces.read().unwrap_or_else(|e| e.into_inner());
            for ws in ws_guard.iter() {
                if !ws.root.is_local() {
                    candidate_ids.insert(ws.root.host.clone());
                }
            }
        }
        {
            let term_guard = terminals.read().unwrap_or_else(|e| e.into_inner());
            for term in term_guard.list() {
                if term.running && !term.host.is_local() {
                    candidate_ids.insert(term.host);
                }
            }
        }
        for (probe, _) in remote.latest_probes() {
            if probe.reachable && !probe.host.is_local() {
                candidate_ids.insert(probe.host);
            }
        }
    }

    let mut out = Vec::with_capacity(candidate_ids.len());
    let mut seen_canonical = HashSet::with_capacity(candidate_ids.len());
    for hid in candidate_ids {
        if let Some(spec) = remote
            .get_host(&hid)
            .or_else(|| remote.resolve_host(hid.as_str()))
            && !spec.id.is_local()
            && seen_canonical.insert(spec.id.clone())
        {
            out.push(spec);
        }
    }
    out
}

#[derive(Clone, PartialEq, Eq)]
struct PtyTrackedState {
    running: bool,
    exit_code: Option<i32>,
    agent_activity: Option<ActiveSessionActivity>,
    agent_session_id: Option<SessionId>,
}

fn spawn_pty_state_supervisor(
    handle: &tokio::runtime::Handle,
    terminals_weak: Weak<RwLock<TerminalRegistry>>,
    sessions_weak: Weak<SessionManager>,
    store_weak: Weak<AexusStore>,
    layout_weak: Weak<RwLock<AppLayoutState>>,
    ui_tx: broadcast::Sender<RuntimeUiEvent>,
) {
    handle.spawn(async move {
        let mut timer = tokio::time::interval(Duration::from_millis(500));
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        timer.tick().await;
        let mut prev_states: HashMap<TerminalId, PtyTrackedState> = HashMap::new();

        loop {
            timer.tick().await;
            let (Some(terminals), Some(layout)) = (terminals_weak.upgrade(), layout_weak.upgrade())
            else {
                break;
            };

            let all_terms = {
                let reg = terminals.read().unwrap_or_else(|e| e.into_inner());
                if reg.session_count() == 0 && prev_states.is_empty() {
                    continue;
                }
                reg.list()
            };

            let focused_sid = {
                let lg = layout.read().unwrap_or_else(|e| e.into_inner());
                match &lg.active_memory().active_center_view {
                    CenterViewKind::Session { session_id } => Some(session_id.clone()),
                    _ => None,
                }
            };

            let now_ms = Utc::now().timestamp_millis();
            let mut next_states: HashMap<TerminalId, PtyTrackedState> =
                HashMap::with_capacity(all_terms.len());
            let mut terminal_changed = false;
            let mut session_changed = false;
            let mut exited_agent_sessions: Vec<(SessionId, TerminalId)> = Vec::new();

            for term in &all_terms {
                let (agent_activity, agent_session_id) = match &term.kind {
                    TerminalKind::AgentSession { session_id, .. } => {
                        let is_focused = focused_sid.as_ref() == Some(session_id);
                        (
                            Some(classify_pty_activity(term, is_focused, now_ms)),
                            Some(session_id.clone()),
                        )
                    }
                    TerminalKind::Shell => (None, None),
                };
                let cur = PtyTrackedState {
                    running: term.running,
                    exit_code: term.exit_code,
                    agent_activity,
                    agent_session_id,
                };
                if let Some(prev) = prev_states.get(&term.id) {
                    if prev.running != cur.running || prev.exit_code != cur.exit_code {
                        terminal_changed = true;
                        if let TerminalKind::AgentSession { session_id, .. } = &term.kind {
                            session_changed = true;
                            if !cur.running {
                                exited_agent_sessions.push((session_id.clone(), term.id.clone()));
                            }
                        }
                    } else if prev.agent_activity != cur.agent_activity {
                        session_changed = true;
                    }
                } else {
                    terminal_changed = true;
                    if let TerminalKind::AgentSession { session_id, .. } = &term.kind {
                        session_changed = true;
                        if !cur.running {
                            exited_agent_sessions.push((session_id.clone(), term.id.clone()));
                        }
                    }
                }
                next_states.insert(term.id.clone(), cur);
            }

            for (old_id, old_state) in &prev_states {
                if !next_states.contains_key(old_id) {
                    terminal_changed = true;
                    if let Some(ref sid) = old_state.agent_session_id {
                        session_changed = true;
                        exited_agent_sessions.push((sid.clone(), old_id.clone()));
                    }
                }
            }
            prev_states = next_states;

            if terminal_changed {
                let reg = terminals.read().unwrap_or_else(|e| e.into_inner());
                let _ = reg.refresh_snapshot();
            }

            if !exited_agent_sessions.is_empty()
                && let (Some(sessions), Some(store)) =
                    (sessions_weak.upgrade(), store_weak.upgrade())
            {
                for (sid, _exited_tid) in exited_agent_sessions {
                    let has_live_pty = {
                        let reg = terminals.read().unwrap_or_else(|e| e.into_inner());
                        reg.terminal_for_session(&sid)
                            .and_then(|tid| reg.get(&tid))
                            .is_some_and(|t| t.running)
                    };
                    if !has_live_pty
                        && let Some(sum) = sessions.clear_exited_pty_state(&sid).await
                    {
                        let _ = store.upsert_session_async(&sum);
                    }
                }
            }

            if terminal_changed {
                let _ = ui_tx.send(RuntimeUiEvent::TerminalChanged);
            }
            if session_changed {
                let _ = ui_tx.send(RuntimeUiEvent::SessionChanged);
            }
        }
    });
}
