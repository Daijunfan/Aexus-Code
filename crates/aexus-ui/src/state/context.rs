//! Core `WorkbenchContext` and `WorkbenchUiState` — single-owner, zero-`OnceLock` UI state hub.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use aexus_contract::app::{ZOOM_DEFAULT, ZOOM_MAX, ZOOM_MIN, ZOOM_STEP};
use aexus_contract::{
    AppLayoutState, CenterViewKind, DocumentId, HostId, ResourceId, SessionId, SessionSummary,
    ThemeKind, WorkbenchMode, WorkspaceFolder, WorkspaceId,
};
use aexus_design::ThemeTokens;
use aexus_doc::DocumentStore;
use aexus_remote::RemoteService;
use aexus_review::{MultibufferSession, ReviewBasket};
use aexus_session::SessionManager;
use aexus_store::AexusStore;
use aexus_surface::SurfaceHost;
use aexus_terminal::TerminalRegistry;
use tokio::sync::broadcast;

use super::navigation::{CenterTabEntry, CenterTabOrder, ClosedTabStack, NavigationHistory};
use super::occlusion::OverlayOcclusionTracker;
use super::signals::{
    BottomPanelTab, CursorSignal, CursorStatus, EditorHoverInfo, FocusTarget, LeftAdeView,
    LeftIdeView, OutputLogEntry, ProblemItem, StatusNotice, UiBoundsRegistry, UiRefreshEvent,
    WindowSizeSinkFn, WorkbenchOverlay,
};
use super::webview_bridge::WebviewHostBridge;

/// Persistent SQLite preference key storing the user-reordered workspace root paths.
pub const WORKSPACE_ORDER_PREF_KEY: &str = "aexus.workspace.order";

/// Persistent SQLite preference key storing single-project Focus Mode workspace ID.
pub const FOCUSED_WORKSPACE_PREF_KEY: &str = "aexus.ide.focusedWorkspace";

/// Persistent SQLite preference key storing 48px vertical Left Activity Bar visibility.
pub const ACTIVITY_BAR_VISIBLE_PREF_KEY: &str = "aexus.ui.activityBarVisible";

/// Persistent SQLite preference key storing custom per-workspace session display order.
pub const SESSION_ORDER_PREF_KEY: &str = "aexus.sessionOrderByWorkspace";

/// Persistent SQLite preference key storing user-curated session IDs per ADE project folder.
pub const ADE_CURATED_SESSIONS_PREF_KEY: &str = "aexus.ade.curatedFolderSessions";

pub(crate) const DEFAULT_WINDOW_WIDTH_PX: f32 = 1440.0;
pub(crate) const DEFAULT_WINDOW_HEIGHT_PX: f32 = 900.0;
const ZOOM_PERCENT_MIN: u16 = 70;
const ZOOM_PERCENT_MAX: u16 = 180;
const ZOOM_PERCENT_STEP: u16 = 10;
const ZOOM_PERCENT_DEFAULT: u16 = 100;

/// Cohesive owned UI coordination state (replaces ALL 11 former global `OnceLock` side-tables
/// and scattered per-field locks with O(1) direct locking and clean `Drop` lifecycle).
pub struct WorkbenchUiState {
    // --- Former Global Side-Tables (1..11) ---
    pub cached_sessions: Arc<[SessionSummary]>,
    pub closed_tabs: ClosedTabStack,
    pub window_size_sink: Option<WindowSizeSinkFn>,
    pub window_size: (f32, f32),
    pub pending_add_project_host: Option<HostId>,
    pub pending_diff_target: Option<(String, bool)>,
    pub pending_file_comparison: Option<(String, String, Option<String>)>,
    pub(super) remote_saves_in_flight: HashSet<ResourceId>,
    pub(super) pending_remote_save_completions: Vec<super::file_ops::RemoteSaveCompletion>,
    pub pending_ade_session_assignment: Option<(SessionId, Option<WorkspaceId>)>,
    pub status_notice: Option<StatusNotice>,
    pub next_notice_id: u64,
    pub bottom_panel_tab: BottomPanelTab,
    pub output_logs: Vec<OutputLogEntry>,
    pub pending_find_in_folder: Option<String>,
    pub pending_reveal_in_explorer: Option<String>,

