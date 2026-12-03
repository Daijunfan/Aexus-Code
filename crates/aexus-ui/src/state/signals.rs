//! UI refresh broadcast events, cursor/hover/focus signals, status notices,
//! bottom-panel diagnostics/output models, and live GPUI bounds registry.

use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use aexus_contract::{
    DocumentId, EngineKind, ResourceId, SessionId, UiBoundsRect, WorkspaceFolder, WorkspaceId,
};
use chrono::Utc;
use gpui::{Bounds, Pixels};

/// Callback invoked whenever the GPUI window dimensions change so the runtime
/// can clamp CLI panel resize commands against real window dimensions.
pub type WindowSizeSinkFn = Arc<dyn Fn(f32, f32) + Send + Sync>;

/// Shared drag-and-drop payload when dragging a file or folder from Explorer into an Agent tab.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DraggedWorkspaceFile {
    pub full_path: String,
    pub label: String,
}

/// Active view inside the IDE Mode Left Primary Sidebar (driven by the 48px Activity Bar).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum LeftIdeView {
    #[default]
    Explorer,
    Search,
    SourceControl,
}

impl LeftIdeView {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Explorer => "explorer",
            Self::Search => "search",
            Self::SourceControl => "source_control",
        }
    }

    #[inline]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Explorer => "EXPLORER",
            Self::Search => "SEARCH",
            Self::SourceControl => "SOURCE CONTROL",
        }
    }
}

/// Backward-compatible alias for [`LeftIdeView`].
pub type IdeActivityView = LeftIdeView;

/// Active view inside the ADE Mode Left Primary Sidebar (driven by the 48px Activity Bar).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum LeftAdeView {
    #[default]
    Projects,
    CloudHosts,
}

impl LeftAdeView {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Projects => "projects",
            Self::CloudHosts => "cloud_hosts",
        }
    }

    #[inline]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Projects => "PROJECTS",
            Self::CloudHosts => "CLOUD HOSTS",
        }
    }
}

/// Active tab in the VS Code Bottom Panel (`TERMINAL`, `PROBLEMS`, `OUTPUT`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum BottomPanelTab {
    #[default]
    Terminal,
    Problems,
    Output,
}

impl BottomPanelTab {
    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Terminal => "terminal",
            Self::Problems => "problems",
            Self::Output => "output",
        }
    }

    #[inline]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Terminal => "TERMINAL",
            Self::Problems => "PROBLEMS",
            Self::Output => "OUTPUT",
        }
    }
}

/// Logical focus target across all workbench surfaces (used for focus recovery & `--visual-harness`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum FocusTarget {
    #[default]
    Workbench,
    LeftSidebar,
    Editor,
    AgentPtyTab,
    BottomPanel,
    RightSidebar,
    OmniJump,
    CloudHosts,
    Multibuffer,
}

impl FocusTarget {
    /// Canonical debug selector matching `UiInspectSnapshot::focused_selector`.
    #[inline]
    pub const fn as_selector(self) -> &'static str {
        match self {
            Self::Workbench => "workbench",
            Self::LeftSidebar => "left-sidebar",
            Self::Editor => "editor",
            Self::AgentPtyTab => "agent-pty-tab",
            Self::BottomPanel => "bottom-panel",
            Self::RightSidebar => "right-sidebar",
            Self::OmniJump => "omni-jump",
            Self::CloudHosts => "cloud-hosts",
            Self::Multibuffer => "multibuffer",
        }
    }
}

/// Dedicated zero-fanout notification channel for high-frequency cursor & status bar updates.
#[derive(Clone, Default, Debug)]
pub struct CursorSignal(pub Arc<tokio::sync::Notify>);

impl CursorSignal {
    #[inline]
    pub fn new() -> Self {
        Self(Arc::new(tokio::sync::Notify::new()))
    }

    #[inline]
    pub fn notify(&self) {
        self.0.notify_waiters();
    }
}

impl PartialEq for CursorSignal {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}
impl Eq for CursorSignal {}

