use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::ids::{HostId, SessionId, TerminalId, WorkspaceId};

#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[error("unknown engine kind: {0}")]
pub struct ParseEngineKindError(pub String);

#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[error("unknown thinking effort: {0}")]
pub struct ParseThinkingEffortError(pub String);

#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[error("unknown session runtime mode: {0}")]
pub struct ParseSessionRuntimeModeError(pub String);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EngineKind {
    Claude,
    Codex,
    Kilo,
    Opencode,
    Dsh,
    Antigravity,
    Cline,
    Pi,
}

impl EngineKind {
    pub const ALL: [Self; 8] = [
        Self::Claude,
        Self::Codex,
        Self::Kilo,
        Self::Opencode,
        Self::Dsh,
        Self::Antigravity,
        Self::Cline,
        Self::Pi,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Kilo => "kilo",
            Self::Opencode => "opencode",
            Self::Dsh => "dsh",
            Self::Antigravity => "antigravity",
            Self::Cline => "cline",
            Self::Pi => "pi",
        }
    }

    pub const fn display_name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
            Self::Kilo => "Kilo",
            Self::Opencode => "OpenCode",
            Self::Dsh => "DSH",
            Self::Antigravity => "Antigravity",
            Self::Cline => "Cline",
            Self::Pi => "Pi",
        }
    }

    pub const fn binary_name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Kilo => "kilo",
            Self::Opencode => "opencode",
            Self::Dsh => "dsh",
            Self::Antigravity => "agy",
            Self::Cline => "cline",
            Self::Pi => "pi",
        }
    }
}

impl fmt::Display for EngineKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for EngineKind {
    type Err = ParseEngineKindError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "claude" | "claude-code" | "claude_code" | "aexus-claude" => Ok(Self::Claude),
            "codex" | "codex-cli" | "aexus-codex" => Ok(Self::Codex),
            "kilo" | "kilo-code" | "kilocode" | "aexus-kilo" => Ok(Self::Kilo),
            "opencode" | "open-code" | "aexus-opencode" => Ok(Self::Opencode),
            "dsh" | "aexus-dsh" => Ok(Self::Dsh),
            "antigravity" | "agy" | "aexus-antigravity" => Ok(Self::Antigravity),
            "cline" | "aexus-cline" => Ok(Self::Cline),
            "pi" | "aexus-pi" => Ok(Self::Pi),
            _ => Err(ParseEngineKindError(s.to_owned())),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThinkingEffort {
    Off,
    Low,
    Medium,
    High,
    XHigh,
    Max,
}

impl ThinkingEffort {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::XHigh => "xhigh",
            Self::Max => "max",
        }
    }

    pub const fn rank(self) -> u8 {
        match self {
            Self::Off => 0,
            Self::Low => 1,
            Self::Medium => 2,
            Self::High => 3,
            Self::XHigh => 4,
            Self::Max => 5,
        }
    }

    /// Clamps this requested effort level against a model's supported effort tiers.
    /// Exact matches win; otherwise steps down to the highest supported positive tier
    /// strictly below requested (never turning reasoning off), or steps up to the lowest
    /// supported positive tier.
    pub fn clamp_to_supported(self, supported: &[Self]) -> Option<Self> {
        if supported.is_empty() {
            return None;
        }
        if supported.contains(&self) {
            return Some(self);
        }
        let req_rank = self.rank();
        let lower_positive = supported
            .iter()
            .copied()
            .filter(|e| e.rank() >= 1 && e.rank() < req_rank)
            .max_by_key(|e| e.rank());
        if lower_positive.is_some() {
            return lower_positive;
        }
        supported
            .iter()
            .copied()
            .filter(|e| e.rank() >= 1)
            .min_by_key(|e| e.rank())
            .or_else(|| supported.first().copied())
    }
}

impl fmt::Display for ThinkingEffort {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ThinkingEffort {
    type Err = ParseThinkingEffortError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "off" | "none" => Ok(Self::Off),
            "low" | "minimal" => Ok(Self::Low),
            "medium" | "med" => Ok(Self::Medium),
            "high" => Ok(Self::High),
            "xhigh" | "extra-high" | "extra_high" => Ok(Self::XHigh),
            "max" | "ultra" => Ok(Self::Max),
            _ => Err(ParseThinkingEffortError(s.to_owned())),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelDescriptor {
    pub id: String,
    pub display_name: String,
    pub engine: EngineKind,
    pub context_window: u64,
    #[serde(default)]
    pub supported_efforts: Vec<ThinkingEffort>,
    pub default_effort: Option<ThinkingEffort>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineProbeStatus {
    pub engine: EngineKind,
    pub installed: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    #[serde(default)]
    pub models: Vec<ModelDescriptor>,
    pub probed_at_ms: i64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionState {
    #[default]
    Idle,
    Running,
    Error,
    Detached,
}

/// Execution mode for a coding agent session.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionRuntimeMode {
    #[default]
    NativePty,
    HeadlessRpc,
}

impl SessionRuntimeMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NativePty => "native_pty",
            Self::HeadlessRpc => "headless_rpc",
        }
    }
}

impl fmt::Display for SessionRuntimeMode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for SessionRuntimeMode {
    type Err = ParseSessionRuntimeModeError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "native_pty" | "native-pty" | "native" | "pty" => Ok(Self::NativePty),
            "headless_rpc" | "headless-rpc" | "headless" | "rpc" => Ok(Self::HeadlessRpc),
            _ => Err(ParseSessionRuntimeModeError(s.to_owned())),
        }
    }
}

