pub mod acp;
mod acp_parse;
pub mod claude;
mod cline;
pub mod codex;
pub mod doctor;
pub mod http_sse;
pub mod pi;
pub mod pty_launch;

use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use aexus_contract::{
    ContextChip, EngineKind, HostId, HostSpec, SessionEventKind, SessionId, ThinkingEffort,
};
use anyhow::{Result, anyhow};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::discovery::resolve_binary;
use crate::process::{
    HostSpecMap, ProcessGroupHandle, kill_process_group, lookup_host_spec, new_host_spec_map,
    soft_interrupt_pg,
};
use crate::usage::{CacheReadSemantics, NormalizedUsage, RawTokenUsage};

pub use acp::{
    acp_spawn_args, extract_acp_text, parse_acp_notification, resolve_acp_model_option,
};
pub use claude::{build_claude_invocation, parse_claude_ndjson_line};
pub use codex::parse_codex_notification;
pub use http_sse::parse_http_sse_event;
pub use pi::parse_pi_message;
pub use pty_launch::{
    EngineDoctorReport, NativePtyLaunchSpec, build_native_pty_launch_spec, engine_doctor,
};

/// Parameters passed to an `EngineAdapter` when starting a turn.
#[derive(Debug, Clone)]
pub struct TurnRequest {
    pub session_id: SessionId,
    pub engine: EngineKind,
    pub external_session_id: Option<String>,
    pub host: HostId,
    pub cwd: String,
    pub prompt: String,
    pub chips: Vec<ContextChip>,
    pub model: Option<String>,
    pub effort: Option<ThinkingEffort>,
    pub execution_mode: Option<String>,
    pub binary_override: Option<String>,
}

/// Internal events emitted by an engine adapter to `SessionManager`.
#[derive(Debug, Clone)]
pub enum AdapterEvent {
    ExternalSessionId(String),
    Session(SessionEventKind),
}

/// Commands sent from `SessionManager` to a live turn driver.
#[derive(Debug)]
pub enum TurnCommand {
    /// Native mid-turn steering (supported by `pi --mode rpc`).
    Steer(String),
    /// Soft interrupt preserving `external_session_id`.
    Interrupt,
    /// Hard kill terminating the entire OS process group.
    Kill,
}

/// Control handle for an active turn.
#[derive(Clone)]
pub struct TurnHandle {
    pub supports_native_steer: bool,
    cmd_tx: mpsc::UnboundedSender<TurnCommand>,
}

impl TurnHandle {
    pub fn new(supports_native_steer: bool, cmd_tx: mpsc::UnboundedSender<TurnCommand>) -> Self {
        Self {
            supports_native_steer,
            cmd_tx,
        }
    }

    pub fn steer(&self, text: String) -> Result<()> {
        if !self.supports_native_steer {
            return Err(anyhow!("engine does not support native in-place steer"));
        }
        self.cmd_tx
            .send(TurnCommand::Steer(text))
            .map_err(|_| anyhow!("turn is no longer active"))
    }

    pub fn interrupt(&self) -> Result<()> {
        self.cmd_tx
            .send(TurnCommand::Interrupt)
            .map_err(|_| anyhow!("turn is no longer active"))
    }

    pub fn kill(&self) -> Result<()> {
        self.cmd_tx
            .send(TurnCommand::Kill)
            .map_err(|_| anyhow!("turn is no longer active"))
    }
}

/// Pluggable engine runtime trait so `SessionManager` can drive all 8 real CLIs
/// or deterministic mock adapters in unit tests.
pub trait EngineRuntime: Send + Sync {
    fn start_turn(
        &self,
        req: TurnRequest,
        event_tx: mpsc::UnboundedSender<AdapterEvent>,
    ) -> Pin<Box<dyn Future<Output = Result<TurnHandle>> + Send + '_>>;
}