/// Active code editor cursor, selection, indentation, EOL, language, and Git branch metadata
/// displayed in the 22px Status Bar.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CursorStatus {
    pub line: usize,
    pub col: usize,
    pub selection_chars: usize,
    pub selection_count: usize,
    pub language: String,
    pub encoding: String,
    pub eol: String,
    pub git_branch: String,
    pub indent_spaces: u8,
    pub indent_use_tabs: bool,
    pub pending_jump_col: Option<usize>,
    pub pending_select_len: Option<usize>,
    pub word_wrap: bool,
    pub signal: CursorSignal,
}

impl CursorStatus {
    /// Returns the VS Code-style status bar label for the current indentation mode
    /// (e.g. `"Spaces: 4"`, `"Spaces: 2"`, `"Tab Size: 4"`).
    pub fn indent_label(&self) -> String {
        if self.indent_use_tabs {
            format!("Tab Size: {}", self.indent_spaces)
        } else {
            format!("Spaces: {}", self.indent_spaces)
        }
    }

    /// Returns the native VS Code status bar cursor / selection summary:
    /// - `"Ln X, Col Y"`
    /// - `"Ln X, Col Y (N selected)"`
    /// - `"M selections"` / `"M selections (N selected)"`
    pub fn cursor_label(&self) -> String {
        let count = self.selection_count.max(1);
        if count > 1 {
            if self.selection_chars > 0 {
                format!("{count} selections ({} selected)", self.selection_chars)
            } else {
                format!("{count} selections")
            }
        } else if self.selection_chars > 0 {
            format!(
                "Ln {}, Col {} ({} selected)",
                self.line, self.col, self.selection_chars
            )
        } else {
            format!("Ln {}, Col {}", self.line, self.col)
        }
    }
}

impl Default for CursorStatus {
    fn default() -> Self {
        Self {
            line: 1,
            col: 1,
            selection_chars: 0,
            selection_count: 1,
            language: "Plain Text".to_owned(),
            encoding: "UTF-8".to_owned(),
            eol: "LF".to_owned(),
            git_branch: String::new(),
            indent_spaces: 4,
            indent_use_tabs: false,
            pending_jump_col: None,
            pending_select_len: None,
            word_wrap: false,
            signal: CursorSignal::default(),
        }
    }
}

/// Active code-editor hover payload (symbol signature / diagnostic / link preview).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EditorHoverInfo {
    pub document_id: DocumentId,
    pub line_1based: usize,
    pub col_1based: usize,
    pub title: String,
    pub detail: Option<String>,
    pub markdown: Option<String>,
}

impl EditorHoverInfo {
    pub fn new(
        document_id: DocumentId,
        line_1based: usize,
        col_1based: usize,
        title: impl Into<String>,
    ) -> Self {
        Self {
            document_id,
            line_1based: line_1based.max(1),
            col_1based: col_1based.max(1),
            title: title.into(),
            detail: None,
            markdown: None,
        }
    }

    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }

    pub fn with_markdown(mut self, markdown: impl Into<String>) -> Self {
        self.markdown = Some(markdown.into());
        self
    }
}

/// Severity level for transient Status Bar notices / toasts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum StatusNoticeSeverity {
    #[default]
    Info,
    Success,
    Warning,
    Error,
}

/// Action attached to a [`StatusNotice`] toast (e.g., `[Undo]` / `[Restore…]` on Soft-Remove).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StatusNoticeAction {
    /// Immediately restores a soft-hidden session back into its project folder.
    RestoreHiddenSession {
        session_id: SessionId,
        workspace_id: Option<WorkspaceId>,
    },
    /// Opens the scrollable Restore Hidden Sessions popover for the project (or all projects).
    OpenRestoreHidden {
        workspace_id: Option<WorkspaceId>,
    },
    /// Opens or focuses a running Agent PTY tab in the Main Editor Area.
    FocusAgentSession {
        session_id: SessionId,
    },
    /// Dispatches a command palette URI (`aexus-cmd://...`).
    Command {
        command_uri: String,
    },
}