    // --- Activity Bar, Unified Center Tabs & Navigation ---
    pub ide_left_view: LeftIdeView,
    pub ade_left_view: LeftAdeView,
    pub activity_bar_visible: bool,
    pub center_tabs: CenterTabOrder,
    pub active_center_session: Option<SessionId>,
    pub cli_terminal_override_sessions: HashSet<SessionId>,
    pub codex_read_only_tabs: HashSet<SessionId>,
    pub preview_doc_id: Option<DocumentId>,
    pub navigation: NavigationHistory,

    // --- Workspace UI State ---
    pub focused_workspace: Option<WorkspaceId>,
    pub forward_workspace: Option<WorkspaceId>,
    pub collapsed_workspaces: HashMap<WorkspaceId, bool>,
    pub session_order_by_scope: HashMap<String, Vec<String>>,
    pub ade_curated_sessions: HashMap<String, Vec<String>>,

    // --- Editor, Diagnostics, Focus & Pending Cross-View Signals ---
    pub cursor_status: CursorStatus,
    pub editor_hover: Option<EditorHoverInfo>,
    pub problems: Vec<ProblemItem>,
    pub focused_target: FocusTarget,
    pub workbench_overlay: Option<WorkbenchOverlay>,
    pub pending_terminal_directory: Option<ResourceId>,
    pub pending_restore_hidden_workspace: Option<Option<WorkspaceId>>,
    pub focus_explorer_seq: u64,
    pub focus_search_seq: u64,
    pub focus_scm_seq: u64,
    pub focus_terminal_seq: u64,
    pub focus_session_seq: u64,
    pub focus_agent_pty_seq: u64,
    pub new_session_seq: u64,
    pub next_pending_session_seq: u64,
    pub go_to_line_seq: u64,
}

impl WorkbenchUiState {
    fn new(cursor_signal: CursorSignal) -> Self {
        let cursor_status = CursorStatus {
            signal: cursor_signal,
            ..CursorStatus::default()
        };
        Self {
            cached_sessions: Arc::from([]),
            closed_tabs: ClosedTabStack::new(),
            window_size_sink: None,
            window_size: (DEFAULT_WINDOW_WIDTH_PX, DEFAULT_WINDOW_HEIGHT_PX),
            pending_add_project_host: None,
            pending_diff_target: None,
            pending_file_comparison: None,
            remote_saves_in_flight: HashSet::new(),
            pending_remote_save_completions: Vec::new(),
            pending_ade_session_assignment: None,
            status_notice: None,
            next_notice_id: 1,
            bottom_panel_tab: BottomPanelTab::Terminal,
            output_logs: Vec::new(),
            pending_find_in_folder: None,
            pending_reveal_in_explorer: None,
            ide_left_view: LeftIdeView::Explorer,
            ade_left_view: LeftAdeView::Projects,
            activity_bar_visible: true,
            center_tabs: CenterTabOrder::new(),
            active_center_session: None,
            cli_terminal_override_sessions: HashSet::new(),
            codex_read_only_tabs: HashSet::new(),
            preview_doc_id: None,
            navigation: NavigationHistory::new(),
            focused_workspace: None,
            forward_workspace: None,
            collapsed_workspaces: HashMap::new(),
            session_order_by_scope: HashMap::new(),
            ade_curated_sessions: HashMap::new(),
            cursor_status,
            editor_hover: None,
            problems: Vec::new(),
            focused_target: FocusTarget::Workbench,
            workbench_overlay: None,
            pending_terminal_directory: None,
            pending_restore_hidden_workspace: None,
            focus_explorer_seq: 0,
            focus_search_seq: 0,
            focus_scm_seq: 0,
            focus_terminal_seq: 0,
            focus_session_seq: 0,
            focus_agent_pty_seq: 0,
            new_session_seq: 0,
            next_pending_session_seq: 0,
            go_to_line_seq: 0,
        }
    }

