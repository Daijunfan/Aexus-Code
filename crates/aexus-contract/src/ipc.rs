use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::app::{CenterViewKind, LayoutPreset, PanelId, ThemeKind, WorkbenchMode};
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
        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_owned());
        format!("{home}/.aexus-code/aexus-code.sock")
    }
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

/// Complete typed IPC command set covering all CLI and workbench domains:
/// `app`, `workspace`, `editor`, `host`, `terminal`, `engine`, `session`, and `surface`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum IpcCommand {
    // --- app ---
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
    EditorRead {
        resource: ResourceId,
    },
    EditorWrite {
        resource: ResourceId,
        content: String,
    },
    EditorSave {
        document_id: Option<DocumentId>,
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

    // --- terminal ---
    TerminalList,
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
    TerminalSetBroadcast {
        enabled: bool,
    },
    TerminalOpenAllCloudHosts,

    // --- engine ---
    EngineList,
    EngineProbe {
        engine: Option<EngineKind>,
    },
    EngineListModels {
        engine: EngineKind,
    },

    // --- session ---
    SessionList {
        engine: Option<EngineKind>,
        cwd: Option<String>,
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
}