/// Production multi-engine BYO-CLI runtime supporting all 8 engines natively,
/// carrying an instance-scoped `HostSpecMap` (zero global state).
#[derive(Debug, Clone)]
pub struct NativeCliRuntime {
    host_specs: HostSpecMap,
}

impl Default for NativeCliRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeCliRuntime {
    pub fn new() -> Self {
        Self {
            host_specs: new_host_spec_map(),
        }
    }

    pub fn with_host_specs(host_specs: HostSpecMap) -> Self {
        Self { host_specs }
    }

    pub fn host_specs(&self) -> &HostSpecMap {
        &self.host_specs
    }

    fn lookup_spec(&self, host: &HostId) -> Option<HostSpec> {
        if host.is_local() {
            None
        } else {
            lookup_host_spec(&self.host_specs, host)
        }
    }
}

impl EngineRuntime for NativeCliRuntime {
    fn start_turn(
        &self,
        req: TurnRequest,
        event_tx: mpsc::UnboundedSender<AdapterEvent>,
    ) -> Pin<Box<dyn Future<Output = Result<TurnHandle>> + Send + '_>> {
        let host_spec = self.lookup_spec(&req.host);
        Box::pin(async move {
            match req.engine {
                EngineKind::Claude => claude::start_claude_turn(req, host_spec, event_tx).await,
                EngineKind::Antigravity | EngineKind::Dsh => {
                    acp::start_acp_turn(req, host_spec, event_tx).await
                }
                EngineKind::Cline => cline::start_cline_turn(req, host_spec, event_tx).await,
                EngineKind::Codex => codex::start_codex_turn(req, host_spec, event_tx).await,
                EngineKind::Kilo | EngineKind::Opencode => {
                    http_sse::start_http_sse_turn(req, host_spec, event_tx).await
                }
                EngineKind::Pi => pi::start_pi_turn(req, host_spec, event_tx).await,
            }
        })
    }
}

pub(crate) fn full_access_requested(mode: Option<&str>) -> bool {
    matches!(
        mode.map(str::trim).filter(|mode| !mode.is_empty()).map(str::to_ascii_lowercase).as_deref(),
        None | Some("auto" | "yolo" | "bypass" | "bypasspermissions" | "full-access" | "danger-full-access")
    )
}

/// Formats prompt + attached context chips cleanly into a single user message string.
pub fn compose_prompt_with_chips(prompt: &str, chips: &[ContextChip]) -> String {
    if chips.is_empty() {
        return prompt.to_owned();
    }
    let mut out = String::new();
    for chip in chips {
        out.push_str(&format!(
            "<context kind=\"{:?}\" label=\"{}\">\n{}\n</context>\n\n",
            chip.kind, chip.label, chip.payload
        ));
    }
    out.push_str(prompt);
    out
}

/// Grace window between soft process-group interrupt (`SIGINT`/`SIGTERM`) and `SIGKILL` escalation.
const INTERRUPT_GRACE: Duration = Duration::from_millis(300);

pub(super) struct StderrDrain {
    tail: std::sync::Arc<std::sync::Mutex<String>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl StderrDrain {
    pub(super) async fn finish(mut self) -> String {
        if let Some(task) = self.task.take() {
            let _ = tokio::time::timeout(Duration::from_millis(150), task).await;
        }
        self.tail
            .lock()
            .map(|g| g.trim().to_owned())
            .unwrap_or_default()
    }
}

pub(super) fn spawn_stderr_drain(stderr: Option<tokio::process::ChildStderr>) -> StderrDrain {
    use tokio::io::AsyncReadExt as _;
    let tail = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let task = stderr.map(|mut se| {
        let tail_ref = std::sync::Arc::clone(&tail);
        tokio::spawn(async move {
            let mut buf = [0u8; 2048];
            while let Ok(n) = se.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let chunk = String::from_utf8_lossy(&buf[..n]);
                if let Ok(mut guard) = tail_ref.lock() {
                    guard.push_str(&chunk);
                    if guard.len() > 8192 {
                        let excess = guard.len() - 8192;
                        let mut cut = excess;
                        while cut < guard.len() && !guard.is_char_boundary(cut) {
                            cut += 1;
                        }
                        guard.drain(..cut);
                    }
                }
            }
        })
    });
    StderrDrain { tail, task }
}