    pub(crate) fn next_notice_id(&mut self) -> u64 {
        let id = self.next_notice_id;
        self.next_notice_id = self.next_notice_id.saturating_add(1);
        id
    }
}

/// Structured initialization arguments for [`WorkbenchContext::new`], eliminating raw 36-field
/// struct literals in `aexus-app/src/bridge.rs` and tests.
pub struct WorkbenchContextInit {
    pub store: Arc<AexusStore>,
    pub doc_store: Arc<DocumentStore>,
    pub remote_service: Arc<RemoteService>,
    pub terminal_registry: Arc<RwLock<TerminalRegistry>>,
    pub session_manager: Arc<SessionManager>,
    pub surface_host: Arc<Mutex<SurfaceHost>>,
    pub review_basket: Arc<RwLock<ReviewBasket>>,
    pub multibuffer: Arc<RwLock<Option<MultibufferSession>>>,
    pub layout: Arc<RwLock<AppLayoutState>>,
    pub workspaces: Arc<RwLock<Vec<WorkspaceFolder>>>,
    pub active_workspace: Arc<RwLock<Option<WorkspaceId>>>,
    pub active_host: Arc<RwLock<HostId>>,
    pub focus_editor_seq: Arc<AtomicU64>,
    pub jump_to_line_request: Arc<RwLock<Option<(DocumentId, usize)>>>,
    pub refresh_tx: broadcast::Sender<UiRefreshEvent>,
    pub tokio_rt: tokio::runtime::Handle,
    pub initial_pending_jump_col: Option<usize>,
}

/// Shared workbench state & service handle container passed across all GPUI views.
///
/// Guarantees ZERO global `OnceLock` registries: all per-workbench mutable UI state lives
/// inside [`Self::ui_state`] and is dropped cleanly when the last handle drops.
#[derive(Clone)]
pub struct WorkbenchContext {
    pub store: Arc<AexusStore>,
    pub doc_store: Arc<DocumentStore>,
    pub remote_service: Arc<RemoteService>,
    pub terminal_registry: Arc<RwLock<TerminalRegistry>>,
    pub session_manager: Arc<SessionManager>,
    pub surface_host: Arc<Mutex<SurfaceHost>>,
    pub review_basket: Arc<RwLock<ReviewBasket>>,
    pub multibuffer: Arc<RwLock<Option<MultibufferSession>>>,
    pub layout: Arc<RwLock<AppLayoutState>>,
    pub workspaces: Arc<RwLock<Vec<WorkspaceFolder>>>,
    pub active_workspace: Arc<RwLock<Option<WorkspaceId>>>,
    pub active_host: Arc<RwLock<HostId>>,
    pub tokio_rt: tokio::runtime::Handle,
    pub refresh_tx: broadcast::Sender<UiRefreshEvent>,
    /// Shared broadcast sender alias matching `event_bridge::spawn_ui_event_listener`.
    pub ui_events: broadcast::Sender<UiRefreshEvent>,
    pub bounds_registry: UiBoundsRegistry,
    pub ui_state: Arc<RwLock<WorkbenchUiState>>,
    pub focus_editor_seq: Arc<AtomicU64>,
    pub jump_to_line_request: Arc<RwLock<Option<(DocumentId, usize)>>>,
    pub is_dragging_sash: Arc<AtomicBool>,
    pub cursor_signal: CursorSignal,
    pub occlusion: Arc<OverlayOcclusionTracker>,
    webview_bridge: Arc<RwLock<Option<Arc<dyn WebviewHostBridge>>>>,
}