/// Transient Status Bar notice / bottom-right toast with optional `[Undo]` and `[Restore…]` actions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StatusNotice {
    pub id: u64,
    pub message: String,
    pub severity: StatusNoticeSeverity,
    pub is_error: bool,
    pub created_at_ms: i64,
    /// Optional auto-dismiss timeout in milliseconds (e.g. `3500` ms per UX spec §5.3).
    pub duration_ms: Option<u64>,
    pub undo_label: Option<String>,
    pub undo_action: Option<StatusNoticeAction>,
    pub secondary_label: Option<String>,
    pub secondary_action: Option<StatusNoticeAction>,
}

impl StatusNotice {
    pub fn info(id: u64, message: impl Into<String>) -> Self {
        Self {
            id,
            message: message.into(),
            severity: StatusNoticeSeverity::Info,
            is_error: false,
            created_at_ms: Utc::now().timestamp_millis(),
            duration_ms: Some(3_500),
            undo_label: None,
            undo_action: None,
            secondary_label: None,
            secondary_action: None,
        }
    }

    pub fn error(id: u64, message: impl Into<String>) -> Self {
        Self {
            id,
            message: message.into(),
            severity: StatusNoticeSeverity::Error,
            is_error: true,
            created_at_ms: Utc::now().timestamp_millis(),
            duration_ms: Some(6_000),
            undo_label: None,
            undo_action: None,
            secondary_label: None,
            secondary_action: None,
        }
    }

    /// Standard Soft-Remove toast (`ux_spec.md` §5.3):
    /// `"Removed '<title>' from <project>"` with clickable `[Undo]` + `[Restore…]` actions.
    pub fn session_hidden(
        id: u64,
        session_title: &str,
        project_name: Option<&str>,
        session_id: SessionId,
        workspace_id: Option<WorkspaceId>,
    ) -> Self {
        let message = match project_name.map(str::trim).filter(|s| !s.is_empty()) {
            Some(project) => format!("Removed '{session_title}' from {project}"),
            None => format!("Removed '{session_title}' from project"),
        };
        Self {
            id,
            message,
            severity: StatusNoticeSeverity::Info,
            is_error: false,
            created_at_ms: Utc::now().timestamp_millis(),
            duration_ms: Some(3_500),
            undo_label: Some("Undo".to_owned()),
            undo_action: Some(StatusNoticeAction::RestoreHiddenSession {
                session_id,
                workspace_id: workspace_id.clone(),
            }),
            secondary_label: Some("Restore…".to_owned()),
            secondary_action: Some(StatusNoticeAction::OpenRestoreHidden { workspace_id }),
        }
    }

    /// Notice shown when closing a center tab whose native Agent PTY is still actively running.
    pub fn session_still_running(id: u64, session_title: &str, session_id: SessionId) -> Self {
        Self {
            id,
            message: format!("{session_title} is still running in Active Sessions"),
            severity: StatusNoticeSeverity::Info,
            is_error: false,
            created_at_ms: Utc::now().timestamp_millis(),
            duration_ms: Some(3_500),
            undo_label: Some("Focus".to_owned()),
            undo_action: Some(StatusNoticeAction::FocusAgentSession { session_id }),
            secondary_label: None,
            secondary_action: None,
        }
    }
}

/// Structured line entry in the bottom panel `OUTPUT` channel log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutputLogEntry {
    pub timestamp: String,
    pub channel: String,
    pub message: String,
}

/// Diagnostic severity for the bottom panel `PROBLEMS` tab and Status Bar summary counts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ProblemSeverity {
    Error,
    Warning,
    Info,
    Hint,
}

/// Structured diagnostic item displayed in the bottom panel `PROBLEMS` view.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProblemItem {
    pub id: String,
    pub resource: ResourceId,
    pub line_1based: usize,
    pub col_1based: usize,
    pub severity: ProblemSeverity,
    pub source: Option<String>,
    pub code: Option<String>,
    pub message: String,
}

/// Full-workbench root modal / overlay displayed centered over `AexusWorkbench` so dialogs and
/// restore popovers are NEVER clipped inside narrow sidebars (`C-2`, `C-3`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkbenchOverlay {
    DeleteProjectModal { project: WorkspaceFolder },
    DeleteSessionModal {
        session_id: SessionId,
        title: String,
        engine: EngineKind,
        project_name: String,
        source_path: Option<String>,
        workspace_id: Option<WorkspaceId>,
    },
    AddRemoteProjectModal,
    RestoreHiddenSessionsModal {
        workspace_id: WorkspaceId,
        workspace_name: String,
    },
}

