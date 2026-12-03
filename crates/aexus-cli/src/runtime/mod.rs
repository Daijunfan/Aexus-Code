mod app_ops;
mod boot;
mod diag_ops;
mod editor_ops;
mod host_ops;
mod session_lifecycle;
mod session_ops;
mod session_pty;
mod surface_ops;
mod terminal_ops;
mod workspace_ops;

use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use aexus_contract::{
    AppLayoutState, DocumentId, HostId, HostSpec, IpcCommand, PanelId, ResourceId, SessionEvent,
    SessionId, UiInspectSnapshot, UiKeyInput, UiMouseInput, WorkspaceFolder, WorkspaceId,
    default_ipc_socket_path,
};
use aexus_doc::DocumentStore;
use aexus_remote::RemoteService;
use aexus_review::{MultibufferSession, ReviewBasket};
use aexus_session::SessionManager;
use aexus_store::AexusStore;
use aexus_surface::SurfaceHost;
use aexus_terminal::TerminalRegistry;
use serde_json::Value;
use tokio::sync::{broadcast, watch};

pub(crate) const UI_EVENTS_BROADCAST_CAPACITY: usize = 256;
pub(crate) const DEFAULT_WINDOW_WIDTH_PX: f32 = 1440.0;
pub(crate) const DEFAULT_WINDOW_HEIGHT_PX: f32 = 900.0;

/// Live GUI visual-harness bridge registered by `aexus-app` so `app inspect` and `ui.*` IPC
/// commands can inspect real GPUI layout bounds and drive real mouse/keyboard/resize/screenshot ops.
pub trait UiHarnessBridge: Send + Sync {
    fn inspect(
        &self,
        include_bounds: bool,
    ) -> Pin<Box<dyn Future<Output = Result<UiInspectSnapshot, String>> + Send + '_>>;