impl WorkbenchContext {
    /// Constructs a clean, fully hydrated [`WorkbenchContext`] from shared runtime services.
    pub fn new(init: WorkbenchContextInit) -> Self {
        let cursor_signal = CursorSignal::new();
        let mut ui = WorkbenchUiState::new(cursor_signal.clone());
        ui.cursor_status.pending_jump_col = init.initial_pending_jump_col;

        if let Ok(Some(Some(raw_wid))) =
            init.store.get_pref::<Option<String>>(FOCUSED_WORKSPACE_PREF_KEY)
        {
            let wid = WorkspaceId::new(raw_wid);
            let exists = init
                .workspaces
                .read()
                .ok()
                .is_some_and(|ws| ws.iter().any(|w| w.id == wid));
            if exists {
                ui.focused_workspace = Some(wid);
            }
        }

        if let Ok(records) = init.store.list_workspace_records() {
            for rec in records {
                ui.collapsed_workspaces.insert(rec.id, rec.collapsed);
            }
        }

        if let Ok(Some(visible)) = init.store.get_pref::<bool>(ACTIVITY_BAR_VISIBLE_PREF_KEY) {
            ui.activity_bar_visible = visible;
        }

        if let Ok(Some(order_map)) =
            init.store
                .get_pref::<HashMap<String, Vec<String>>>(SESSION_ORDER_PREF_KEY)
        {
            ui.session_order_by_scope = order_map;
        }

        if let Ok(Some(curated_map)) =
            init.store
                .get_pref::<HashMap<String, Vec<String>>>(ADE_CURATED_SESSIONS_PREF_KEY)
        {
            ui.ade_curated_sessions = curated_map;
        }

        let open_doc_ids: Vec<DocumentId> = init
            .doc_store
            .tabs_snapshot()
            .iter()
            .map(|t| t.document_id.clone())
            .collect();
        ui.center_tabs.sync_documents(&open_doc_ids);
        ui.preview_doc_id = init.doc_store.preview_document();
        if let Ok(layout) = init.layout.read() {
            let active_view = layout.active_memory().active_center_view.clone();
            if let Some(entry) = CenterTabEntry::special(active_view.clone()) {
                ui.center_tabs.ensure(entry);
            }
            ui.active_center_session = match active_view {
                CenterViewKind::Session { session_id } => Some(session_id),
                _ => None,
            };
        }

        let ui_events = init.refresh_tx.clone();
        let ctx = Self {
            store: init.store,
            doc_store: init.doc_store,
            remote_service: init.remote_service,
            terminal_registry: init.terminal_registry,
            session_manager: init.session_manager,
            surface_host: init.surface_host,
            review_basket: init.review_basket,
            multibuffer: init.multibuffer,
            layout: init.layout,
            workspaces: init.workspaces,
            active_workspace: init.active_workspace,
            active_host: init.active_host,
            tokio_rt: init.tokio_rt,
            refresh_tx: init.refresh_tx,
            ui_events,
            bounds_registry: UiBoundsRegistry::new(),
            ui_state: Arc::new(RwLock::new(ui)),
            focus_editor_seq: init.focus_editor_seq,
            jump_to_line_request: init.jump_to_line_request,
            is_dragging_sash: Arc::new(AtomicBool::new(false)),
            cursor_signal,
            occlusion: Arc::new(OverlayOcclusionTracker::new()),
            webview_bridge: Arc::new(RwLock::new(None)),
        };
        ctx.sync_git_branch_quiet();
        ctx
    }

