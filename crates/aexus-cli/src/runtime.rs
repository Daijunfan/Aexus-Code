use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use aexus_contract::{
    AppLayoutState, AppStatusSnapshot, CenterViewKind, ContextChip, ContextChipKind, DocumentId,
    EngineKind, HostId, HostSpec, IpcCommand, LayoutPreset, PanelId, ResourceId, SaveFileOutcome,
    SurfaceId, TerminalGridSpec, TerminalRouteContext, WorkspaceFolder, WorkspaceId, WorkbenchMode,
    default_ipc_socket_path,
};
use aexus_design::{
    RIGHT_PANEL_FIRST_OPEN_THRESHOLD_PX, clamp_bottom_panel_height, clamp_left_sidebar_width,
    clamp_right_panel_manual_width, compute_initial_right_panel_width,
};
use aexus_doc::DocumentStore;
use aexus_fs::{
    OmniJumpIndex, SearchOptions, WorktreeManager, list_directory, read_file_string,
    search_workspace_with_options,
};
use aexus_remote::{ControlMasterConfig, HostCatalog, RemoteCache, RemoteService};
use aexus_review::{MultibufferSession, ReviewBasket, collect_git_diff};
use aexus_session::{CreateSessionParams, SessionManager};
use aexus_store::{AexusStore, WorkspaceRecord};
use aexus_surface::{SurfaceContext, SurfaceHost};
use aexus_terminal::{SpawnTerminalRequest, TerminalRegistry};
use chrono::Utc;
use serde_json::{Value, json};
use tokio::sync::{broadcast, watch};
use uuid::Uuid;

const UI_EVENTS_BROADCAST_CAPACITY: usize = 256;
const DEFAULT_WINDOW_WIDTH_PX: f32 = 1440.0;
const DEFAULT_WINDOW_HEIGHT_PX: f32 = 900.0;

/// UI notification events broadcast whenever `AexusRuntime` state mutates via IPC, CLI, or UI actions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimeUiEvent {
    LayoutChanged,
    ThemeChanged,
    WorkspaceChanged,
    EditorChanged,
    ReviewChanged,
    HostsChanged,
    TerminalChanged,
    SessionChanged,
    SurfaceChanged,
    OpenCloudHostsView,
    QuitRequested,
}

/// Single headless source-of-truth workbench engine shared by `aexus-cli` (headless & IPC)
/// and `aexus-app` / `aexus-ui` (GPUI native desktop shell).
pub struct AexusRuntime {
    pub store: Arc<AexusStore>,
    pub remote: Arc<RemoteService>,
    pub docs: Arc<DocumentStore>,
    pub review_basket: Arc<RwLock<ReviewBasket>>,
    pub multibuffer: Arc<RwLock<Option<MultibufferSession>>>,
    pub terminals: Arc<RwLock<TerminalRegistry>>,
    pub sessions: Arc<SessionManager>,
    pub surfaces: Arc<Mutex<SurfaceHost>>,
    pub layout: Arc<RwLock<AppLayoutState>>,
    pub workspaces: Arc<RwLock<Vec<WorkspaceFolder>>>,
    pub active_workspace: Arc<RwLock<Option<WorkspaceId>>>,
    pub active_host: Arc<RwLock<HostId>>,
    pub ui_events_tx: broadcast::Sender<RuntimeUiEvent>,
    pub started_at: Instant,