/// Reliably interrupts and reaps a process-backed turn within a bounded timeout.
pub(crate) async fn interrupt_and_reap_process_group(pg: &mut ProcessGroupHandle) {
    let pgid = pg.pgid;

    let _ = soft_interrupt_pg(pgid);
    #[cfg(unix)]
    if let Ok(pgid_i32) = libc::pid_t::try_from(pgid)
        && pgid_i32 > 1
    {
        unsafe {
            let rc = libc::kill(-pgid_i32, libc::SIGTERM);
            if rc != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) {
                libc::kill(pgid_i32, libc::SIGTERM);
            }
        }
    }

    match tokio::time::timeout(INTERRUPT_GRACE, pg.child.wait()).await {
        Ok(_) => {
            #[cfg(unix)]
            if let Ok(pgid_i32) = libc::pid_t::try_from(pgid)
                && pgid_i32 > 1
            {
                unsafe {
                    libc::kill(-pgid_i32, libc::SIGKILL);
                }
            }
        }
        Err(_) => {
            let _ = kill_process_group(pgid, Duration::ZERO).await;
            let _ = pg.child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(200), pg.child.wait()).await;
        }
    }
}

pub(crate) fn resolve_engine_program(req: &TurnRequest) -> String {
    if let Some(ref bin) = req.binary_override {
        return bin.clone();
    }
    let name = req.engine.binary_name();
    if req.host.is_local()
        && let Some(path) = resolve_binary(name)
    {
        return path.to_string_lossy().into_owned();
    }
    name.to_owned()
}

pub(crate) fn extract_json_text(val: Option<&Value>) -> String {
    let Some(v) = val else {
        return String::new();
    };
    if let Some(s) = v.as_str() {
        return s.to_owned();
    }
    if let Some(obj) = v.as_object()
        && let Some(s) = obj.get("text").and_then(Value::as_str)
    {
        return s.to_owned();
    }
    if let Some(arr) = v.as_array() {
        let mut out = String::new();
        for item in arr {
            if let Some(s) = item.as_str() {
                out.push_str(s);
            } else if let Some(s) = item.get("text").and_then(Value::as_str) {
                out.push_str(s);
            }
        }
        return out;
    }
    String::new()
}

pub(crate) fn extract_generic_usage(
    usage_val: Option<&Value>,
    semantics: CacheReadSemantics,
) -> Option<NormalizedUsage> {
    extract_generic_usage_depth(usage_val, semantics, None, 0)
}