    /// Creates an isolated in-memory [`WorkbenchContext`] suitable for unit & visual-harness tests.
    pub fn for_test(tokio_rt: tokio::runtime::Handle) -> Self {
        let store = Arc::new(
            AexusStore::open_in_memory().expect("failed to open in-memory AexusStore for test"),
        );
        let (refresh_tx, _) = broadcast::channel(128);
        Self::new(WorkbenchContextInit {
            store,
            doc_store: Arc::new(DocumentStore::new()),
            remote_service: Arc::new(RemoteService::default()),
            terminal_registry: Arc::new(RwLock::new(TerminalRegistry::new())),
            session_manager: Arc::new(SessionManager::new()),
            surface_host: Arc::new(Mutex::new(SurfaceHost::with_builtins())),
            review_basket: Arc::new(RwLock::new(ReviewBasket::new())),
            multibuffer: Arc::new(RwLock::new(None)),
            layout: Arc::new(RwLock::new(AppLayoutState::default())),
            workspaces: Arc::new(RwLock::new(Vec::new())),
            active_workspace: Arc::new(RwLock::new(None)),
            active_host: Arc::new(RwLock::new(HostId::local())),
            focus_editor_seq: Arc::new(AtomicU64::new(0)),
            jump_to_line_request: Arc::new(RwLock::new(None)),
            refresh_tx,
            tokio_rt,
            initial_pending_jump_col: None,
        })
    }

    /// Runs an async future on `self.tokio_rt` safely whether called from the GPUI main thread
    /// OR from inside an active Tokio runtime (multi-thread or current-thread tests).
    pub(crate) fn block_on_rt<F>(&self, fut: F) -> F::Output
    where
        F: std::future::Future + Send,
        F::Output: Send,
    {
        match tokio::runtime::Handle::try_current() {
            Err(_) => self.tokio_rt.block_on(fut),
            Ok(current) => match current.runtime_flavor() {
                tokio::runtime::RuntimeFlavor::MultiThread => {
                    tokio::task::block_in_place(|| self.tokio_rt.block_on(fut))
                }
                _ => std::thread::scope(|scope| {
                    scope
                        .spawn(|| self.tokio_rt.block_on(fut))
                        .join()
                        .expect("WorkbenchContext runtime helper thread panicked")
                }),
            },
        }
    }

    /// Broadcasts a [`UiRefreshEvent`] to all subscribed GPUI views and IPC bridges.
    pub fn notify_ui(&self, ev: UiRefreshEvent) {
        if matches!(
            ev,
            UiRefreshEvent::WorkspaceChanged | UiRefreshEvent::HostsChanged
        ) {
            self.sync_webview_workspace_folders();
        }
        let _ = self.refresh_tx.send(ev);
    }

    /// Attaches the platform [`WebviewHostBridge`] (implemented by `aexus-app`) and
    /// auto-connects [`Self::occlusion`], initial theme tokens, and workspace folders.
    pub fn set_webview_bridge(&self, bridge: Arc<dyn WebviewHostBridge>) {
        if let Ok(mut slot) = self.webview_bridge.write() {
            *slot = Some(Arc::clone(&bridge));
        }
        let bridge_for_occ = Arc::clone(&bridge);
        self.occlusion.set_on_change(Some(Arc::new(move |occluded| {
            bridge_for_occ.set_occluded(occluded);
        })));
        bridge.set_theme(self.theme(), self.theme_kind());
        bridge.set_workspace_folders(self.webview_workspace_folders());
        bridge.set_occluded(self.occlusion.is_occluded());
    }

    /// Returns the attached [`WebviewHostBridge`], if any.
    pub fn webview_bridge(&self) -> Option<Arc<dyn WebviewHostBridge>> {
        self.webview_bridge.read().ok().and_then(|g| g.clone())
    }

    pub(crate) fn webview_workspace_folders(&self) -> Vec<(String, String)> {
        self.workspaces()
            .into_iter()
            .map(|w| (w.name, w.root.path))
            .collect()
    }

    pub(crate) fn sync_webview_workspace_folders(&self) {
        if let Some(bridge) = self.webview_bridge() {
            bridge.set_workspace_folders(self.webview_workspace_folders());
        }
    }