/// Broadcast refresh events waking subscribed GPUI views and IPC bridges without polling.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UiRefreshEvent {
    LayoutChanged,
    ThemeChanged,
    WorkspaceChanged,
    WorkspaceSelectionChanged,
    EditorChanged,
    CursorStatusChanged,
    ReviewChanged,
    HostsChanged,
    TerminalChanged,
    SessionChanged,
    SurfaceChanged,
    OpenCloudHostsView,
    QuitRequested,
    /// A specific native Agent PTY tab spawned, exited, interrupted, or updated status.
    AgentPtyChanged(SessionId),
    /// The global cross-project Active Sessions roster changed (ADE Right Sidebar & Status Bar).
    ActiveSessionsChanged,
    /// The 48px Left Activity Bar visibility or selected IDE/ADE view changed.
    ActivityBarChanged,
    /// User invoked Add Project (local folder picker or remote SSH project flow).
    AddProjectRequested {
        remote: bool,
    },
    /// A session underwent a lifecycle mutation (rename, hide, restore, pin, workspace assign, permanent delete).
    SessionLifecycleChanged {
        session_id: SessionId,
    },
    /// Focus/open the ADE Active Sessions panel (or switch to ADE Right Sidebar).
    FocusActiveSessionsRequested,
    /// Global UI zoom percentage changed (`70..=180`, default `100`).
    ZoomChanged(u16),
}

/// Live registry of GPUI logical-pixel bounding boxes recorded during paint for
/// `aexus-app --visual-harness` (`app inspect` / real mouse hit-target verification).
#[derive(Clone, Default, Debug)]
pub struct UiBoundsRegistry {
    pub bounds: Arc<RwLock<HashMap<String, UiBoundsRect>>>,
    pub focused_selector: Arc<RwLock<Option<String>>>,
}

impl UiBoundsRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records the live GPUI logical-pixel `Bounds<Pixels>` for `selector` during paint.
    pub fn record_bounds(&self, selector: impl Into<String>, bounds: Bounds<Pixels>) {
        let rect = UiBoundsRect {
            x: f32::from(bounds.origin.x),
            y: f32::from(bounds.origin.y),
            width: f32::from(bounds.size.width),
            height: f32::from(bounds.size.height),
        };
        self.record_rect(selector, rect);
    }

    /// Records a logical-pixel [`UiBoundsRect`] directly for `selector`.
    pub fn record_rect(&self, selector: impl Into<String>, rect: UiBoundsRect) {
        if let Ok(mut guard) = self.bounds.write() {
            guard.insert(selector.into(), rect);
        }
    }

    /// Removes a stale selector's recorded bounds (e.g., when a popover or tab closes).
    pub fn remove_bounds(&self, selector: &str) {
        if let Ok(mut guard) = self.bounds.write() {
            guard.remove(selector);
        }
    }

    /// Clears all recorded bounds (e.g., on full mode or window reset).
    pub fn clear_bounds(&self) {
        if let Ok(mut guard) = self.bounds.write() {
            guard.clear();
        }
    }

    /// Looks up the latest recorded bounds for `selector`.
    pub fn get_bounds(&self, selector: &str) -> Option<UiBoundsRect> {
        self.bounds
            .read()
            .ok()
            .and_then(|guard| guard.get(selector).copied())
    }

    /// Returns a cloned snapshot of all recorded bounds for `UiInspectSnapshot`.
    pub fn snapshot_bounds(&self) -> HashMap<String, UiBoundsRect> {
        self.bounds
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    /// Records the currently focused UI element selector.
    pub fn set_focused_selector(&self, selector: Option<String>) {
        if let Ok(mut guard) = self.focused_selector.write() {
            *guard = selector;
        }
    }

    /// Returns the currently focused UI element selector, if recorded.
    pub fn focused_selector(&self) -> Option<String> {
        self.focused_selector
            .read()
            .ok()
            .and_then(|guard| guard.clone())
    }
}