fn extract_generic_usage_depth(
    usage_val: Option<&Value>,
    semantics: CacheReadSemantics,
    outer_ctx_window: Option<u64>,
    depth: u8,
) -> Option<NormalizedUsage> {
    let u = usage_val?;
    if !u.is_object() || depth > 3 {
        return None;
    }

    let local_ctx_window = u
        .get("contextWindow")
        .or_else(|| u.get("context_window"))
        .or_else(|| u.get("modelContextWindow"))
        .or_else(|| u.get("model_context_window"))
        .and_then(Value::as_u64)
        .or(outer_ctx_window);

    for nested_key in [
        "last",
        "last_token_usage",
        "lastTokenUsage",
        "usage",
        "tokenUsage",
        "token_usage",
        "tokens",
        "usageMetadata",
        "total",
        "total_token_usage",
        "totalTokenUsage",
    ] {
        if let Some(nested) = u.get(nested_key)
            && nested.is_object()
            && let Some(extracted) =
                extract_generic_usage_depth(Some(nested), semantics, local_ctx_window, depth + 1)
        {
            return Some(extracted);
        }
    }

    let exclusive_cache_read = u
        .get("cache_read_input_tokens")
        .or_else(|| u.get("cacheReadInputTokens"))
        .or_else(|| u.get("cacheReadTokens"))
        .or_else(|| u.get("cacheRead"))
        .or_else(|| u.get("cache").and_then(|c| c.get("read")))
        .and_then(Value::as_u64);

    let inclusive_cache_read = u
        .get("cachedInputTokens")
        .or_else(|| u.get("cached_input_tokens"))
        .or_else(|| u.get("cached_tokens"))
        .or_else(|| u.get("cachedContentTokenCount"))
        .or_else(|| u.get("cached_content_token_count"))
        .or_else(|| u.get("prompt_cache_hit_tokens"))
        .or_else(|| {
            u.get("input_tokens_details")
                .or_else(|| u.get("inputTokensDetails"))
                .and_then(|d| d.get("cached_tokens").or_else(|| d.get("cachedTokens")))
        })
        .or_else(|| {
            u.get("prompt_tokens_details")
                .or_else(|| u.get("promptTokensDetails"))
                .and_then(|d| d.get("cached_tokens").or_else(|| d.get("cachedTokens")))
        })
        .and_then(Value::as_u64);

    let cache_read = exclusive_cache_read.or(inclusive_cache_read).unwrap_or(0);
    let schema_is_inclusive = exclusive_cache_read.is_none() && inclusive_cache_read.is_some();

    let cache_write = u
        .get("cache_creation_input_tokens")
        .or_else(|| u.get("cacheCreationInputTokens"))
        .or_else(|| u.get("cacheWriteTokens"))
        .or_else(|| u.get("cache_write_tokens"))
        .or_else(|| u.get("cacheWrite"))
        .or_else(|| u.get("cache").and_then(|c| c.get("write")))
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let direct_in = u
        .get("inputTokens")
        .or_else(|| u.get("input_tokens"))
        .or_else(|| u.get("input"))
        .or_else(|| u.get("promptTokens"))
        .or_else(|| u.get("prompt_tokens"))
        .or_else(|| u.get("promptTokenCount"))
        .or_else(|| u.get("prompt_token_count"))
        .and_then(Value::as_u64);

    let deepseek_miss = u.get("prompt_cache_miss_tokens").and_then(Value::as_u64);
    let raw_in = match (direct_in, deepseek_miss) {
        (Some(v), _) if v > 0 => v,
        (_, Some(miss)) => miss.saturating_add(cache_read),
        _ => 0,
    };

    let direct_out = u
        .get("outputTokens")
        .or_else(|| u.get("output_tokens"))
        .or_else(|| u.get("output"))
        .or_else(|| u.get("completionTokens"))
        .or_else(|| u.get("completion_tokens"))
        .and_then(Value::as_u64);

    let gemini_candidates = u
        .get("candidatesTokenCount")
        .or_else(|| u.get("candidates_token_count"))
        .and_then(Value::as_u64);
    let gemini_thoughts = u
        .get("thoughtsTokenCount")
        .or_else(|| u.get("thoughts_token_count"))
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let out = direct_out
        .or_else(|| gemini_candidates.map(|c| c.saturating_add(gemini_thoughts)))
        .unwrap_or(0);

    let reported_total = u
        .get("totalTokens")
        .or_else(|| u.get("total_tokens"))
        .or_else(|| u.get("totalTokenCount"))
        .or_else(|| u.get("total_token_count"))
        .and_then(Value::as_u64);

    if raw_in == 0 && out == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }

    let effective_semantics = match semantics {
        CacheReadSemantics::Auto if schema_is_inclusive => CacheReadSemantics::Inclusive,
        other => other,
    };

    Some(NormalizedUsage::normalize(
        RawTokenUsage {
            raw_input_tokens: raw_in,
            output_tokens: out,
            cache_read_tokens: cache_read,
            cache_write_tokens: cache_write,
            reported_total_tokens: reported_total,
            context_window_tokens: local_ctx_window,
        },
        effective_semantics,
    ))
}