    /// Subscribes to live [`UiRefreshEvent`] broadcasts.
    pub fn subscribe_ui_events(&self) -> broadcast::Receiver<UiRefreshEvent> {
        self.refresh_tx.subscribe()
    }

    /// Persists the current [`AppLayoutState`] snapshot into SQLite WAL storage off-thread.
    pub fn persist_layout(&self) {
        if let Ok(state) = self.layout.read() {
            let _ = self.store.save_layout_state_async(&state);
        }
    }

    // -------------------------------------------------------------------------
    // Window Size & Sash Coordination
    // -------------------------------------------------------------------------

    #[inline]
    pub fn is_dragging_sash(&self) -> bool {
        self.is_dragging_sash.load(Ordering::Acquire)
    }

    #[inline]
    pub fn set_dragging_sash(&self, dragging: bool) {
        self.is_dragging_sash.store(dragging, Ordering::Release);
    }

    pub fn set_window_size_sink(&self, sink: WindowSizeSinkFn) {
        if let Ok(mut ui) = self.ui_state.write() {
            ui.window_size_sink = Some(sink);
        }
    }

    pub fn report_window_size(&self, width: f32, height: f32) {
        let sink = if let Ok(mut ui) = self.ui_state.write() {
            ui.window_size = (width.max(1.0), height.max(1.0));
            ui.window_size_sink.clone()
        } else {
            None
        };
        if let Some(cb) = sink {
            cb(width, height);
        }
    }

    pub fn window_size(&self) -> (f32, f32) {
        self.ui_state
            .read()
            .map(|ui| ui.window_size)
            .unwrap_or((DEFAULT_WINDOW_WIDTH_PX, DEFAULT_WINDOW_HEIGHT_PX))
    }

    // -------------------------------------------------------------------------
    // Mode, Theme & Zoom
    // -------------------------------------------------------------------------

    pub fn mode(&self) -> WorkbenchMode {
        self.layout
            .read()
            .map(|l| l.mode)
            .unwrap_or(WorkbenchMode::Ide)
    }

    /// Structural Fix #1: toggles IDE <-> ADE mode preserving independent `ModeLayoutMemory`.
    pub fn toggle_mode(&self) {
        self.set_mode(self.mode().toggle());
    }