    runtime_handle: tokio::runtime::Handle,
    socket_path: RwLock<String>,
    window_width: RwLock<f32>,
    window_height: RwLock<f32>,
    discovery_done_rx: watch::Receiver<bool>,
}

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
            terminal_registry.register_host_spec(host);
        }

        let mut basket = ReviewBasket::new();
        if let Ok(notes) = store.list_review_notes(None) {
            let mut seen_resources = std::collections::HashSet::new();
            for note in notes {
                seen_resources.insert(note.resource.clone());
                basket.insert_note(note);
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

        let (ui_events_tx, _) = broadcast::channel(UI_EVENTS_BROADCAST_CAPACITY);

        let (discovery_done_tx, discovery_done_rx) = watch::channel(!discover_local_sessions);
        if discover_local_sessions {
            let sessions_bg = Arc::clone(&sessions);
            let ui_tx_bg = ui_events_tx.clone();
            handle.spawn(async move {
                let count = sessions_bg.discover_local_sessions(None).await;
                let _ = discovery_done_tx.send(true);
                if count > 0 {
                    let _ = ui_tx_bg.send(RuntimeUiEvent::SessionChanged);
                }
            });
        }

        Ok(Self {
            store,
            remote,
            docs: Arc::new(DocumentStore::new()),
            review_basket: Arc::new(RwLock::new(basket)),
            multibuffer: Arc::new(RwLock::new(None)),
            terminals: Arc::new(RwLock::new(terminal_registry)),
            sessions,
            surfaces: Arc::new(Mutex::new(surfaces)),
            layout: Arc::new(RwLock::new(layout)),
            workspaces: Arc::new(RwLock::new(workspaces)),
            active_workspace: Arc::new(RwLock::new(active_workspace)),
            active_host: Arc::new(RwLock::new(initial_host)),
            ui_events_tx,
            started_at: Instant::now(),
            runtime_handle: handle,
            socket_path: RwLock::new(socket_path),
            window_width: RwLock::new(DEFAULT_WINDOW_WIDTH_PX),
            window_height: RwLock::new(DEFAULT_WINDOW_HEIGHT_PX),
            discovery_done_rx,
        })
    }

    pub fn runtime_handle(&self) -> &tokio::runtime::Handle {
        &self.runtime_handle
    }

    pub fn set_socket_path(&self, path: impl Into<String>) {
        let path_str = path.into();
        if let Ok(mut guard) = self.socket_path.write() {
            *guard = path_str.clone();
        }
        if let Ok(mut surfaces) = self.surfaces.lock() {
            surfaces.set_ipc_socket_path(path_str);
        }
    }

    /// Updates the active IPC socket path on both the runtime and the [`SurfaceHost`].
    pub fn set_ipc_socket_path(&self, path: impl Into<String>) {
        self.set_socket_path(path);
    }

    pub fn socket_path(&self) -> String {
        self.socket_path
            .read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| default_ipc_socket_path())
    }

    pub fn set_window_size(&self, width: f32, height: f32) {
        if let Ok(mut w) = self.window_width.write() {
            *w = width.max(320.0);
        }
        if let Ok(mut h) = self.window_height.write() {
            *h = height.max(240.0);
        }
    }

    pub fn subscribe_ui_events(&self) -> broadcast::Receiver<RuntimeUiEvent> {
        self.ui_events_tx.subscribe()
    }

    fn emit(&self, event: RuntimeUiEvent) {
        let _ = self.ui_events_tx.send(event);
    }

    fn persist_layout(&self, layout: &AppLayoutState) {
        if let Err(err) = self.store.save_layout_state(layout) {
            tracing::warn!("failed to persist layout state: {err}");
        }
    }

    fn window_dims(&self) -> (f32, f32) {
        let w = self
            .window_width
            .read()
            .map(|g| *g)
            .unwrap_or(DEFAULT_WINDOW_WIDTH_PX);
        let h = self
            .window_height
            .read()
            .map(|g| *g)
            .unwrap_or(DEFAULT_WINDOW_HEIGHT_PX);
        (w, h)
    }

    fn resolve_host_id_or_alias(&self, host_id: &HostId) -> Result<HostSpec, String> {
        self.remote
            .get_host(host_id)
            .or_else(|| self.remote.resolve_host(host_id.as_str()))
            .ok_or_else(|| format!("host not found: {}", host_id.as_str()))
    }

    fn open_panel_with_fix2(
        layout: &mut AppLayoutState,
        panel: PanelId,
        open: bool,
        window_width: f32,
    ) {
        let mem = layout.active_memory_mut();
        match panel {
            PanelId::Left => mem.left_open = open,
            PanelId::Bottom => mem.bottom_open = open,
            PanelId::Right => {
                let was_open = mem.right_open;
                mem.right_open = open;
                // Structural Fix #2: ONLY on first open when !user_resized and width < 380px.
                if open
                    && !was_open
                    && !mem.right_user_resized
                    && mem.right_width < RIGHT_PANEL_FIRST_OPEN_THRESHOLD_PX
                {
                    mem.right_width = compute_initial_right_panel_width(
                        window_width,
                        Some(mem.right_width),
                        mem.right_user_resized,
                    );
                }
            }
        }
    }

    /// Executes any `IpcCommand` across all 8 workbench families (`app`, `workspace`, `editor`,
    /// `host`, `terminal`, `engine`, `session`, `surface`).
    pub async fn execute(&self, cmd: IpcCommand) -> Result<Value, String> {
        match cmd {
            // =================================================================
            // 1. APP
            // =================================================================
            IpcCommand::AppPing => Ok(json!({
                "pong": true,
                "pid": std::process::id(),
                "version": env!("CARGO_PKG_VERSION"),
                "uptime_ms": self.started_at.elapsed().as_millis() as u64,
            })),

            IpcCommand::AppStatus => {
                let layout = self.layout.read().unwrap().clone();
                let open_tabs = self.docs.list_tabs().len();
                let active_terminals = self.terminals.read().unwrap().live_count();
                let active_sessions = self.sessions.list(None, None).await.len();
                let snapshot = AppStatusSnapshot {
                    pid: std::process::id(),
                    version: env!("CARGO_PKG_VERSION").to_owned(),
                    uptime_ms: self.started_at.elapsed().as_millis() as u64,
                    mode: layout.mode,
                    theme: layout.theme,
                    layout,
                    open_tabs,
                    active_terminals,
                    active_sessions,
                    rss_bytes: current_rss_bytes(),
                    socket_path: self.socket_path(),
                };
                to_json(&snapshot)
            }

            IpcCommand::AppSetMode { mode } => {
                // Structural Fix #1: swap independent ModeLayoutMemory, increment LayoutEpoch,
                // NEVER force-open collapsed left sidebar, NEVER kill terminals/sessions.
                let snapshot = {
                    let mut layout = self.layout.write().unwrap();
                    if layout.mode != mode {
                        layout.mode = mode;
                        layout.bump_epoch();
                    }
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppToggleMode => {
                let snapshot = {
                    let mut layout = self.layout.write().unwrap();
                    layout.mode = layout.mode.toggle();
                    layout.bump_epoch();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppSetTheme { theme } => {
                let snapshot = {
                    let mut layout = self.layout.write().unwrap();
                    layout.theme = theme;
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::ThemeChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppToggleTheme => {
                let snapshot = {
                    let mut layout = self.layout.write().unwrap();
                    layout.theme = layout.theme.toggle();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::ThemeChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppTogglePanel { panel } => {
                let (win_w, _) = self.window_dims();
                let snapshot = {
                    let mut layout = self.layout.write().unwrap();
                    let next_open = match panel {
                        PanelId::Left => !layout.active_memory().left_open,
                        PanelId::Bottom => !layout.active_memory().bottom_open,
                        PanelId::Right => !layout.active_memory().right_open,
                    };
                    Self::open_panel_with_fix2(&mut layout, panel, next_open, win_w);
                    layout.bump_epoch();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppSetPanelVisibility { panel, open } => {
                let (win_w, _) = self.window_dims();
                let snapshot = {
                    let mut layout = self.layout.write().unwrap();
                    Self::open_panel_with_fix2(&mut layout, panel, open, win_w);
                    layout.bump_epoch();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppResizePanel {
                panel,
                size_px,
                user_resized,
            } => {
                let (win_w, win_h) = self.window_dims();
                let snapshot = {
                    let mut layout = self.layout.write().unwrap();
                    let mem = layout.active_memory_mut();
                    match panel {
                        PanelId::Left => {
                            mem.left_width = clamp_left_sidebar_width(size_px, win_w);
                        }
                        PanelId::Bottom => {
                            mem.bottom_height = clamp_bottom_panel_height(size_px, win_h);
                        }
                        PanelId::Right => {
                            // Structural Fix #2: manual resize sets user_resized = true and
                            // NEVER shrinks back to 45% ceiling.
                            mem.right_width = clamp_right_panel_manual_width(size_px, win_w);
                            if user_resized {
                                mem.right_user_resized = true;
                            }
                        }
                    }
                    layout.bump_epoch();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppApplyPreset { preset } => {
                let (win_w, _) = self.window_dims();
                let (left, bottom, right) = match preset {
                    LayoutPreset::Preset1 => (true, false, false),
                    LayoutPreset::Preset2 => (true, false, true),
                    LayoutPreset::Preset3 => (true, true, true),
                    LayoutPreset::Preset4 => (false, false, false),
                };
                let snapshot = {
                    let mut layout = self.layout.write().unwrap();
                    Self::open_panel_with_fix2(&mut layout, PanelId::Left, left, win_w);
                    Self::open_panel_with_fix2(&mut layout, PanelId::Bottom, bottom, win_w);
                    Self::open_panel_with_fix2(&mut layout, PanelId::Right, right, win_w);
                    layout.bump_epoch();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppSetCenterView { view } => {
                let is_cloud_hosts = matches!(view, CenterViewKind::CloudHosts);
                let session_to_hydrate = match &view {
                    CenterViewKind::Session { session_id } => Some(session_id.clone()),
                    _ => None,
                };
                let snapshot = {
                    let mut layout = self.layout.write().unwrap();
                    layout.active_memory_mut().active_center_view = view;
                    layout.bump_epoch();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                if is_cloud_hosts {
                    self.emit(RuntimeUiEvent::OpenCloudHostsView);
                }
                if let Some(sid) = session_to_hydrate {
                    if self.sessions.is_external_discovered(&sid) {
                        let sessions = Arc::clone(&self.sessions);
                        let ui_tx = self.ui_events_tx.clone();
                        self.runtime_handle.spawn(async move {
                            if sessions.ensure_history_loaded(&sid).await.is_ok() {
                                let _ = ui_tx.send(RuntimeUiEvent::SessionChanged);
                            }
                        });
                    }
                    self.emit(RuntimeUiEvent::SessionChanged);
                }
                to_json(&snapshot)
            }

            IpcCommand::AppQuit => {
                self.emit(RuntimeUiEvent::QuitRequested);
                Ok(json!({ "quitting": true }))
            }

            // =================================================================
            // 2. WORKSPACE
            // =================================================================
            IpcCommand::WorkspaceList => {
                let list = self.workspaces.read().unwrap().clone();
                to_json(&list)
            }

            IpcCommand::WorkspaceOpen { root, name } => {
                let now = Utc::now().timestamp_millis();
                let folder = {
                    let mut list = self.workspaces.write().unwrap();
                    if let Some(existing_idx) = list.iter().position(|w| w.root == root) {
                        for (i, ws) in list.iter_mut().enumerate() {
                            ws.active = i == existing_idx;
                        }
                        list[existing_idx].clone()
                    } else {
                        for ws in list.iter_mut() {
                            ws.active = false;
                        }
                        let derived_name = name
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| derive_workspace_name(&root.path));
                        let ws = WorkspaceFolder {
                            id: WorkspaceId::generate(),
                            name: derived_name,
                            root: root.clone(),
                            active: true,
                            added_at_ms: now,
                        };
                        let sort_order = list.len() as i64;
                        let rec = WorkspaceRecord::from_workspace_folder(&ws, sort_order, false, now);
                        self.store
                            .upsert_workspace(&rec)
                            .map_err(|e| e.to_string())?;
                        list.push(ws.clone());
                        ws
                    }
                };
                *self.active_workspace.write().unwrap() = Some(folder.id.clone());
                *self.active_host.write().unwrap() = folder.root.host.clone();
                self.emit(RuntimeUiEvent::WorkspaceChanged);
                to_json(&folder)
            }

            IpcCommand::WorkspaceClose { workspace_id } => {
                let removed = {
                    let mut list = self.workspaces.write().unwrap();
                    let Some(pos) = list.iter().position(|w| w.id == workspace_id) else {
                        return Err(format!("workspace not found: {workspace_id}"));
                    };
                    let removed = list.remove(pos);
                    if removed.active && let Some(first) = list.first_mut() {
                        first.active = true;
                        *self.active_workspace.write().unwrap() = Some(first.id.clone());
                        *self.active_host.write().unwrap() = first.root.host.clone();
                    } else if list.is_empty() {
                        *self.active_workspace.write().unwrap() = None;
                    }
                    removed
                };
                let _ = self.store.delete_workspace(&workspace_id);
                self.emit(RuntimeUiEvent::WorkspaceChanged);
                to_json(&removed)
            }

            IpcCommand::WorkspaceSelect { workspace_id } => {
                let selected = {
                    let mut list = self.workspaces.write().unwrap();
                    let Some(pos) = list.iter().position(|w| w.id == workspace_id) else {
                        return Err(format!("workspace not found: {workspace_id}"));
                    };
                    for (idx, ws) in list.iter_mut().enumerate() {
                        ws.active = idx == pos;
                    }
                    list[pos].clone()
                };
                *self.active_workspace.write().unwrap() = Some(selected.id.clone());
                *self.active_host.write().unwrap() = selected.root.host.clone();
                self.emit(RuntimeUiEvent::WorkspaceChanged);
                to_json(&selected)
            }

            IpcCommand::WorkspaceListFiles { root, max_depth } => {
                let depth = max_depth.unwrap_or(1);
                if root.is_local() {
                    let path = root.path.clone();
                    let entries = tokio::task::spawn_blocking(move || {
                        list_directory(&path, None, depth)
                    })
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                    to_json(&entries)
                } else {
                    let entries = self.remote.ls(&root).await.map_err(|e| e.to_string())?;
                    to_json(&entries)
                }
            }

            IpcCommand::WorkspaceSearch {
                root,
                query,
                case_sensitive,
                regex,
                max_results,
            } => {
                if !root.is_local() {
                    return Err(format!(
                        "remote workspace search not yet supported for {}",
                        root.to_uri()
                    ));
                }
                let path = root.path.clone();
                let mut opts = SearchOptions::new(query, regex, max_results.unwrap_or(200));
                if case_sensitive {
                    opts.case_sensitive = Some(true);
                }
                let matches = tokio::task::spawn_blocking(move || {
                    search_workspace_with_options(&path, &opts)
                })
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
                to_json(&matches)
            }

            IpcCommand::WorkspaceListWorktrees { root } => {
                if !root.is_local() {
                    return Err(format!(
                        "worktrees are only supported for local repositories: {}",
                        root.to_uri()
                    ));
                }
                let path = root.path.clone();
                let worktrees = tokio::task::spawn_blocking(move || {
                    WorktreeManager::new(&path).list_worktrees()
                })
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
                to_json(&worktrees)
            }

            IpcCommand::WorkspaceOmniJump { query, limit } => {
                let workspaces = self.workspaces.read().unwrap().clone();
                let hosts = self.remote.list_hosts();
                let terminals = self.terminals.read().unwrap().list();
                let sessions = self.sessions.list(None, None).await;
                let active_local_root = workspaces
                    .iter()
                    .find(|w| w.active && w.root.is_local())
                    .or_else(|| workspaces.iter().find(|w| w.root.is_local()))
                    .map(|w| w.root.path.clone());

                let max_items = limit.unwrap_or(25);
                let results = tokio::task::spawn_blocking(move || {
                    let mut idx = OmniJumpIndex::with_builtin_commands();
                    idx.set_workspaces(&workspaces);
                    idx.set_hosts(&hosts);
                    idx.set_terminals(&terminals);
                    idx.set_sessions(&sessions);
                    if let Some(root) = active_local_root {
                        let _ = idx.index_workspace(root);
                    }
                    idx.query(&query, max_items)
                })
                .await
                .map_err(|e| e.to_string())?;
                to_json(&results)
            }

            // =================================================================
            // 3. EDITOR
            // =================================================================
            IpcCommand::EditorListTabs => {
                let tabs = self.docs.list_tabs();
                to_json(&tabs)
            }

            IpcCommand::EditorOpen {
                resource,
                line,
                column,
            } => {
                let doc_id = if let Some(existing) = self.docs.find_by_resource(&resource) {
                    existing
                } else if resource.is_local() {
                    self.docs
                        .open_local(&resource.path)
                        .map_err(|e| e.to_string())?
                } else {
                    let content = self
                        .remote
                        .read_text(&resource)
                        .await
                        .map_err(|e| e.to_string())?;
                    self.docs.open_with_content(resource.clone(), content)
                };

                self.docs.set_active(&doc_id);
                {
                    let mut layout = self.layout.write().unwrap();
                    layout.active_memory_mut().active_tab_uri = Some(resource.to_uri());
                    layout.active_memory_mut().active_center_view = CenterViewKind::Editor;
                    self.persist_layout(&layout);
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                self.emit(RuntimeUiEvent::LayoutChanged);

                let tab = self
                    .docs
                    .list_tabs()
                    .into_iter()
                    .find(|t| t.document_id == doc_id);
                Ok(json!({
                    "document_id": doc_id,
                    "tab": tab,
                    "line": line,
                    "column": column,
                }))
            }

            IpcCommand::EditorClose { document_id } => {
                let resolved_id = self
                    .resolve_open_document(document_id.as_str())
                    .ok_or_else(|| format!("document not found: {document_id}"))?;
                let closed = self.docs.close(&resolved_id);
                if !closed {
                    return Err(format!("document not found: {document_id}"));
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                Ok(json!({ "closed": true, "document_id": resolved_id }))
            }

            IpcCommand::EditorRead { resource } => {
                let target_str = if resource.is_local() {
                    resource.path.clone()
                } else {
                    resource.to_uri()
                };
                if let Some(doc_id) = self.resolve_open_document(&target_str) {
                    let lock = self
                        .docs
                        .get(&doc_id)
                        .ok_or_else(|| format!("document disappeared: {doc_id}"))?;
                    let (actual_resource, content) = {
                        let buf = lock.read().unwrap();
                        (buf.resource().clone(), buf.text())
                    };
                    return Ok(json!({
                        "document_id": doc_id,
                        "resource": actual_resource,
                        "content": content,
                    }));
                }

                let content = if resource.is_local() {
                    if Uuid::parse_str(resource.path.trim()).is_ok()
                        && !Path::new(resource.path.trim()).exists()
                    {
                        return Err(format!("document not found: {}", resource.path));
                    }
                    read_file_string(&resource.path).map_err(|e| e.to_string())?
                } else {
                    self.remote
                        .read_text(&resource)
                        .await
                        .map_err(|e| e.to_string())?
                };
                Ok(json!({
                    "resource": resource,
                    "content": content,
                }))
            }

            IpcCommand::EditorWrite { resource, content } => {
                let target_str = if resource.is_local() {
                    resource.path.clone()
                } else {
                    resource.to_uri()
                };
                let doc_id = if let Some(existing) = self.resolve_open_document(&target_str) {
                    existing
                } else if !looks_like_open_on_demand_path(&resource) {
                    return Err(format!("document not found: {target_str}"));
                } else if resource.is_local() && Path::new(&resource.path).exists() {
                    self.docs
                        .open_local(&resource.path)
                        .map_err(|e| e.to_string())?
                } else {
                    self.docs.open_with_content(resource.clone(), "")
                };

                let (len_bytes, actual_resource) = {
                    let lock = self
                        .docs
                        .get(&doc_id)
                        .ok_or_else(|| format!("document not found: {doc_id}"))?;
                    let buf = lock.read().unwrap();
                    (buf.len_bytes(), buf.resource().clone())
                };
                let revision = self
                    .docs
                    .edit(&doc_id, 0..len_bytes, &content)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::EditorChanged);
                Ok(json!({
                    "document_id": doc_id,
                    "resource": actual_resource,
                    "revision": revision,
                    "dirty": true,
                }))
            }

            IpcCommand::EditorSave { document_id } => {
                let target_id = match document_id {
                    Some(ref target) => self
                        .resolve_open_document(target.as_str())
                        .ok_or_else(|| format!("document not found: {target}"))?,
                    None => self
                        .docs
                        .active_document()
                        .ok_or_else(|| "no active document to save".to_owned())?,
                };
                let outcome = self.save_document_by_id(&target_id, false).await;
                self.emit(RuntimeUiEvent::EditorChanged);
                to_json(&outcome)
            }

            IpcCommand::EditorSaveAll => {
                let mut outcomes = self.docs.save_all();
                let dirty_remote_ids: Vec<DocumentId> = self
                    .docs
                    .list_tabs()
                    .into_iter()
                    .filter(|t| t.dirty && !t.resource.is_local())
                    .map(|t| t.document_id)
                    .collect();
                for id in dirty_remote_ids {
                    outcomes.push(self.save_document_by_id(&id, false).await);
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                to_json(&outcomes)
            }

            IpcCommand::EditorOpenMultibuffer { slices } => {
                // Structural Fix #3: preload any remote resources into shared DocumentStore
                // so MultibufferSession shares the exact same TextBuffer instances.
                for slice in &slices {
                    if !slice.resource.is_local()
                        && self.docs.find_by_resource(&slice.resource).is_none()
                    {
                        let content = self
                            .remote
                            .read_text(&slice.resource)
                            .await
                            .map_err(|e| e.to_string())?;
                        self.docs
                            .open_with_content(slice.resource.clone(), content);
                    }
                }
                let session = MultibufferSession::open((*self.docs).clone(), &slices)
                    .map_err(|e| e.to_string())?;
                let summary = json!({
                    "file_count": session.file_order().len(),
                    "excerpt_count": session.excerpts().len(),
                    "row_count": session.rows().len(),
                    "rows": session.rows(),
                });
                *self.multibuffer.write().unwrap() = Some(session);
                {
                    let mut layout = self.layout.write().unwrap();
                    layout.active_memory_mut().active_center_view = CenterViewKind::Multibuffer;
                    layout.bump_epoch();
                    self.persist_layout(&layout);
                }
                self.emit(RuntimeUiEvent::EditorChanged);
                self.emit(RuntimeUiEvent::LayoutChanged);
                Ok(summary)
            }

            IpcCommand::EditorSaveMultibuffer => {
                let outcomes = {
                    let mut guard = self.multibuffer.write().unwrap();
                    let session = guard
                        .as_mut()
                        .ok_or_else(|| "no active multibuffer session".to_owned())?;
                    session.save_all()
                };
                self.emit(RuntimeUiEvent::EditorChanged);
                to_json(&outcomes)
            }

            IpcCommand::EditorDiff { root, scope } => {
                if !root.is_local() {
                    return Err(format!(
                        "git diff is only supported for local repositories: {}",
                        root.to_uri()
                    ));
                }
                let path = root.path.clone();
                let diffs = tokio::task::spawn_blocking(move || collect_git_diff(&path, scope))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                let reviewed_hunks: Vec<_> = {
                    let basket = self.review_basket.read().unwrap();
                    diffs
                        .iter()
                        .flat_map(|d| d.to_hunk_summaries(|id| basket.is_reviewed(id)))
                        .collect()
                };
                Ok(json!({
                    "files": diffs,
                    "hunks": reviewed_hunks,
                }))
            }

            IpcCommand::EditorMarkHunkReviewed { hunk_id, reviewed } => {
                {
                    let mut basket = self.review_basket.write().unwrap();
                    if reviewed {
                        basket.mark_reviewed(hunk_id.clone());
                    } else {
                        basket.unmark_reviewed(&hunk_id);
                    }
                }
                let resource = self
                    .workspaces
                    .read()
                    .unwrap()
                    .iter()
                    .find(|w| w.active)
                    .map(|w| w.root.clone())
                    .unwrap_or_else(|| ResourceId::local("."));
                let _ = self.store.set_review_hunk(&resource, &hunk_id, reviewed);
                self.emit(RuntimeUiEvent::ReviewChanged);
                Ok(json!({
                    "hunk_id": hunk_id,
                    "reviewed": reviewed,
                }))
            }

            IpcCommand::EditorAddReviewNote {
                resource,
                hunk_id,
                line,
                body,
            } => {
                let note = {
                    let mut basket = self.review_basket.write().unwrap();
                    basket.add_note(resource, hunk_id, line, body)
                };
                self.store
                    .upsert_review_note(&note)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::ReviewChanged);
                to_json(&note)
            }

            IpcCommand::EditorListReviewNotes => {
                let notes = self.review_basket.read().unwrap().list_notes().to_vec();
                to_json(&notes)
            }

            IpcCommand::EditorRemoveReviewNote { note_id } => {
                let removed = self
                    .review_basket
                    .write()
                    .unwrap()
                    .remove_note(&note_id)
                    .ok_or_else(|| format!("review note not found: {note_id}"))?;
                let _ = self.store.delete_review_note(&note_id);
                self.emit(RuntimeUiEvent::ReviewChanged);
                to_json(&removed)
            }

            IpcCommand::EditorSendReviewBasket { session_id } => {
                let markdown = self.review_basket.read().unwrap().export_markdown(None);
                let chip = ContextChip {
                    id: format!("review-basket-{}", Uuid::new_v4()),
                    label: "Review Basket".to_owned(),
                    kind: ContextChipKind::DiffReviewBasket,
                    payload: markdown.clone(),
                };

                if let Some(sid) = session_id {
                    // Structural Fix #5: attaching review basket chip NEVER auto-sends!
                    let summary = self
                        .sessions
                        .attach_context_chip(&sid, chip.clone())
                        .await
                        .map_err(|e| e.to_string())?;
                    let _ = self.store.upsert_session(&summary);
                    self.emit(RuntimeUiEvent::SessionChanged);
                    Ok(json!({
                        "session_id": sid,
                        "attached": true,
                        "chip": chip,
                        "markdown": markdown,
                    }))
                } else {
                    Ok(json!({
                        "session_id": null,
                        "attached": false,
                        "chip": chip,
                        "markdown": markdown,
                    }))
                }
            }

            // =================================================================
            // 4. HOST
            // =================================================================
            IpcCommand::HostList => {
                let hosts = self.remote.list_hosts();
                to_json(&hosts)
            }

            IpcCommand::HostGet { host_id } => {
                let host = self.resolve_host_id_or_alias(&host_id)?;
                to_json(&host)
            }

            IpcCommand::HostAdd { spec } => {
                self.remote.upsert_host(spec.clone());
                self.store
                    .upsert_cloud_host(&spec)
                    .map_err(|e| e.to_string())?;
                self.terminals
                    .write()
                    .unwrap()
                    .register_host_spec(spec.clone());
                self.emit(RuntimeUiEvent::HostsChanged);
                to_json(&spec)
            }

            IpcCommand::HostUpdate { spec } => {
                self.remote.upsert_host(spec.clone());
                self.store
                    .upsert_cloud_host(&spec)
                    .map_err(|e| e.to_string())?;
                self.terminals
                    .write()
                    .unwrap()
                    .register_host_spec(spec.clone());
                self.emit(RuntimeUiEvent::HostsChanged);
                to_json(&spec)
            }

            IpcCommand::HostRemove { host_id } => {
                let resolved = self.resolve_host_id_or_alias(&host_id)?;
                let removed = self.remote.remove_host(&resolved.id);
                let _ = self.store.delete_cloud_host(&resolved.id);
                self.terminals
                    .write()
                    .unwrap()
                    .remove_host_spec(&resolved.id);
                self.emit(RuntimeUiEvent::HostsChanged);
                to_json(&removed)
            }

            IpcCommand::HostImportSshConfig { path } => {
                let imported_count = self
                    .remote
                    .reload_ssh_config(path.as_deref().map(Path::new))
                    .map_err(|e| e.to_string())?;
                let all_hosts = self.remote.list_hosts();
                {
                    let mut term_reg = self.terminals.write().unwrap();
                    for h in &all_hosts {
                        term_reg.register_host_spec(h.clone());
                    }
                }
                self.emit(RuntimeUiEvent::HostsChanged);
                Ok(json!({
                    "imported_count": imported_count,
                    "total_hosts": all_hosts.len(),
                }))
            }

            IpcCommand::HostProbe { host_id } => {
                let resolved = self.resolve_host_id_or_alias(&host_id)?;
                let result = self
                    .remote
                    .probe_host(&resolved.id)
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&result)
            }

            IpcCommand::HostProbeAll => {
                let results = self.remote.probe_all().await;
                to_json(&results)
            }

            IpcCommand::HostExec {
                host_id,
                command,
                cwd,
                timeout_ms,
            } => {
                let resolved = self.resolve_host_id_or_alias(&host_id)?;
                let result = self
                    .remote
                    .exec(&resolved.id, &command, cwd.as_deref(), timeout_ms)
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&result)
            }

            // =================================================================
            // 5. TERMINAL
            // =================================================================
            IpcCommand::TerminalList => {
                let list = self.terminals.read().unwrap().list();
                to_json(&list)
            }

            IpcCommand::TerminalSpawn {
                host,
                cwd,
                title,
                cols,
                rows,
                cell_index,
            } => {
                let cols = cols.unwrap_or(80);
                let rows = rows.unwrap_or(24);
                let summary = if let Some(explicit_host) = host {
                    let resolved_host = if explicit_host.is_local() {
                        explicit_host
                    } else {
                        self.remote
                            .get_host(&explicit_host)
                            .or_else(|| self.remote.resolve_host(explicit_host.as_str()))
                            .map(|h| h.id)
                            .unwrap_or(explicit_host)
                    };
                    self.terminals
                        .write()
                        .unwrap()
                        .spawn(SpawnTerminalRequest {
                            host: resolved_host,
                            cwd,
                            title,
                            cols,
                            rows,
                            cell_index,
                            ..Default::default()
                        })
                        .map_err(|e| e.to_string())?
                } else {
                    // Structural Fix #4: 5-level smart terminal routing when host is omitted.
                    let route_ctx = self.build_terminal_route_context(cwd).await;
                    let (summary, _level) = self
                        .terminals
                        .write()
                        .unwrap()
                        .spawn_from_route(&route_ctx, title, cols, rows, cell_index)
                        .map_err(|e| e.to_string())?;
                    summary
                };
                self.emit(RuntimeUiEvent::TerminalChanged);
                to_json(&summary)
            }

            IpcCommand::TerminalWrite { terminal_id, data } => {
                let grid_broadcast = self.terminals.read().unwrap().grid().broadcast_input;
                if grid_broadcast {
                    let delivered = self
                        .terminals
                        .read()
                        .unwrap()
                        .broadcast(data.as_bytes())
                        .map_err(|e| e.to_string())?;
                    Ok(json!({
                        "broadcast": true,
                        "delivered": delivered,
                    }))
                } else {
                    self.terminals
                        .read()
                        .unwrap()
                        .write(&terminal_id, data.as_bytes())
                        .map_err(|e| e.to_string())?;
                    Ok(json!({
                        "broadcast": false,
                        "terminal_id": terminal_id,
                        "bytes_written": data.len(),
                    }))
                }
            }

            IpcCommand::TerminalResize {
                terminal_id,
                cols,
                rows,
            } => {
                self.terminals
                    .write()
                    .unwrap()
                    .resize(&terminal_id, cols, rows)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                Ok(json!({
                    "terminal_id": terminal_id,
                    "cols": cols,
                    "rows": rows,
                }))
            }

            IpcCommand::TerminalReadBuffer {
                terminal_id,
                max_lines,
            } => {
                let lines = self
                    .terminals
                    .read()
                    .unwrap()
                    .read_recent_lines(&terminal_id, max_lines.unwrap_or(50))
                    .map_err(|e| e.to_string())?;
                Ok(json!({
                    "terminal_id": terminal_id,
                    "lines": lines,
                }))
            }

            IpcCommand::TerminalKill { terminal_id } => {
                self.terminals
                    .write()
                    .unwrap()
                    .kill(&terminal_id)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                Ok(json!({
                    "killed": true,
                    "terminal_id": terminal_id,
                }))
            }

            IpcCommand::TerminalGetGrid => {
                let grid = self.terminals.read().unwrap().grid().clone();
                to_json(&grid)
            }

            IpcCommand::TerminalSetGrid { spec } => {
                // Structural Fix #4: changing grid layout NEVER kills detached PTYs.
                let updated = self
                    .terminals
                    .write()
                    .unwrap()
                    .apply_grid_spec(spec)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                to_json(&updated)
            }

            IpcCommand::TerminalAssignCell {
                cell_index,
                terminal_id,
            } => {
                self.terminals
                    .write()
                    .unwrap()
                    .assign_cell(cell_index, &terminal_id)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                let grid = self.terminals.read().unwrap().grid().clone();
                to_json(&grid)
            }

            IpcCommand::TerminalSetBroadcast { enabled } => {
                self.terminals.write().unwrap().set_broadcast(enabled);
                self.emit(RuntimeUiEvent::TerminalChanged);
                let grid = self.terminals.read().unwrap().grid().clone();
                to_json(&grid)
            }

            IpcCommand::TerminalOpenAllCloudHosts => {
                let hosts = self.remote.list_hosts();
                let count = hosts.len().min(aexus_contract::TERMINAL_GRID_MAX_CELLS);
                if count == 0 {
                    let grid = self.terminals.read().unwrap().grid().clone();
                    return Ok(json!({
                        "grid": grid,
                        "spawned": [],
                    }));
                }

                let (rows, cols) = compute_grid_dims(count);
                let mut reg = self.terminals.write().unwrap();
                for h in &hosts {
                    reg.register_host_spec(h.clone());
                }
                reg.set_grid(rows, cols).map_err(|e| e.to_string())?;

                let mut spawned = Vec::with_capacity(count);
                let mut errors = Vec::new();
                for (idx, host) in hosts.into_iter().take(count).enumerate() {
                    let title = if host.name.is_empty() {
                        host.alias.clone()
                    } else {
                        host.name.clone()
                    };
                    match reg.spawn(SpawnTerminalRequest {
                        host: host.id.clone(),
                        cwd: host.default_dir.clone(),
                        title: Some(title),
                        cell_index: Some(idx),
                        ..Default::default()
                    }) {
                        Ok(summary) => spawned.push(summary),
                        Err(err) => errors.push(json!({
                            "host_id": host.id,
                            "error": err.to_string(),
                        })),
                    }
                }
                let grid = reg.grid().clone();
                drop(reg);

                self.emit(RuntimeUiEvent::TerminalChanged);
                Ok(json!({
                    "grid": grid,
                    "spawned": spawned,
                    "errors": errors,
                }))
            }

            // =================================================================
            // 6. ENGINE
            // =================================================================
            IpcCommand::EngineList => {
                let engines: Vec<Value> = EngineKind::ALL
                    .iter()
                    .map(|e| {
                        json!({
                            "engine": e,
                            "id": e.as_str(),
                            "display_name": e.display_name(),
                            "binary_name": e.binary_name(),
                        })
                    })
                    .collect();
                Ok(Value::Array(engines))
            }

            IpcCommand::EngineProbe { engine } => {
                let results = self.sessions.probe_cache().probe(engine, true).await;
                to_json(&results)
            }

            IpcCommand::EngineListModels { engine } => {
                let models = self.sessions.probe_cache().list_models(engine).await;
                to_json(&models)
            }

            // =================================================================
            // 7. SESSION
            // =================================================================
            IpcCommand::SessionList { engine, cwd } => {
                if !*self.discovery_done_rx.borrow() {
                    let mut rx = self.discovery_done_rx.clone();
                    let _ = tokio::time::timeout(
                        Duration::from_secs(2),
                        rx.wait_for(|done| *done),
                    )
                    .await;
                }
                let list = self.sessions.list(engine, cwd.as_deref()).await;
                to_json(&list)
            }

            IpcCommand::SessionGet { session_id } => {
                let summary = self
                    .sessions
                    .get(&session_id)
                    .await
                    .ok_or_else(|| format!("session not found: {session_id}"))?;
                to_json(&summary)
            }

            IpcCommand::SessionCreate {
                engine,
                model,
                effort,
                host,
                cwd,
                title,
            } => {
                let host = host.unwrap_or_else(|| self.active_host.read().unwrap().clone());
                let summary = self
                    .sessions
                    .create(CreateSessionParams {
                        engine,
                        model,
                        effort,
                        host,
                        cwd,
                        title,
                    })
                    .await;
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionSend {
                session_id,
                text,
                chips,
            } => {
                let summary = self
                    .sessions
                    .send(&session_id, text, chips)
                    .await
                    .map_err(|e| e.to_string())?;
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionSteer { session_id, text } => {
                let summary = self
                    .sessions
                    .steer(&session_id, text)
                    .await
                    .map_err(|e| e.to_string())?;
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionInterrupt { session_id } => {
                let summary = self
                    .sessions
                    .interrupt(&session_id)
                    .await
                    .map_err(|e| e.to_string())?;
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionSetModel {
                session_id,
                model,
                effort,
            } => {
                let summary = self
                    .sessions
                    .set_model(&session_id, model, effort)
                    .await
                    .map_err(|e| e.to_string())?;
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionAttachChip { session_id, chip } => {
                // Structural Fix #5: attaching a context chip NEVER auto-sends!
                let summary = self
                    .sessions
                    .attach_context_chip(&session_id, chip)
                    .await
                    .map_err(|e| e.to_string())?;
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionRemoveChip {
                session_id,
                chip_id,
            } => {
                let summary = self
                    .sessions
                    .remove_context_chip(&session_id, &chip_id)
                    .await
                    .map_err(|e| e.to_string())?;
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionRename { session_id, title } => {
                let summary = self
                    .sessions
                    .rename(&session_id, title)
                    .await
                    .map_err(|e| e.to_string())?;
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionPin { session_id, pinned } => {
                let summary = self
                    .sessions
                    .pin(&session_id, pinned)
                    .await
                    .map_err(|e| e.to_string())?;
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionEvents {
                session_id,
                since_seq,
                limit,
            } => {
                let events = self
                    .sessions
                    .history(&session_id, since_seq, limit)
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&events)
            }

            IpcCommand::SessionDelete { session_id } => {
                self.sessions
                    .delete(&session_id)
                    .await
                    .map_err(|e| e.to_string())?;
                let _ = self.store.delete_session(&session_id);
                let _ = self.store.delete_session_events(&session_id);
                self.emit(RuntimeUiEvent::SessionChanged);
                Ok(json!({
                    "deleted": true,
                    "session_id": session_id,
                }))
            }

            // =================================================================
            // 8. SURFACE
            // =================================================================
            IpcCommand::SurfaceList => {
                let list = self.surfaces.lock().unwrap().list();
                to_json(&list)
            }

            IpcCommand::SurfaceMount { surface_id } => {
                let snapshot = self
                    .surfaces
                    .lock()
                    .unwrap()
                    .mount(&surface_id)
                    .map_err(|e| e.to_string())?;
                {
                    let mut layout = self.layout.write().unwrap();
                    layout.active_memory_mut().active_center_view = CenterViewKind::Surface {
                        surface_id: surface_id.clone(),
                    };
                    layout.bump_epoch();
                    self.persist_layout(&layout);
                }
                self.emit(RuntimeUiEvent::SurfaceChanged);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::SurfaceUnmount { surface_id } => {
                self.surfaces
                    .lock()
                    .unwrap()
                    .unmount(&surface_id)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::SurfaceChanged);
                Ok(json!({
                    "unmounted": true,
                    "surface_id": surface_id,
                }))
            }

            IpcCommand::SurfaceDispatchAction {
                surface_id,
                action_id,
                payload,
            } => {
                let result = self
                    .surfaces
                    .lock()
                    .unwrap()
                    .dispatch_action(&surface_id, &action_id, payload)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::SurfaceChanged);
                Ok(result)
            }

            IpcCommand::SurfaceSnapshot { surface_id } => {
                let snapshot = self
                    .surfaces
                    .lock()
                    .unwrap()
                    .snapshot(&surface_id)
                    .ok_or_else(|| format!("surface not found: {surface_id}"))?;
                to_json(&snapshot)
            }
        }
    }

    /// Resolves an open document symmetrically from either a `DocumentId`, a `file://` /
    /// `aexus-ssh://` URI, or a local file path.
    fn resolve_open_document(&self, target: &str) -> Option<DocumentId> {
        let trimmed = target.trim();
        if trimmed.is_empty() {
            return None;
        }
        let candidate_id = DocumentId::new(trimmed);
        if self.docs.get(&candidate_id).is_some() {
            return Some(candidate_id);
        }
        let resource = if trimmed.starts_with("file://") || trimmed.starts_with("aexus-ssh://") {
            ResourceId::from_uri(trimmed).ok()?
        } else {
            ResourceId::local(trimmed)
        };
        if let Some(doc_id) = self.docs.find_by_resource(&resource) {
            return Some(doc_id);
        }
        if resource.is_local()
            && let Ok(canon) = std::fs::canonicalize(&resource.path)
        {
            let canon_res = ResourceId::local(canon.to_string_lossy().into_owned());
            if let Some(doc_id) = self.docs.find_by_resource(&canon_res) {
                return Some(doc_id);
            }
        }
        None
    }

    async fn save_document_by_id(&self, doc_id: &DocumentId, force: bool) -> SaveFileOutcome {
        let Some(lock) = self.docs.get(doc_id) else {
            return SaveFileOutcome {
                resource: ResourceId::local(""),
                ok: false,
                error: Some(format!("document not found: {doc_id}")),
                new_revision: None,
            };
        };

        let (resource, text) = {
            let buf = lock.read().unwrap();
            (buf.resource().clone(), buf.text())
        };

        if resource.is_local() {
            return self.docs.save_local(doc_id, force);
        }

        match self.remote.write_text(&resource, &text).await {
            Ok(()) => {
                let rev = {
                    let mut buf = lock.write().unwrap();
                    let hash = aexus_doc::content_hash_64(text.as_bytes());
                    buf.mark_saved(None, hash);
                    buf.revision()
                };
                SaveFileOutcome {
                    resource,
                    ok: true,
                    error: None,
                    new_revision: Some(rev),
                }
            }
            Err(err) => SaveFileOutcome {
                resource,
                ok: false,
                error: Some(err.to_string()),
                new_revision: None,
            },
        }
    }

    async fn build_terminal_route_context(&self, explicit_cwd: Option<String>) -> TerminalRouteContext {
        let active_host = self.active_host.read().unwrap().clone();
        let active_cloud_host = if active_host.is_local() {
            None
        } else {
            Some(active_host)
        };

        let active_session_cwd = self.sessions.list(None, None).await.into_iter().next().map(|s| {
            ResourceId::new(s.host, s.cwd)
        });

        let active_file_workspace = self
            .workspaces
            .read()
            .unwrap()
            .iter()
            .find(|w| w.active)
            .map(|w| w.root.clone());

        let fallback_cwd = explicit_cwd.unwrap_or_else(|| {
            std::env::current_dir()
                .ok()
                .or_else(dirs::home_dir)
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| ".".to_owned())
        });

        TerminalRouteContext {
            sidebar_selected_host: None,
            active_cloud_host,
            active_session_cwd,
            active_file_workspace,
            fallback_cwd,
        }
    }
}

fn looks_like_open_on_demand_path(resource: &ResourceId) -> bool {
    if !resource.is_local() {
        return !resource.path.trim().is_empty();
    }
    let trimmed = resource.path.trim();
    if trimmed.is_empty() {
        return false;
    }
    if Uuid::parse_str(trimmed).is_ok() && !Path::new(trimmed).exists() {
        return false;
    }
    Path::new(trimmed).exists()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('.')
}

fn to_json<T: serde::Serialize>(value: &T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| format!("serialization error: {e}"))
}

fn derive_workspace_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.to_owned())
}

fn compute_grid_dims(count: usize) -> (u8, u8) {
    let cols = (count as f64).sqrt().ceil() as usize;
    let cols = cols.clamp(1, aexus_contract::TERMINAL_GRID_MAX_DIM as usize);
    let rows = count.div_ceil(cols).clamp(1, aexus_contract::TERMINAL_GRID_MAX_DIM as usize);
    (rows as u8, cols as u8)
}

fn current_rss_bytes() -> u64 {
    0
}

#[allow(dead_code)]
fn _assert_surface_id(_: SurfaceId, _: WorkbenchMode, _: TerminalGridSpec, _: HostSpec) {}