/// Live runtime activity status for an active coding agent session.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActiveSessionActivity {
    Starting,
    Streaming,
    #[default]
    WaitingInput,
    NeedsAttention,
    Exited,
}

impl ActiveSessionActivity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Streaming => "streaming",
            Self::WaitingInput => "waiting_input",
            Self::NeedsAttention => "needs_attention",
            Self::Exited => "exited",
        }
    }

    /// Sort priority for ADE Active Sessions list & CLI `session active` (lower sorts first).
    pub const fn sort_priority(self) -> u8 {
        match self {
            Self::NeedsAttention => 0,
            Self::Streaming => 1,
            Self::Starting => 2,
            Self::WaitingInput => 3,
            Self::Exited => 4,
        }
    }
}

impl fmt::Display for ActiveSessionActivity {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Unified live snapshot of a currently active coding agent session (native PTY or headless RPC),
/// powering both the ADE Right Sidebar ("Active Sessions") and `aexus-code session active`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActiveSessionSnapshot {
    pub session_id: SessionId,
    pub title: String,
    pub engine: EngineKind,
    pub host: HostId,
    pub cwd: String,
    pub workspace_id: Option<WorkspaceId>,
    pub workspace_name: Option<String>,
    #[serde(default)]
    pub runtime_mode: SessionRuntimeMode,
    #[serde(default)]
    pub activity: ActiveSessionActivity,
    pub terminal_id: Option<TerminalId>,
    pub pid: Option<u32>,
    #[serde(default)]
    pub externally_managed: bool,
    #[serde(default)]
    pub open_in_center_tab: bool,
    #[serde(default)]
    pub is_focused: bool,
    #[serde(default)]
    pub unread_output: bool,
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub started_at_ms: i64,
    #[serde(default)]
    pub last_activity_at_ms: i64,
    pub last_output_preview: Option<String>,
}

/// Persistent user-authored metadata overlay for a session (including externally discovered ones).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionOverrideRecord {
    pub session_id: SessionId,
    pub engine: EngineKind,
    #[serde(default)]
    pub host: HostId,
    pub external_session_id: Option<String>,
    pub custom_title: Option<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub hidden: bool,
    pub hidden_at_ms: Option<i64>,
    pub workspace_id: Option<WorkspaceId>,
    pub group_id: Option<String>,
    pub sort_order: Option<i64>,
    #[serde(default)]
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContextChipKind {
    File,
    Selection,
    Diagnostic,
    TerminalOutput,
    DiffReviewBasket,
    Text,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextChip {
    pub id: String,
    pub label: String,
    pub kind: ContextChipKind,
    pub payload: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionSummary {
    pub id: SessionId,
    /// Effective display title (`custom_title` if set, otherwise auto-discovered/default title).
    pub title: String,
    /// Original auto-discovered or default title before any user rename.
    #[serde(default)]
    pub original_title: Option<String>,
    /// User-defined custom title (set via Rename; `None` if never renamed or reset).
    #[serde(default)]
    pub custom_title: Option<String>,
    pub engine: EngineKind,
    pub model: Option<String>,
    pub effort: Option<ThinkingEffort>,
    pub host: HostId,
    pub cwd: String,
    pub state: SessionState,
    pub pinned: bool,
    /// Soft-removed / hidden from default project list, but 100% restorable.
    #[serde(default)]
    pub hidden: bool,
    #[serde(default)]
    pub hidden_at_ms: Option<i64>,
    #[serde(default)]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default)]
    pub source_path: Option<String>,
    #[serde(default)]
    pub runtime_mode: Option<SessionRuntimeMode>,
    /// Live PTY terminal ID if currently active in a native Agent PTY.
    #[serde(default)]
    pub pty_terminal_id: Option<TerminalId>,
    /// Live OS process ID if currently running.
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub last_activity_at_ms: Option<i64>,
    pub context_used_tokens: u64,
    pub context_window_tokens: u64,
    pub external_session_id: Option<String>,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub context_chips: Vec<ContextChip>,
}

impl SessionSummary {
    /// Returns the effective display title: trimmed `custom_title` when non-empty,
    /// otherwise `title` when non-empty, otherwise `original_title`.
    pub fn effective_title(&self) -> &str {
        if let Some(custom) = self.custom_title.as_deref().map(str::trim)
            && !custom.is_empty()
        {
            return custom;
        }
        if !self.title.trim().is_empty() {
            return &self.title;
        }
        self.original_title.as_deref().unwrap_or(&self.title)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionEventKind {
    UserMessage {
        text: String,
        #[serde(default)]
        chips: Vec<ContextChip>,
    },
    AssistantDelta {
        text: String,
        #[serde(default)]
        is_thinking: bool,
    },
    AssistantDone {
        text: String,
        stop_reason: Option<String>,
    },
    ToolCall {
        call_id: String,
        name: String,
        input: serde_json::Value,
    },
    ToolResult {
        call_id: String,
        name: String,
        output: String,
        is_error: bool,
        exit_code: Option<i32>,
    },
    UsageUpdate {
        non_cached_input_tokens: u64,
        cache_read_tokens: u64,
        cache_write_tokens: u64,
        output_tokens: u64,
        total_tokens: u64,
        context_window_tokens: Option<u64>,
    },
    StateChanged {
        state: SessionState,
    },
    Error {
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SessionEvent {
    pub seq: u64,
    pub session_id: SessionId,
    pub timestamp_ms: i64,
    pub kind: SessionEventKind,
}