    /// Structural Fix #1: switches to `mode`, saving outgoing `active_tab_uri` and restoring
    /// incoming mode's `active_tab_uri` & `active_center_session` WITHOUT force-opening any
    /// collapsed panel or destroying live terminals / native Agent PTY tabs.
    pub fn set_mode(&self, mode: WorkbenchMode) {
        let current_doc_uri = self
            .doc_store
            .active_document()
            .and_then(|id| self.doc_store.get(&id))
            .and_then(|b| b.read().ok().map(|g| g.resource().to_uri()));
        let mut restore_uri: Option<String> = None;
        let mut restore_view = CenterViewKind::Editor;

        let changed = if let Ok(mut layout) = self.layout.write() {
            if layout.mode != mode {
                if layout.active_memory().active_center_view == CenterViewKind::Editor
                    && current_doc_uri.is_some()
                {
                    layout.active_memory_mut().active_tab_uri = current_doc_uri;
                }
                layout.mode = mode;
                layout.bump_epoch();
                restore_uri = layout.active_memory().active_tab_uri.clone();
                restore_view = layout.active_memory().active_center_view.clone();
                true
            } else {
                false
            }
        } else {
            false
        };

        if !changed {
            return;
        }

        if let Some(uri) = restore_uri
            && let Ok(res) = ResourceId::from_uri(&uri)
            && let Some(doc_id) = self.doc_store.find_by_resource(&res)
        {
            let _ = self.doc_store.set_active(&doc_id);
            self.notify_ui(UiRefreshEvent::EditorChanged);
        }
        let restored_session = match &restore_view {
            CenterViewKind::Session { session_id } => Some(session_id.clone()),
            _ => None,
        };
        if let Ok(mut ui) = self.ui_state.write() {
            ui.active_center_session = restored_session.clone();
            if let Some(entry) = CenterTabEntry::special(restore_view) {
                ui.center_tabs.ensure(entry);
            }
        }
        if restored_session.is_some() {
            self.notify_ui(UiRefreshEvent::SessionChanged);
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::ActivityBarChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    pub fn theme_kind(&self) -> ThemeKind {
        self.layout
            .read()
            .map(|l| l.theme)
            .unwrap_or(ThemeKind::Dark)
    }

    pub fn theme(&self) -> ThemeTokens {
        match self.theme_kind() {
            ThemeKind::Dark => ThemeTokens::dark(),
            ThemeKind::Light => ThemeTokens::light(),
        }
    }

    pub fn set_theme(&self, theme: ThemeKind) {
        let changed = if let Ok(mut layout) = self.layout.write() {
            if layout.theme != theme {
                layout.theme = theme;
                layout.bump_epoch();
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            if let Some(bridge) = self.webview_bridge() {
                bridge.set_theme(self.theme(), theme);
            }
            self.persist_layout();
            self.notify_ui(UiRefreshEvent::ThemeChanged);
            self.notify_ui(UiRefreshEvent::LayoutChanged);
        }
    }

    pub fn toggle_theme(&self) {
        self.set_theme(self.theme_kind().toggle());
    }

    pub fn zoom_level(&self) -> f32 {
        self.layout
            .read()
            .map(|l| l.zoom_level.clamp(ZOOM_MIN, ZOOM_MAX))
            .unwrap_or(ZOOM_DEFAULT)
    }

    pub fn zoom_percent(&self) -> u16 {
        (self.zoom_level() * 100.0).round() as u16
    }

    pub fn set_zoom_level(&self, next: f32) -> f32 {
        let clamped = ((next * 10.0).round() / 10.0).clamp(ZOOM_MIN, ZOOM_MAX);
        let pct = (clamped * 100.0).round() as u16;
        let changed = if let Ok(mut layout) = self.layout.write() {
            if (layout.zoom_level - clamped).abs() > f32::EPSILON {
                layout.zoom_level = clamped;
                layout.bump_epoch();
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            self.persist_layout();
            self.notify_ui(UiRefreshEvent::ZoomChanged(pct));
            self.notify_ui(UiRefreshEvent::LayoutChanged);
        }
        clamped
    }

    pub fn set_zoom_percent(&self, percent: u16) -> u16 {
        let clamped_pct = percent.clamp(ZOOM_PERCENT_MIN, ZOOM_PERCENT_MAX);
        let factor = f32::from(clamped_pct) / 100.0;
        let changed = if let Ok(mut layout) = self.layout.write() {
            if (layout.zoom_level - factor).abs() > 0.001 {
                layout.zoom_level = factor;
                layout.bump_epoch();
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            self.persist_layout();
            self.notify_ui(UiRefreshEvent::ZoomChanged(clamped_pct));
            self.notify_ui(UiRefreshEvent::LayoutChanged);
        }
        clamped_pct
    }

    pub fn zoom_in(&self) -> u16 {
        let _ = ZOOM_STEP;
        let next = self
            .zoom_percent()
            .saturating_add(ZOOM_PERCENT_STEP)
            .min(ZOOM_PERCENT_MAX);
        self.set_zoom_percent(next)
    }

    pub fn zoom_out(&self) -> u16 {
        let next = self
            .zoom_percent()
            .saturating_sub(ZOOM_PERCENT_STEP)
            .max(ZOOM_PERCENT_MIN);
        self.set_zoom_percent(next)
    }

    pub fn zoom_reset(&self) -> u16 {
        self.set_zoom_percent(ZOOM_PERCENT_DEFAULT)
    }

    pub fn reset_zoom(&self) -> f32 {
        self.set_zoom_level(ZOOM_DEFAULT)
    }
}
