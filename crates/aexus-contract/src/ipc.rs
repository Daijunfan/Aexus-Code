use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::app::{
    CenterViewKind, LayoutPreset, PanelId, ThemeKind, UiKeyInput, UiMouseInput, WorkbenchMode,
};
use crate::editor::{DiffScope, ExcerptSliceRequest};
use crate::host::HostSpec;
use crate::ids::{
    DocumentId, HostId, HunkId, ResourceId, ReviewNoteId, SessionId, SurfaceId, TerminalId,
    WorkspaceId,
};
use crate::session::{ContextChip, EngineKind, ThinkingEffort};
use crate::terminal::TerminalGridSpec;

/// Returns the default IPC endpoint path:
/// - Unix: `~/.aexus-code/aexus-code.sock`
/// - Windows: `\\.\pipe\aexus-code-ipc`
pub fn default_ipc_socket_path() -> String {
    #[cfg(windows)]
    {
        r"\\.\pipe\aexus-code-ipc".to_owned()
    }
    #[cfg(not(windows))]
    {
        resolve_unix_ipc_socket_path(std::env::var("HOME").ok().as_deref())
    }
}

#[cfg(any(not(windows), test))]
pub(crate) fn resolve_unix_ipc_socket_path(home_env: Option<&str>) -> String {
    let home = home_env
        .map(|v| v.trim().trim_end_matches('/'))
        .filter(|v| !v.is_empty())
        .unwrap_or("/tmp");
    format!("{home}/.aexus-code/aexus-code.sock")
}

/// JSON-RPC-like request envelope sent over the local IPC socket / named pipe.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IpcRequest {
    pub id: String,
    pub command: IpcCommand,
}

impl IpcRequest {
    pub fn new(command: IpcCommand) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            command,
        }
    }

    pub fn with_id(id: impl Into<String>, command: IpcCommand) -> Self {
        Self {
            id: id.into(),
            command,
        }
    }
}

/// JSON-RPC-like response envelope returned over the local IPC socket / named pipe.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IpcResponse {
    pub id: String,
    pub ok: bool,
    pub data: serde_json::Value,
    pub error: Option<String>,
}

impl IpcResponse {
    pub fn ok(id: impl Into<String>, data: serde_json::Value) -> Self {
        Self {
            id: id.into(),
            ok: true,
            data,
            error: None,
        }
    }

    pub fn ok_serialize<T: Serialize>(
        id: impl Into<String>,
        value: &T,
    ) -> Result<Self, serde_json::Error> {
        Ok(Self::ok(id, serde_json::to_value(value)?))
    }

    pub fn err(id: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            ok: false,
            data: serde_json::Value::Null,
            error: Some(message.into()),
        }
    }
}

/// Push-streaming frame emitted over a persistent IPC connection (NDJSON) for
/// subscription commands such as `SessionSubscribe`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IpcStreamFrame {
    pub id: String,
    pub event: serde_json::Value,
    #[serde(default)]
    pub done: bool,
}