    fn mouse(
        &self,
        input: UiMouseInput,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>>;

    fn key(
        &self,
        input: UiKeyInput,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>>;

    fn resize(
        &self,
        width: u32,
        height: u32,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>>;

    fn screenshot(
        &self,
        path: String,
        settle_ms: u64,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>>;
}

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
    OpenCenterSession(SessionId),
    DetachCenterSession(SessionId),
    ZoomChanged(u16),
    FocusChanged(Option<PanelId>),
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
    pub jump_to_line_request: Arc<RwLock<Option<(DocumentId, usize)>>>,
    pub jump_to_col_request: Arc<RwLock<Option<usize>>>,
    pub focus_editor_seq: Arc<std::sync::atomic::AtomicU64>,
    pub ui_events_tx: broadcast::Sender<RuntimeUiEvent>,
    pub started_at: Instant,

    pub(crate) focused_workspace: RwLock<Option<WorkspaceId>>,
    pub(crate) closed_doc_stack: RwLock<Vec<ResourceId>>,
    pub(crate) open_center_sessions: RwLock<Vec<SessionId>>,
    pub(crate) ui_harness_bridge: RwLock<Option<Arc<dyn UiHarnessBridge>>>,
    pub(crate) discover_on_workspace_open: bool,
    pub(crate) load_ssh_config_enabled: bool,
    pub(crate) last_remote_live_poll_ms: Arc<std::sync::atomic::AtomicI64>,
    pub(crate) runtime_handle: tokio::runtime::Handle,
    pub(crate) socket_path: RwLock<String>,
    pub(crate) window_width: RwLock<f32>,
    pub(crate) window_height: RwLock<f32>,
    pub(crate) discovery_done_rx: watch::Receiver<bool>,
}

impl AexusRuntime {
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

    /// Attaches a live GUI [`UiHarnessBridge`] so `AppInspect` and `Ui*` commands operate
    /// directly on the running GPUI window.
    pub fn set_ui_harness_bridge(&self, bridge: Arc<dyn UiHarnessBridge>) {
        if let Ok(mut guard) = self.ui_harness_bridge.write() {
            *guard = Some(bridge);
        }
    }

    pub fn ui_harness_bridge(&self) -> Option<Arc<dyn UiHarnessBridge>> {
        self.ui_harness_bridge
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(Arc::clone))
    }

    pub fn focused_workspace(&self) -> Option<WorkspaceId> {
        self.focused_workspace.read().ok().and_then(|g| g.clone())
    }

    pub fn open_center_sessions(&self) -> Vec<SessionId> {
        self.open_center_sessions
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn subscribe_ui_events(&self) -> broadcast::Receiver<RuntimeUiEvent> {
        self.ui_events_tx.subscribe()
    }

    /// Subscribes to push-streamed events for `session_id` (used by `IpcServer` for `SessionSubscribe`).
    ///
    /// Subscribes the broadcast receiver via `sessions.stream` BEFORE sampling `initially_running`
    /// so no turn completion between `get` and `stream` can be missed.
    pub async fn subscribe_session_stream(
        &self,
        session_id: &SessionId,
        since_seq: u64,
    ) -> Result<(Vec<SessionEvent>, broadcast::Receiver<SessionEvent>, bool), String> {
        self.ensure_session_known(session_id).await;
        let since = if since_seq > 0 { Some(since_seq) } else { None };
        let (backlog, rx) = self
            .sessions
            .stream(session_id, since)
            .await
            .map_err(|e| e.to_string())?;
        let initially_running = self
            .sessions
            .get(session_id)
            .await
            .is_some_and(|s| s.state == aexus_contract::SessionState::Running);
        Ok((backlog, rx, initially_running))
    }

    /// Executes any `IpcCommand` across all workbench domains.
    pub async fn execute(&self, cmd: IpcCommand) -> Result<Value, String> {
        match cmd {
            // 1. APP & VISUAL HARNESS
            IpcCommand::AppPing
            | IpcCommand::AppStatus
            | IpcCommand::AppSetMode { .. }
            | IpcCommand::AppToggleMode
            | IpcCommand::AppSetTheme { .. }
            | IpcCommand::AppToggleTheme
            | IpcCommand::AppSetZoom { .. }
            | IpcCommand::AppFocus { .. }
            | IpcCommand::AppInspect { .. }
            | IpcCommand::AppTogglePanel { .. }
            | IpcCommand::AppSetPanelVisibility { .. }
            | IpcCommand::AppResizePanel { .. }
            | IpcCommand::AppApplyPreset { .. }
            | IpcCommand::AppSetCenterView { .. }
            | IpcCommand::AppQuit
            | IpcCommand::UiMouse(_)
            | IpcCommand::UiKey(_)
            | IpcCommand::UiResize { .. }
            | IpcCommand::UiScreenshot { .. }
            | IpcCommand::UiPtyRead { .. } => Box::pin(self.exec_app(cmd)).await,

            // 2. WORKSPACE / PROJECT
            IpcCommand::WorkspaceList
            | IpcCommand::WorkspaceOpen { .. }
            | IpcCommand::WorkspaceClose { .. }
            | IpcCommand::WorkspaceSelect { .. }
            | IpcCommand::WorkspaceRename { .. }
            | IpcCommand::WorkspaceReorder { .. }
            | IpcCommand::WorkspaceSetCollapsed { .. }
            | IpcCommand::WorkspaceFocus { .. }
            | IpcCommand::WorkspaceGitStatus { .. }
            | IpcCommand::WorkspaceFsMutate { .. }
            | IpcCommand::WorkspaceListFiles { .. }
            | IpcCommand::WorkspaceSearch { .. }
            | IpcCommand::WorkspaceListWorktrees { .. }
            | IpcCommand::WorkspaceOmniJump { .. } => Box::pin(self.exec_workspace(cmd)).await,

            // 3. EDITOR & REVIEW
            IpcCommand::EditorListTabs
            | IpcCommand::EditorOpen { .. }
            | IpcCommand::EditorClose { .. }
            | IpcCommand::EditorCloseAll
            | IpcCommand::EditorReopenClosed
            | IpcCommand::EditorNewUntitled { .. }
            | IpcCommand::EditorRead { .. }
            | IpcCommand::EditorWrite { .. }
            | IpcCommand::EditorSave { .. }
            | IpcCommand::EditorSaveAll
            | IpcCommand::EditorOpenMultibuffer { .. }
            | IpcCommand::EditorSaveMultibuffer
            | IpcCommand::EditorDiff { .. }
            | IpcCommand::EditorMarkHunkReviewed { .. }
            | IpcCommand::EditorAddReviewNote { .. }
            | IpcCommand::EditorListReviewNotes
            | IpcCommand::EditorRemoveReviewNote { .. }
            | IpcCommand::EditorSendReviewBasket { .. } => Box::pin(self.exec_editor(cmd)).await,

            // 4. HOST
            IpcCommand::HostList
            | IpcCommand::HostGet { .. }
            | IpcCommand::HostAdd { .. }
            | IpcCommand::HostUpdate { .. }
            | IpcCommand::HostRemove { .. }
            | IpcCommand::HostImportSshConfig { .. }
            | IpcCommand::HostProbe { .. }
            | IpcCommand::HostProbeAll
            | IpcCommand::HostExec { .. }
            | IpcCommand::HostListFiles { .. }
            | IpcCommand::HostReadFile { .. }
            | IpcCommand::HostWriteFile { .. }
            | IpcCommand::HostCopy { .. }
            | IpcCommand::HostSetKeyPolicy { .. } => Box::pin(self.exec_host(cmd)).await,

            // 5. TERMINAL
            IpcCommand::TerminalList { .. }
            | IpcCommand::TerminalSpawn { .. }
            | IpcCommand::TerminalWrite { .. }
            | IpcCommand::TerminalResize { .. }
            | IpcCommand::TerminalReadBuffer { .. }
            | IpcCommand::TerminalClear { .. }
            | IpcCommand::TerminalScroll { .. }
            | IpcCommand::TerminalSwitchHost { .. }
            | IpcCommand::TerminalKill { .. }
            | IpcCommand::TerminalGetGrid
            | IpcCommand::TerminalSetGrid { .. }
            | IpcCommand::TerminalAssignCell { .. }
            | IpcCommand::TerminalSwapCells { .. }
            | IpcCommand::TerminalDetachCell { .. }
            | IpcCommand::TerminalSetBroadcast { .. }
            | IpcCommand::TerminalOpenAllCloudHosts => Box::pin(self.exec_terminal(cmd)).await,

            // 6. ENGINE & 7. SESSION
            IpcCommand::EngineList
            | IpcCommand::EngineProbe { .. }
            | IpcCommand::EngineListModels { .. }
            | IpcCommand::EngineDoctor { .. }
            | IpcCommand::SessionDiscover { .. }
            | IpcCommand::SessionList { .. }
            | IpcCommand::SessionListActive { .. }
            | IpcCommand::SessionGet { .. }
            | IpcCommand::SessionCreate { .. }
            | IpcCommand::SessionOpenNative { .. }
            | IpcCommand::SessionPtyWrite { .. }
            | IpcCommand::SessionPtyRead { .. }
            | IpcCommand::SessionPtyResize { .. }
            | IpcCommand::SessionDetachUi { .. }
            | IpcCommand::SessionKill { .. }
            | IpcCommand::SessionRestartNative { .. }
            | IpcCommand::SessionHide { .. }
            | IpcCommand::SessionRestore { .. }
            | IpcCommand::SessionAssignWorkspace { .. }
            | IpcCommand::SessionSend { .. }
            | IpcCommand::SessionSteer { .. }
            | IpcCommand::SessionInterrupt { .. }
            | IpcCommand::SessionSetModel { .. }
            | IpcCommand::SessionSetMode { .. }
            | IpcCommand::SessionClearHistory { .. }
            | IpcCommand::SessionSubscribe { .. }
            | IpcCommand::SessionAttachChip { .. }
            | IpcCommand::SessionRemoveChip { .. }
            | IpcCommand::SessionRename { .. }
            | IpcCommand::SessionPin { .. }
            | IpcCommand::SessionEvents { .. }
            | IpcCommand::SessionDelete { .. } => Box::pin(self.exec_session_or_engine(cmd)).await,

            // 8. SURFACE
            IpcCommand::SurfaceList
            | IpcCommand::SurfaceMount { .. }
            | IpcCommand::SurfaceUnmount { .. }
            | IpcCommand::SurfaceDispatchAction { .. }
            | IpcCommand::SurfaceSnapshot { .. } => Box::pin(self.exec_surface(cmd)).await,

            // 9. DIAGNOSTICS
            IpcCommand::DiagMetrics | IpcCommand::DiagDoctor => Box::pin(self.exec_diag(cmd)).await,
        }
    }

    pub(crate) async fn wait_for_initial_discovery(&self) {
        if !*self.discovery_done_rx.borrow() {
            let mut rx = self.discovery_done_rx.clone();
            let _ = tokio::time::timeout(Duration::from_secs(2), rx.wait_for(|done| *done)).await;
        }
    }

    pub(crate) async fn ensure_session_known(&self, session_id: &SessionId) {
        if self.sessions.get(session_id).await.is_none() {
            self.wait_for_initial_discovery().await;
            if self.discover_on_workspace_open && self.sessions.get(session_id).await.is_none() {
                let _ = self.sessions.discover_local_sessions_cached(None, false).await;
                if self.sessions.get(session_id).await.is_none() {
                    let _ = self.sessions.refresh_running_external_sessions().await;
                }
            }
        }
    }

    /// Synchronizes `SurfaceHost`'s active `workspace_root` and `active_host` whenever the
    /// active workspace or host mutates, preserving IPC socket path and custom metadata.
    pub(crate) fn sync_surface_context(&self) {
        let active_ws_id = self
            .active_workspace
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let ws_root = {
            let list = self.workspaces.read().unwrap_or_else(|e| e.into_inner());
            active_ws_id
                .as_ref()
                .and_then(|wid| list.iter().find(|w| &w.id == wid))
                .or_else(|| list.first())
                .map(|w| w.root.path.clone())
        };
        let active_host = self
            .active_host
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let mut surfaces = self.surfaces.lock().unwrap_or_else(|e| e.into_inner());
        let mut ctx = surfaces.context().clone();
        if ctx.workspace_root != ws_root || ctx.active_host != active_host {
            ctx.workspace_root = ws_root;
            ctx.active_host = active_host;
            surfaces.set_context(ctx);
        }
    }

    /// Refreshes local (all 8 engines) and candidate remote SSH live session activity on demand
    /// for CLI/IPC active session queries so one-shot `--standalone` and daemon calls never lag.
    pub(crate) async fn refresh_live_sessions_on_demand(&self, host_hint: Option<&HostId>) {
        self.wait_for_initial_discovery().await;
        if !self.discover_on_workspace_open {
            return;
        }
        let mut any_changed = self.sessions.refresh_running_external_sessions().await;

        if let Some(explicit_host) = host_hint
            && !explicit_host.is_local()
        {
            if let Ok(spec) = self.resolve_host_id_or_alias(explicit_host) {
                self.sessions.register_host_spec(spec.clone());
                match tokio::time::timeout(
                    Duration::from_millis(3_500),
                    aexus_session::discover_remote_live_sessions(&spec),
                )
                .await
                {
                    Ok(Ok(live)) => {
                        any_changed |= self
                            .sessions
                            .update_remote_live_activity(&spec.id, live)
                            .await;
                    }
                    Ok(Err(_)) => {
                        any_changed |= self.sessions.clear_remote_external_activity(&spec.id);
                    }
                    Err(_) => {}
                }
            }
        } else if host_hint.is_none() {
            let now_ms = chrono::Utc::now().timestamp_millis();
            let last_ms = self
                .last_remote_live_poll_ms
                .load(std::sync::atomic::Ordering::Relaxed);
            if now_ms >= last_ms.saturating_add(2_500) {
                let remote_specs = boot::collect_monitored_remote_hosts(
                    &self.store,
                    &self.remote,
                    &self.workspaces,
                    &self.terminals,
                    self.load_ssh_config_enabled,
                );
                if !remote_specs.is_empty() {
                    self.last_remote_live_poll_ms
                        .store(now_ms, std::sync::atomic::Ordering::Relaxed);
                    let mut join_set = tokio::task::JoinSet::new();
                    for spec in remote_specs.into_iter().take(4) {
                        self.sessions.register_host_spec(spec.clone());
                        join_set.spawn(async move {
                            let res = tokio::time::timeout(
                                Duration::from_millis(3_000),
                                aexus_session::discover_remote_live_sessions(&spec),
                            )
                            .await;
                            (spec.id, res)
                        });
                    }
                    let mut any_remote_ok = false;
                    while let Some(Ok((hid, outcome))) = join_set.join_next().await {
                        match outcome {
                            Ok(Ok(live)) => {
                                any_remote_ok = true;
                                any_changed |= self
                                    .sessions
                                    .update_remote_live_activity(&hid, live)
                                    .await;
                            }
                            Ok(Err(_)) => {
                                any_changed |= self.sessions.clear_remote_external_activity(&hid);
                            }
                            Err(_) => {}
                        }
                    }
                    let finish_ms = chrono::Utc::now().timestamp_millis();
                    let next_gate_ms = if any_remote_ok {
                        finish_ms
                    } else {
                        finish_ms.saturating_add(8_000)
                    };
                    self.last_remote_live_poll_ms
                        .store(next_gate_ms, std::sync::atomic::Ordering::Relaxed);
                }
            }
        }

        if any_changed {
            self.emit(RuntimeUiEvent::SessionChanged);
        }
    }

    pub(crate) fn emit(&self, event: RuntimeUiEvent) {
        let _ = self.ui_events_tx.send(event);
    }

    pub(crate) fn persist_layout(&self, layout: &AppLayoutState) {
        if let Err(err) = self.store.save_layout_state(layout) {
            tracing::warn!("failed to persist layout state: {err}");
        }
    }

    pub(crate) fn window_dims(&self) -> (f32, f32) {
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

    pub(crate) fn resolve_host_id_or_alias(&self, host_id: &HostId) -> Result<HostSpec, String> {
        self.remote
            .get_host(host_id)
            .or_else(|| self.remote.resolve_host(host_id.as_str()))
            .ok_or_else(|| format!("host not found: {}", host_id.as_str()))
    }

    /// Checks whether two HostIds refer to the same target host, matching exact IDs,
    /// case-insensitive aliases (e.g. ubuntu-target1 vs UUID in cloud_hosts), or canonical HostSpec.id.
    pub(crate) fn hosts_equivalent(&self, a: &HostId, b: &HostId) -> bool {
        if a == b || a.as_str().eq_ignore_ascii_case(b.as_str()) {
            return true;
        }
        if a.is_local() || b.is_local() {
            return a.is_local() && b.is_local();
        }
        let spec_a = self
            .remote
            .get_host(a)
            .or_else(|| self.remote.resolve_host(a.as_str()));
        let spec_b = self
            .remote
            .get_host(b)
            .or_else(|| self.remote.resolve_host(b.as_str()));
        if let (Some(sa), Some(sb)) = (&spec_a, &spec_b)
            && sa.id == sb.id
        {
            return true;
        }
        if let Some(sa) = &spec_a
            && (sa.id.as_str().eq_ignore_ascii_case(b.as_str())
                || sa.alias.eq_ignore_ascii_case(b.as_str()))
        {
            return true;
        }
        if let Some(sb) = &spec_b
            && (sb.id.as_str().eq_ignore_ascii_case(a.as_str())
                || sb.alias.eq_ignore_ascii_case(a.as_str()))
        {
            return true;
        }
        false
    }

    pub(crate) fn session_matches_ws(
        &self,
        session_ws_id: Option<&WorkspaceId>,
        session_host: &HostId,
        session_cwd: &str,
        ws: &WorkspaceFolder,
    ) -> bool {
        if let Some(explicit) = session_ws_id {
            return explicit == &ws.id;
        }
        if !self.hosts_equivalent(session_host, &ws.root.host) {
            return false;
        }
        session_matches_workspace(None, &ws.root.host, session_cwd, ws)
    }

    /// Resolves a workspace by exact `WorkspaceId`, case-insensitive `name`, exact path/URI,
    /// or canonicalized local path.
    pub(crate) fn resolve_workspace_selector(&self, selector: &str) -> Option<WorkspaceFolder> {
        let needle = selector.trim();
        if needle.is_empty() {
            return None;
        }
        let canon_needle = std::fs::canonicalize(needle)
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
        let norm_needle = normalize_path_cmp(needle);
        let norm_canon = canon_needle.as_deref().map(normalize_path_cmp);

        let list = self.workspaces.read().ok()?;
        list.iter()
            .find(|w| w.id.as_str() == needle)
            .or_else(|| list.iter().find(|w| w.name.eq_ignore_ascii_case(needle)))
            .or_else(|| {
                list.iter().find(|w| {
                    w.root.to_uri() == needle
                        || normalize_path_cmp(&w.root.path) == norm_needle
                        || norm_canon
                            .as_deref()
                            .is_some_and(|nc| normalize_path_cmp(&w.root.path) == nc)
                })
            })
            .cloned()
    }
}

pub(crate) fn to_json<T: serde::Serialize>(value: &T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| format!("serialization error: {e}"))
}

pub(crate) fn normalize_path_cmp(raw: &str) -> String {
    let s = raw.trim().replace('\\', "/");
    let trimmed = s.trim_end_matches('/');
    if trimmed.is_empty() && s.starts_with('/') {
        "/".to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn path_matches_prefix(cwd: &str, ws_path: &str) -> bool {
    if cwd.is_empty() || ws_path.is_empty() {
        return false;
    }
    if cwd == ws_path {
        return true;
    }
    if ws_path == "/" {
        return cwd.starts_with('/');
    }
    cwd.strip_prefix(ws_path)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// Checks whether a session `(host, cwd)` matches workspace `ws` by explicit `workspace_id`,
/// exact `(host, path)`, or subdirectory prefix (resolving local symlinks such as macOS `/var` -> `/private/var`).
pub(crate) fn session_matches_workspace(
    session_ws_id: Option<&WorkspaceId>,
    session_host: &HostId,
    session_cwd: &str,
    ws: &WorkspaceFolder,
) -> bool {
    if let Some(explicit) = session_ws_id {
        return explicit == &ws.id;
    }
    if session_host != &ws.root.host {
        return false;
    }
    let s_cwd = normalize_path_cmp(session_cwd);
    let ws_path = normalize_path_cmp(&ws.root.path);
    if path_matches_prefix(&s_cwd, &ws_path) {
        return true;
    }
    if session_host.is_local() {
        let canon_cwd = std::fs::canonicalize(session_cwd)
            .ok()
            .map(|p| normalize_path_cmp(&p.to_string_lossy()))
            .unwrap_or(s_cwd);
        let canon_ws = std::fs::canonicalize(&ws.root.path)
            .ok()
            .map(|p| normalize_path_cmp(&p.to_string_lossy()))
            .unwrap_or(ws_path);
        return path_matches_prefix(&canon_cwd, &canon_ws);
    }
    false
}

pub(crate) fn derive_workspace_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.to_owned())
}

pub(crate) fn current_rss_bytes() -> u64 {
    #[cfg(target_os = "macos")]
    {
        #[repr(C)]
        #[derive(Default)]
        #[allow(dead_code)]
        struct ProcTaskInfo {
            pti_virtual_size: u64,
            pti_resident_size: u64,
            pti_total_user: u64,
            pti_total_system: u64,
            pti_threads_user: u64,
            pti_threads_system: u64,
            pti_policy: i32,
            pti_faults: i32,
            pti_pageins: i32,
            pti_cow_faults: i32,
            pti_messages_sent: i32,
            pti_messages_received: i32,
            pti_syscalls_mach: i32,
            pti_syscalls_unix: i32,
            pti_csw: i32,
            pti_threadnum: i32,
            pti_numrunning: i32,
            pti_priority: i32,
        }

        const PROC_PIDTASKINFO: i32 = 4;
        unsafe extern "C" {
            fn proc_pidinfo(
                pid: i32,
                flavor: i32,
                arg: u64,
                buffer: *mut std::ffi::c_void,
                buffersize: i32,
            ) -> i32;
        }

        let mut info = ProcTaskInfo::default();
        let expected_size = std::mem::size_of::<ProcTaskInfo>() as i32;
        // SAFETY: `proc_pidinfo` is part of macOS `libSystem` with stable 96-byte `proc_taskinfo` ABI.
        let ret = unsafe {
            proc_pidinfo(
                std::process::id() as i32,
                PROC_PIDTASKINFO,
                0,
                (&mut info as *mut ProcTaskInfo).cast(),
                expected_size,
            )
        };
        if ret == expected_size && info.pti_resident_size > 0 {
            return info.pti_resident_size;
        }

        // Fallback to `getrusage(RUSAGE_SELF)` (`ru_maxrss` is bytes on macOS).
        let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
        if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) } == 0 && usage.ru_maxrss > 0 {
            return usage.ru_maxrss as u64;
        }
        0
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(statm) = std::fs::read_to_string("/proc/self/statm")
            && let Some(rss_pages) = statm.split_whitespace().nth(1)
            && let Ok(pages) = rss_pages.parse::<u64>()
        {
            return pages.saturating_mul(4096);
        }
        0
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        0
    }
}
