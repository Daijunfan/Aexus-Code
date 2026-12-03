use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use aexus_contract::{
    HostId, ResourceId, SessionEventKind, SessionId, WorkspaceFolder, WorkspaceId,
    default_ipc_socket_path,
};
use aexus_doc::DocumentStore;
use aexus_remote::{ControlMasterConfig, HostCatalog, RemoteCache, RemoteService};
use aexus_review::ReviewBasket;
use aexus_session::SessionManager;
use aexus_store::AexusStore;
use aexus_surface::{SurfaceContext, SurfaceHost};
use aexus_terminal::TerminalRegistry;
use tokio::sync::{broadcast, watch};

use super::host_ops::parse_host_key_policy_pair;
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
            sessions.hydrate_persisted_summaries_sync(stored_sessions);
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

        let (discovery_done_tx, discovery_done_rx) = watch::channel(!discover_local_sessions);
        if discover_local_sessions {
            let sessions_bg = Arc::downgrade(&sessions);
            let ui_tx_bg = ui_events_tx.clone();
            handle.spawn(async move {
                let mut timer = tokio::time::interval(Duration::from_secs(20));
                timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    timer.tick().await;
                    let Some(sessions) = sessions_bg.upgrade() else { break };
                    if sessions.discover_local_sessions(None).await > 0 {
                        let _ = ui_tx_bg.send(RuntimeUiEvent::SessionChanged);
                    }
                    let _ = discovery_done_tx.send_if_modified(|done| {
                        let changed = !*done;
                        *done = true;
                        changed
                    });
                }
            });
            let sessions_bg = Arc::downgrade(&sessions);
            let ui_tx_bg = ui_events_tx.clone();
            handle.spawn(async move {
                let mut timer = tokio::time::interval(Duration::from_secs(2));
                timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    timer.tick().await;
                    let Some(sessions) = sessions_bg.upgrade() else { break };
                    if sessions.refresh_running_codex_sessions().await {
                        let _ = ui_tx_bg.send(RuntimeUiEvent::SessionChanged);
                    }
                }
            });
        }

        Ok(Self {
            store,
            remote,
            docs,
            review_basket: Arc::new(RwLock::new(basket)),
            multibuffer: Arc::new(RwLock::new(None)),
            terminals: Arc::new(RwLock::new(terminal_registry)),
            sessions,
            surfaces: Arc::new(Mutex::new(surfaces)),
            layout: Arc::new(RwLock::new(layout)),
            workspaces: Arc::new(RwLock::new(workspaces)),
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
            runtime_handle: handle,
            socket_path: RwLock::new(socket_path),
            window_width: RwLock::new(DEFAULT_WINDOW_WIDTH_PX),
            window_height: RwLock::new(DEFAULT_WINDOW_HEIGHT_PX),
            discovery_done_rx,
        })
    }
}