/// Complete typed IPC command set covering all CLI and workbench domains:
/// `app`, `ui`, `workspace`, `editor`, `host`, `terminal`, `engine`, `session`, `surface`, and `diag`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum IpcCommand {
    // --- app & visual harness ---
    AppPing,
    AppStatus,
    AppSetMode {
        mode: WorkbenchMode,
    },
    AppToggleMode,
    AppSetTheme {
        theme: ThemeKind,
    },
    AppToggleTheme,
    AppSetZoom {
        #[serde(default)]
        zoom_percent: Option<u16>,
        #[serde(default)]
        delta: Option<i16>,
    },
    AppFocus {
        #[serde(default)]
        panel: Option<PanelId>,
    },
    AppInspect {
        #[serde(default)]
        include_bounds: bool,
    },
    AppTogglePanel {
        panel: PanelId,
    },
    AppSetPanelVisibility {
        panel: PanelId,
        open: bool,
    },
    AppResizePanel {
        panel: PanelId,
        size_px: f32,
        user_resized: bool,
    },
    AppApplyPreset {
        preset: LayoutPreset,
    },
    AppSetCenterView {
        view: CenterViewKind,
    },
    AppQuit,
    UiMouse(UiMouseInput),
    UiKey(UiKeyInput),
    UiResize {
        width: u32,
        height: u32,
    },
    UiScreenshot {
        path: String,
        #[serde(default)]
        settle_ms: Option<u64>,
    },
    UiPtyRead {
        session_id: SessionId,
        #[serde(default)]
        tail_lines: Option<usize>,
    },

    // --- workspace ---
    WorkspaceList,
    WorkspaceOpen {
        root: ResourceId,
        name: Option<String>,
    },
    WorkspaceClose {
        workspace_id: WorkspaceId,
    },
    WorkspaceSelect {
        workspace_id: WorkspaceId,
    },
    WorkspaceRename {
        workspace_id: WorkspaceId,
        name: String,
    },
    WorkspaceReorder {
        ordered_ids: Vec<WorkspaceId>,
    },
    WorkspaceSetCollapsed {
        workspace_id: WorkspaceId,
        collapsed: bool,
    },
    WorkspaceFocus {
        #[serde(default)]
        workspace_id: Option<WorkspaceId>,
    },
    WorkspaceGitStatus {
        #[serde(default)]
        workspace_id: Option<WorkspaceId>,
        #[serde(default)]
        dir: Option<String>,
    },
    WorkspaceFsMutate {
        #[serde(rename = "action")]
        op: String,
        path: String,
        #[serde(default)]
        new_path: Option<String>,
        #[serde(default)]
        content: Option<String>,
    },
    WorkspaceListFiles {
        root: ResourceId,
        max_depth: Option<usize>,
    },
    WorkspaceSearch {
        root: ResourceId,
        query: String,
        #[serde(default)]
        case_sensitive: bool,
        #[serde(default)]
        regex: bool,
        max_results: Option<usize>,
    },
    WorkspaceListWorktrees {
        root: ResourceId,
    },
    WorkspaceOmniJump {
        query: String,
        limit: Option<usize>,
    },

    // --- editor ---
    EditorListTabs,
    EditorOpen {
        resource: ResourceId,
        line: Option<usize>,
        column: Option<usize>,
    },
    EditorClose {
        document_id: DocumentId,
    },
    EditorCloseAll,
    EditorReopenClosed,
    EditorNewUntitled {
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        content: Option<String>,
    },
    EditorRead {
        resource: ResourceId,
    },
    EditorWrite {
        resource: ResourceId,
        content: String,
    },
    EditorSave {
        document_id: Option<DocumentId>,
        #[serde(default)]
        force: bool,
    },
    EditorSaveAll,
    EditorOpenMultibuffer {
        slices: Vec<ExcerptSliceRequest>,
    },
    EditorSaveMultibuffer,
    EditorDiff {
        root: ResourceId,
        #[serde(default)]
        scope: DiffScope,
    },
    EditorMarkHunkReviewed {
        hunk_id: HunkId,
        reviewed: bool,
    },
    EditorAddReviewNote {
        resource: ResourceId,
        hunk_id: Option<HunkId>,
        line: usize,
        body: String,
    },
    EditorListReviewNotes,
    EditorRemoveReviewNote {
        note_id: ReviewNoteId,
    },
    EditorSendReviewBasket {
        session_id: Option<SessionId>,
    },

    // --- host ---
    HostList,
    HostGet {
        host_id: HostId,
    },
    HostAdd {
        spec: HostSpec,
    },
    HostUpdate {
        spec: HostSpec,
    },
    HostRemove {
        host_id: HostId,
    },
    HostImportSshConfig {
        path: Option<String>,
    },
    HostProbe {
        host_id: HostId,
    },
    HostProbeAll,
    HostExec {
        host_id: HostId,
        command: String,
        cwd: Option<String>,
        timeout_ms: Option<u64>,
    },
    HostListFiles {
        host: HostId,
        path: String,
        #[serde(default)]
        fresh: bool,
    },
    HostReadFile {
        host: HostId,
        path: String,
    },
    HostWriteFile {
        host: HostId,
        path: String,
        content: String,
    },
    HostCopy {
        src: String,
        dst: String,
    },
    HostSetKeyPolicy {
        host: HostId,
        policy: String,
    },

    // --- terminal ---
    TerminalList {
        #[serde(default)]
        include_agents: bool,
    },
    TerminalSpawn {
        host: Option<HostId>,
        cwd: Option<String>,
        title: Option<String>,
        cols: Option<u16>,
        rows: Option<u16>,
        cell_index: Option<usize>,
    },
    TerminalWrite {
        terminal_id: TerminalId,
        data: String,
    },
    TerminalResize {
        terminal_id: TerminalId,
        cols: u16,
        rows: u16,
    },
    TerminalReadBuffer {
        terminal_id: TerminalId,
        max_lines: Option<usize>,
    },
    TerminalClear {
        terminal_id: TerminalId,
    },
    TerminalScroll {
        terminal_id: TerminalId,
        #[serde(default)]
        delta: Option<i32>,
        #[serde(default)]
        top: bool,
        #[serde(default)]
        bottom: bool,
    },
    TerminalSwitchHost {
        terminal_id: TerminalId,
        host: HostId,
        #[serde(default)]
        cwd: Option<String>,
    },
    TerminalKill {
        terminal_id: TerminalId,
    },
    TerminalGetGrid,
    TerminalSetGrid {
        spec: TerminalGridSpec,
    },
    TerminalAssignCell {
        cell_index: usize,
        terminal_id: TerminalId,
    },
    TerminalSwapCells {
        cell_a: usize,
        cell_b: usize,
    },
    TerminalDetachCell {
        cell_index: usize,
    },
    TerminalSetBroadcast {
        enabled: bool,
    },
    TerminalOpenAllCloudHosts,

    // --- engine ---
    EngineList,
    EngineProbe {
        engine: Option<EngineKind>,
        #[serde(default)]
        force: bool,
    },
    EngineListModels {
        engine: EngineKind,
        #[serde(default)]
        force: bool,
    },
    EngineDoctor {
        #[serde(default)]
        engine: Option<EngineKind>,
    },

    // --- session ---
    SessionDiscover {
        #[serde(default)]
        host: Option<String>,
        #[serde(default)]
        workspace_id: Option<WorkspaceId>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        force: bool,
    },
    SessionList {
        #[serde(default)]
        engine: Option<EngineKind>,
        #[serde(default)]
        cwd: Option<String>,
        #[serde(default)]
        include_hidden: bool,
        #[serde(default)]
        hidden_only: bool,
        #[serde(default)]
        active_only: bool,
        #[serde(default)]
        workspace_id: Option<WorkspaceId>,
    },
    SessionListActive {
        #[serde(default)]
        engine: Option<EngineKind>,
        #[serde(default)]
        host: Option<HostId>,
        #[serde(default)]
        workspace_id: Option<WorkspaceId>,
    },
    SessionGet {
        session_id: SessionId,
    },
    SessionCreate {
        engine: EngineKind,
        model: Option<String>,
        effort: Option<ThinkingEffort>,
        host: Option<HostId>,
        cwd: String,
        title: Option<String>,
    },
    SessionOpenNative {
        session_id: SessionId,
        #[serde(default)]
        cols: Option<u16>,
        #[serde(default)]
        rows: Option<u16>,
        #[serde(default)]
        focus: bool,
    },
    SessionPtyWrite {
        session_id: SessionId,
        data: String,
    },
    SessionPtyRead {
        session_id: SessionId,
        #[serde(default)]
        lines: Option<usize>,
    },
    SessionPtyResize {
        session_id: SessionId,
        cols: u16,
        rows: u16,
    },
    SessionDetachUi {
        session_id: SessionId,
    },
    SessionKill {
        session_id: SessionId,
    },
    SessionRestartNative {
        session_id: SessionId,
    },
    SessionHide {
        session_id: SessionId,
        #[serde(default)]
        workspace_id: Option<WorkspaceId>,
        #[serde(default)]
        stop: bool,
    },
    SessionRestore {
        #[serde(default)]
        session_id: Option<SessionId>,
        #[serde(default)]
        all: bool,
        #[serde(default)]
        workspace_id: Option<WorkspaceId>,
    },
    SessionAssignWorkspace {
        session_id: SessionId,
        workspace_id: WorkspaceId,
        #[serde(default)]
        group_id: Option<String>,
    },
    SessionSend {
        session_id: SessionId,
        text: String,
        #[serde(default)]
        chips: Vec<ContextChip>,
    },
    SessionSteer {
        session_id: SessionId,
        text: String,
    },
    SessionInterrupt {
        session_id: SessionId,
    },
    SessionSetModel {
        session_id: SessionId,
        model: String,
        effort: Option<ThinkingEffort>,
    },
    SessionSetMode {
        session_id: SessionId,
        mode: String,
    },
    SessionClearHistory {
        session_id: SessionId,
    },
    SessionSubscribe {
        session_id: SessionId,
        #[serde(default)]
        since_seq: u64,
    },
    SessionAttachChip {
        session_id: SessionId,
        chip: ContextChip,
    },
    SessionRemoveChip {
        session_id: SessionId,
        chip_id: String,
    },
    SessionRename {
        session_id: SessionId,
        title: String,
        #[serde(default)]
        reset: bool,
        #[serde(default)]
        sync_native: bool,
    },
    SessionPin {
        session_id: SessionId,
        pinned: bool,
    },
    SessionEvents {
        session_id: SessionId,
        since_seq: Option<u64>,
        limit: Option<usize>,
    },
    SessionDelete {
        session_id: SessionId,
        #[serde(default)]
        permanent: bool,
        #[serde(default)]
        force_local_only: bool,
    },

    // --- surface ---
    SurfaceList,
    SurfaceMount {
        surface_id: SurfaceId,
    },
    SurfaceUnmount {
        surface_id: SurfaceId,
    },
    SurfaceDispatchAction {
        surface_id: SurfaceId,
        action_id: String,
        #[serde(default)]
        payload: serde_json::Value,
    },
    SurfaceSnapshot {
        surface_id: SurfaceId,
    },

    // --- diagnostics ---
    DiagMetrics,
    DiagDoctor,
}
