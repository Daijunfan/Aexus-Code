use std::future::Future;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use aexus_contract::{
    ContextChip, EngineKind, HostId, SessionEventKind, SessionId, ThinkingEffort,
};
use anyhow::{Context, Result, anyhow};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, mpsc};
use uuid::Uuid;

use crate::discovery::{
    augmented_path_env, clamp_effort_for_model, resolve_antigravity_wire_model, resolve_binary,
};
use crate::process::{
    DEFAULT_KILL_GRACE, ProcessGroupHandle, build_host_command, kill_process_group,
    soft_interrupt_pg, spawn_in_process_group,
};
use crate::usage::{CacheReadSemantics, NormalizedUsage, RawTokenUsage};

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

/// Production multi-engine BYO-CLI runtime supporting all 8 engines natively.
#[derive(Debug, Default, Clone)]
pub struct NativeCliRuntime;

impl EngineRuntime for NativeCliRuntime {
    fn start_turn(
        &self,
        req: TurnRequest,
        event_tx: mpsc::UnboundedSender<AdapterEvent>,
    ) -> Pin<Box<dyn Future<Output = Result<TurnHandle>> + Send + '_>> {
        Box::pin(async move {
            match req.engine {
                EngineKind::Claude => start_claude_turn(req, event_tx).await,
                EngineKind::Antigravity | EngineKind::Dsh | EngineKind::Cline => {
                    start_acp_turn(req, event_tx).await
                }
                EngineKind::Codex => start_codex_turn(req, event_tx).await,
                EngineKind::Kilo | EngineKind::Opencode => {
                    start_http_sse_turn(req, event_tx).await
                }
                EngineKind::Pi => start_pi_turn(req, event_tx).await,
            }
        })
    }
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

/// Reliably interrupts and reaps a process-backed turn within a bounded timeout:
/// 1. Sends `SIGINT` and `SIGTERM` to the entire process group (`-pgid`).
/// 2. Waits up to [`INTERRUPT_GRACE`] (300ms) for the child process to exit cleanly.
/// 3. If still alive, escalates to `SIGKILL` across the entire process group and reaps the child.
///    If the leader already exited, still sweeps `-pgid` with `SIGKILL` so no subshells leak.
async fn interrupt_and_reap_process_group(pg: &mut ProcessGroupHandle) {
    let pgid = pg.pgid;

    let _ = soft_interrupt_pg(pgid);
    #[cfg(unix)]
    if pgid > 0 {
        let neg_pgid = -(pgid as libc::pid_t);
        // SAFETY: send SIGTERM to the process group (falling back to single PID on EPERM).
        unsafe {
            let rc = libc::kill(neg_pgid, libc::SIGTERM);
            if rc != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) {
                libc::kill(pgid as libc::pid_t, libc::SIGTERM);
            }
        }
    }

    match tokio::time::timeout(INTERRUPT_GRACE, pg.child.wait()).await {
        Ok(_) => {
            // Leader exited cleanly; sweep any lingering descendants in `-pgid`.
            #[cfg(unix)]
            if pgid > 0 {
                // SAFETY: SIGKILL to `-pgid` sweeps any backgrounded subshells in the group.
                unsafe {
                    libc::kill(-(pgid as libc::pid_t), libc::SIGKILL);
                }
            }
        }
        Err(_) => {
            // Grace window elapsed: escalate immediately to SIGKILL for the entire process group.
            let _ = kill_process_group(pgid, Duration::ZERO).await;
            let _ = pg.child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(200), pg.child.wait()).await;
        }
    }
}

fn resolve_engine_program(req: &TurnRequest) -> String {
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

// ============================================================================
// 1. Claude Code (`claude`) Adapter
// ============================================================================

/// Builds CLI args and environment overrides for Claude Code according to spec §2.1.
pub fn build_claude_invocation(req: &TurnRequest, session_uuid: &str, is_resume: bool) -> (Vec<String>, Vec<(String, String)>) {
    let mut args = vec![
        "--print".to_owned(),
        "--verbose".to_owned(),
        "--input-format".to_owned(),
        "stream-json".to_owned(),
        "--output-format".to_owned(),
        "stream-json".to_owned(),
        "--include-partial-messages".to_owned(),
        "--permission-mode".to_owned(),
        "bypassPermissions".to_owned(),
        "--permission-prompts".to_owned(),
        "none".to_owned(),
    ];

    if let Some(ref model) = req.model
        && !model.trim().is_empty()
    {
        args.push("--model".to_owned());
        args.push(model.trim().to_owned());
    }

    let clamped = req.model.as_deref().map_or(req.effort, |m| {
        clamp_effort_for_model(EngineKind::Claude, m, req.effort, None)
    });

    let mut env_vars = Vec::new();
    if let Some(effort) = clamped {
        match effort {
            ThinkingEffort::Off => {
                env_vars.push(("MAX_THINKING_TOKENS".to_owned(), "0".to_owned()));
                env_vars.push(("CLAUDE_CODE_DISABLE_THINKING".to_owned(), "1".to_owned()));
            }
            ThinkingEffort::Low => {
                args.push("--effort".to_owned());
                args.push("low".to_owned());
                env_vars.push(("MAX_THINKING_TOKENS".to_owned(), "4096".to_owned()));
            }
            ThinkingEffort::Medium => {
                args.push("--effort".to_owned());
                args.push("medium".to_owned());
                env_vars.push(("MAX_THINKING_TOKENS".to_owned(), "10000".to_owned()));
            }
            ThinkingEffort::High => {
                args.push("--effort".to_owned());
                args.push("high".to_owned());
                env_vars.push(("MAX_THINKING_TOKENS".to_owned(), "31999".to_owned()));
            }
            ThinkingEffort::XHigh => {
                args.push("--effort".to_owned());
                args.push("high".to_owned());
                env_vars.push(("MAX_THINKING_TOKENS".to_owned(), "48000".to_owned()));
            }
            ThinkingEffort::Max => {
                args.push("--effort".to_owned());
                args.push("max".to_owned());
                env_vars.push(("MAX_THINKING_TOKENS".to_owned(), "64000".to_owned()));
            }
        }
    }

    if is_resume {
        args.push("--resume".to_owned());
    } else {
        args.push("--session-id".to_owned());
    }
    args.push(session_uuid.to_owned());

    (args, env_vars)
}

/// Parses a single NDJSON stdout line from `claude --output-format stream-json`.
pub fn parse_claude_ndjson_line(line: &str) -> Vec<AdapterEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    // Skip oversized > 64KB user echo lines to avoid UI stalls (spec §2.1)
    if trimmed.len() > 65_536 && trimmed.contains("\"type\":\"user\"") {
        return Vec::new();
    }

    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    let msg_type = val.get("type").and_then(Value::as_str).unwrap_or("");

    match msg_type {
        "system" => {
            if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                events.push(AdapterEvent::ExternalSessionId(sid.to_owned()));
            }
        }
        "stream_event" => {
            if let Some(ev) = val.get("event") {
                let ev_type = ev.get("type").and_then(Value::as_str).unwrap_or("");
                match ev_type {
                    "content_block_delta" => {
                        if let Some(delta) = ev.get("delta") {
                            let d_type = delta.get("type").and_then(Value::as_str).unwrap_or("");
                            if d_type == "text_delta"
                                && let Some(text) = delta.get("text").and_then(Value::as_str)
                                && !text.is_empty()
                            {
                                events.push(AdapterEvent::Session(
                                    SessionEventKind::AssistantDelta {
                                        text: text.to_owned(),
                                        is_thinking: false,
                                    },
                                ));
                            } else if d_type == "thinking_delta"
                                && let Some(text) = delta.get("thinking").and_then(Value::as_str)
                                && !text.is_empty()
                            {
                                events.push(AdapterEvent::Session(
                                    SessionEventKind::AssistantDelta {
                                        text: text.to_owned(),
                                        is_thinking: true,
                                    },
                                ));
                            }
                        }
                    }
                    "content_block_start" => {
                        if let Some(cb) = ev.get("content_block")
                            && cb.get("type").and_then(Value::as_str) == Some("tool_use")
                        {
                            let call_id = cb
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_owned();
                            let name = cb
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_owned();
                            let input = cb.get("input").cloned().unwrap_or(Value::Null);
                            events.push(AdapterEvent::Session(SessionEventKind::ToolCall {
                                call_id,
                                name,
                                input,
                            }));
                        }
                    }
                    _ => {}
                }
            }
        }
        "assistant" => {
            if let Some(msg) = val.get("message") {
                if let Some(usage) = extract_anthropic_usage(msg.get("usage")) {
                    events.push(AdapterEvent::Session(usage.to_event_kind()));
                }
                if let Some(contents) = msg.get("content").and_then(Value::as_array) {
                    for item in contents {
                        if item.get("type").and_then(Value::as_str) == Some("tool_use") {
                            let call_id = item
                                .get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_owned();
                            let name = item
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_owned();
                            let input = item.get("input").cloned().unwrap_or(Value::Null);
                            events.push(AdapterEvent::Session(SessionEventKind::ToolCall {
                                call_id,
                                name,
                                input,
                            }));
                        }
                    }
                }
            }
        }
        "user" => {
            if let Some(contents) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                for item in contents {
                    if item.get("type").and_then(Value::as_str) == Some("tool_result") {
                        let call_id = item
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_owned();
                        let output = extract_json_text(item.get("content"));
                        let is_error = item
                            .get("is_error")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        events.push(AdapterEvent::Session(SessionEventKind::ToolResult {
                            call_id,
                            name: String::new(),
                            output,
                            is_error,
                            exit_code: None,
                        }));
                    }
                }
            }
        }
        "result" => {
            if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                events.push(AdapterEvent::ExternalSessionId(sid.to_owned()));
            }
            if let Some(usage) = extract_anthropic_usage(val.get("usage")) {
                events.push(AdapterEvent::Session(usage.to_event_kind()));
            }
            let is_error = val
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let result_text = val
                .get("result")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if is_error {
                let err_msg = if !result_text.is_empty() {
                    result_text
                } else {
                    val.get("errors")
                        .map(|e| e.to_string())
                        .unwrap_or_else(|| "claude turn failed".to_owned())
                };
                events.push(AdapterEvent::Session(SessionEventKind::Error {
                    message: err_msg,
                }));
            } else {
                let stop_reason = val
                    .get("subtype")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: result_text,
                    stop_reason,
                }));
            }
        }
        _ => {}
    }

    events
}

fn extract_anthropic_usage(usage_val: Option<&Value>) -> Option<NormalizedUsage> {
    let u = usage_val?;
    let input = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
    let output = u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
    let cache_read = u
        .get("cache_read_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write = u
        .get("cache_creation_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if input == 0 && output == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }
    Some(NormalizedUsage::normalize(
        RawTokenUsage {
            raw_input_tokens: input,
            output_tokens: output,
            cache_read_tokens: cache_read,
            cache_write_tokens: cache_write,
            reported_total_tokens: u.get("total_tokens").and_then(Value::as_u64),
            context_window_tokens: u.get("context_window").and_then(Value::as_u64),
        },
        CacheReadSemantics::Exclusive,
    ))
}

async fn start_claude_turn(
    req: TurnRequest,
    event_tx: mpsc::UnboundedSender<AdapterEvent>,
) -> Result<TurnHandle> {
    let program = resolve_engine_program(&req);
    let is_resume = req.external_session_id.is_some();
    let session_uuid = req
        .external_session_id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let (args, env_vars) = build_claude_invocation(&req, &session_uuid, is_resume);
    let path_env = augmented_path_env();

    let mut cmd = build_host_command(
        &req.host,
        &req.cwd,
        &program,
        &args,
        &env_vars,
        Some(&path_env),
    );
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut pg = spawn_in_process_group(&mut cmd)
        .with_context(|| format!("failed to spawn claude (`{program}`)"))?;

    let mut stdin = pg.child.stdin.take().context("claude stdin missing")?;
    let stdout = pg.child.stdout.take().context("claude stdout missing")?;
    let stderr = pg.child.stderr.take();

    let full_prompt = compose_prompt_with_chips(&req.prompt, &req.chips);
    let user_line = json!({
        "type": "user",
        "session_id": session_uuid,
        "parent_tool_use_id": Value::Null,
        "message": {
            "role": "user",
            "content": full_prompt,
        }
    });
    stdin
        .write_all(format!("{user_line}\n").as_bytes())
        .await
        .context("failed to write claude prompt")?;
    stdin.flush().await.ok();
    drop(stdin);

    let _ = event_tx.send(AdapterEvent::ExternalSessionId(session_uuid));

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TurnCommand>();
    let handle = TurnHandle::new(false, cmd_tx);

    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let mut emitted_done = false;
        let mut interrupted = false;
        let mut killed = false;
        let mut accumulated_text = String::new();

        loop {
            tokio::select! {
                maybe_cmd = cmd_rx.recv() => {
                    match maybe_cmd {
                        Some(TurnCommand::Interrupt) => {
                            interrupted = true;
                            break;
                        }
                        Some(TurnCommand::Kill) => {
                            killed = true;
                            break;
                        }
                        _ => {}
                    }
                }
                line_res = lines.next_line() => {
                    match line_res {
                        Ok(Some(line)) => {
                            for ev in parse_claude_ndjson_line(&line) {
                                if let AdapterEvent::Session(SessionEventKind::AssistantDelta { ref text, is_thinking: false }) = ev {
                                    accumulated_text.push_str(text);
                                }
                                if matches!(ev, AdapterEvent::Session(SessionEventKind::AssistantDone { .. } | SessionEventKind::Error { .. })) {
                                    emitted_done = true;
                                }
                                let _ = event_tx.send(ev);
                            }
                        }
                        Ok(None) => break,
                        Err(err) => {
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                message: format!("claude stdout read error: {err}"),
                            }));
                            emitted_done = true;
                            break;
                        }
                    }
                }
            }
        }

        if interrupted {
            interrupt_and_reap_process_group(&mut pg).await;
            if !emitted_done {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: accumulated_text,
                    stop_reason: Some("cancelled".to_owned()),
                }));
            }
        } else if killed {
            let _ = pg.kill_group(DEFAULT_KILL_GRACE).await;
            if !emitted_done {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: accumulated_text,
                    stop_reason: Some("cancelled".to_owned()),
                }));
            }
        } else {
            let status = pg.child.wait().await;
            if !emitted_done {
                match status {
                    Ok(s) if s.success() => {
                        let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                            text: accumulated_text,
                            stop_reason: Some("eof".to_owned()),
                        }));
                    }
                    Ok(s) => {
                        let mut stderr_msg = String::new();
                        if let Some(mut se) = stderr {
                            let _ = se.read_to_string(&mut stderr_msg).await;
                        }
                        let msg = if stderr_msg.trim().is_empty() {
                            format!("claude exited with status {s}")
                        } else {
                            format!("claude exited with status {s}: {}", stderr_msg.trim())
                        };
                        let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                            message: msg,
                        }));
                    }
                    Err(err) => {
                        let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                            message: format!("claude wait error: {err}"),
                        }));
                    }
                }
            }
        }
    });

    Ok(handle)
}

// ============================================================================
// 2. Unified ACP Family Adapter: Antigravity (`agy`), DSH (`dsh`), Cline (`cline`)
// ============================================================================

/// Returns the ACP spawn arguments for `Antigravity`, `Dsh`, or `Cline`.
pub fn acp_spawn_args(engine: EngineKind) -> Vec<String> {
    match engine {
        EngineKind::Antigravity => vec!["acp".to_owned(), "--app_data_dir=antigravity".to_owned()],
        EngineKind::Dsh => vec!["--profile".to_owned(), "acp".to_owned()],
        EngineKind::Cline => vec!["--acp".to_owned()],
        _ => vec![],
    }
}

/// Extracts text from an ACP `agent_message_chunk` or `agent_thought_chunk` update object.
pub fn extract_acp_text(update: &Value) -> String {
    if let Some(s) = update.get("text").and_then(Value::as_str) {
        return s.to_owned();
    }
    if let Some(content) = update.get("content") {
        return extract_json_text(Some(content));
    }
    if let Some(delta) = update.get("delta").and_then(Value::as_str) {
        return delta.to_owned();
    }
    String::new()
}

/// Parses a single ACP JSON-RPC 2.0 notification/message line into `AdapterEvent`s.
pub fn parse_acp_notification(val: &Value) -> Vec<AdapterEvent> {
    let mut events = Vec::new();
    let method = val.get("method").and_then(Value::as_str).unwrap_or("");
    if method != "session/update" {
        return events;
    }

    let Some(params) = val.get("params") else {
        return events;
    };
    let Some(update) = params.get("update") else {
        return events;
    };

    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");

    match kind {
        "agent_message_chunk" => {
            let text = extract_acp_text(update);
            if !text.is_empty() {
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                    text,
                    is_thinking: false,
                }));
            }
        }
        "agent_thought_chunk" => {
            let text = extract_acp_text(update);
            if !text.is_empty() {
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                    text,
                    is_thinking: true,
                }));
            }
        }
        "tool_call" => {
            let call_id = update
                .get("toolCallId")
                .or_else(|| update.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let name = update
                .get("title")
                .or_else(|| update.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let input = update
                .get("rawInput")
                .or_else(|| update.get("input"))
                .cloned()
                .unwrap_or(Value::Null);
            events.push(AdapterEvent::Session(SessionEventKind::ToolCall {
                call_id,
                name,
                input,
            }));
        }
        "tool_call_update" => {
            let status = update
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let call_id = update
                .get("toolCallId")
                .or_else(|| update.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let name = update
                .get("title")
                .or_else(|| update.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if matches!(status.as_str(), "completed" | "failed" | "error" | "cancelled") {
                let exit_code = update
                    .get("exitCode")
                    .and_then(Value::as_i64)
                    .map(|c| c as i32);
                let is_error = update
                    .get("isError")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    || matches!(status.as_str(), "failed" | "error")
                    || exit_code.is_some_and(|c| c != 0);
                let output = extract_json_text(update.get("content").or_else(|| update.get("rawOutput")));
                events.push(AdapterEvent::Session(SessionEventKind::ToolResult {
                    call_id,
                    name,
                    output,
                    is_error,
                    exit_code,
                }));
            }
        }
        "usage_update" | "turn_usage" => {
            if let Some(usage) = extract_generic_usage(update.get("usage").or(Some(update)), CacheReadSemantics::Auto) {
                events.push(AdapterEvent::Session(usage.to_event_kind()));
            }
        }
        _ => {}
    }

    events
}

async fn start_acp_turn(
    req: TurnRequest,
    event_tx: mpsc::UnboundedSender<AdapterEvent>,
) -> Result<TurnHandle> {
    let program = resolve_engine_program(&req);
    let args = acp_spawn_args(req.engine);
    let path_env = augmented_path_env();

    let mut cmd = build_host_command(&req.host, &req.cwd, &program, &args, &[], Some(&path_env));
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut pg = spawn_in_process_group(&mut cmd)
        .with_context(|| format!("failed to spawn ACP engine `{program}`"))?;

    let stdin = Arc::new(Mutex::new(
        pg.child.stdin.take().context("ACP stdin missing")?,
    ));
    let stdout = pg.child.stdout.take().context("ACP stdout missing")?;

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TurnCommand>();
    let handle = TurnHandle::new(false, cmd_tx);

    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let next_id = AtomicU64::new(1);

        let write_rpc = |stdin: &Arc<Mutex<tokio::process::ChildStdin>>, payload: Value| {
            let stdin = Arc::clone(stdin);
            async move {
                let mut guard = stdin.lock().await;
                let bytes = format!("{payload}\n");
                guard.write_all(bytes.as_bytes()).await?;
                guard.flush().await
            }
        };

        // Step 1: initialize
        let init_id = next_id.fetch_add(1, Ordering::SeqCst);
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": init_id,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": {}
            }
        });
        if let Err(err) = write_rpc(&stdin, init_req).await {
            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                message: format!("ACP initialize write failed: {err}"),
            }));
            drop(stdin);
            interrupt_and_reap_process_group(&mut pg).await;
            return;
        }

        // State machine: 0=wait_init, 1=wait_session, 2=wait_prompt
        let mut stage: u8 = 0;
        let mut active_session_id: Option<String> = req.external_session_id.clone();
        let mut pending_session_req_id: Option<u64> = None;
        let mut pending_prompt_req_id: Option<u64> = None;
        let mut accumulated_text = String::new();
        let mut emitted_done = false;
        let mut killed = false;

        loop {
            tokio::select! {
                maybe_cmd = cmd_rx.recv() => {
                    match maybe_cmd {
                        Some(TurnCommand::Interrupt) => {
                            if let Some(ref sid) = active_session_id {
                                let cancel = json!({
                                    "jsonrpc": "2.0",
                                    "method": "session/cancel",
                                    "params": { "sessionId": sid }
                                });
                                let _ = tokio::time::timeout(
                                    Duration::from_millis(50),
                                    write_rpc(&stdin, cancel),
                                ).await;
                            }
                            break;
                        }
                        Some(TurnCommand::Kill) => {
                            killed = true;
                            break;
                        }
                        _ => {}
                    }
                }
                line_res = lines.next_line() => {
                    let Ok(Some(line)) = line_res else {
                        break;
                    };
                    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
                        continue;
                    };

                    // Auto-approve server permission requests in autonomous mode
                    if let Some(method) = val.get("method").and_then(Value::as_str) {
                        if method == "session/request_permission"
                            && let Some(req_id) = val.get("id")
                        {
                            let option_id = select_acp_allow_option(val.get("params"));
                            let reply = json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": {
                                    "outcome": {
                                        "outcome": "selected",
                                        "optionId": option_id
                                    }
                                }
                            });
                            let _ = write_rpc(&stdin, reply).await;
                            continue;
                        }
                        for ev in parse_acp_notification(&val) {
                            if let AdapterEvent::Session(SessionEventKind::AssistantDelta { ref text, is_thinking: false }) = ev {
                                accumulated_text.push_str(text);
                            }
                            let _ = event_tx.send(ev);
                        }
                        continue;
                    }

                    let resp_id = val.get("id").and_then(Value::as_u64);
                    if stage == 0 && resp_id == Some(init_id) {
                        let req_id = next_id.fetch_add(1, Ordering::SeqCst);
                        pending_session_req_id = Some(req_id);
                        stage = 1;
                        let session_rpc = if let Some(ref sid) = active_session_id {
                            json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "method": "session/load",
                                "params": {
                                    "sessionId": sid,
                                    "cwd": req.cwd,
                                    "mcpServers": []
                                }
                            })
                        } else {
                            json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "method": "session/new",
                                "params": {
                                    "cwd": req.cwd,
                                    "mcpServers": []
                                }
                            })
                        };
                        let _ = write_rpc(&stdin, session_rpc).await;
                    } else if stage == 1 && resp_id == pending_session_req_id {
                        if val.get("error").is_some() && active_session_id.is_some() {
                            // Fallback to session/new if session/load failed
                            active_session_id = None;
                            let req_id = next_id.fetch_add(1, Ordering::SeqCst);
                            pending_session_req_id = Some(req_id);
                            let new_rpc = json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "method": "session/new",
                                "params": { "cwd": req.cwd, "mcpServers": [] }
                            });
                            let _ = write_rpc(&stdin, new_rpc).await;
                            continue;
                        }
                        let sid = val
                            .get("result")
                            .and_then(|r| r.get("sessionId"))
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .or_else(|| active_session_id.clone())
                            .unwrap_or_else(|| Uuid::new_v4().to_string());
                        active_session_id = Some(sid.clone());
                        let _ = event_tx.send(AdapterEvent::ExternalSessionId(sid.clone()));

                        // Configure model & thinking effort
                        if let Some(ref model) = req.model {
                            let wire_model = if req.engine == EngineKind::Antigravity {
                                resolve_antigravity_wire_model(model, req.effort, None)
                            } else {
                                model.clone()
                            };
                            let cfg_id = next_id.fetch_add(1, Ordering::SeqCst);
                            let cfg_rpc = json!({
                                "jsonrpc": "2.0",
                                "id": cfg_id,
                                "method": "session/set_config_option",
                                "params": {
                                    "sessionId": sid,
                                    "configId": "model",
                                    "value": wire_model
                                }
                            });
                            let _ = write_rpc(&stdin, cfg_rpc).await;
                        }
                        if req.engine != EngineKind::Antigravity
                            && let Some(effort) = req.effort
                        {
                            let cfg_id = next_id.fetch_add(1, Ordering::SeqCst);
                            let cfg_rpc = json!({
                                "jsonrpc": "2.0",
                                "id": cfg_id,
                                "method": "session/set_config_option",
                                "params": {
                                    "sessionId": sid,
                                    "configId": "thought_level",
                                    "value": effort.as_str()
                                }
                            });
                            let _ = write_rpc(&stdin, cfg_rpc).await;
                        }

                        // Send session/prompt
                        let prompt_id = next_id.fetch_add(1, Ordering::SeqCst);
                        pending_prompt_req_id = Some(prompt_id);
                        stage = 2;
                        let full_prompt = compose_prompt_with_chips(&req.prompt, &req.chips);
                        let prompt_rpc = json!({
                            "jsonrpc": "2.0",
                            "id": prompt_id,
                            "method": "session/prompt",
                            "params": {
                                "sessionId": sid,
                                "prompt": [{ "type": "text", "text": full_prompt }]
                            }
                        });
                        let _ = write_rpc(&stdin, prompt_rpc).await;
                    } else if stage == 2 && resp_id == pending_prompt_req_id {
                        if let Some(err) = val.get("error") {
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                message: err.to_string(),
                            }));
                        } else {
                            if let Some(usage) = extract_generic_usage(
                                val.get("result").and_then(|r| r.get("usage")),
                                CacheReadSemantics::Auto,
                            ) {
                                let _ = event_tx.send(AdapterEvent::Session(usage.to_event_kind()));
                            }
                            let stop_reason = val
                                .get("result")
                                .and_then(|r| r.get("stopReason"))
                                .and_then(Value::as_str)
                                .map(str::to_owned);
                            let _ = event_tx.send(AdapterEvent::Session(
                                SessionEventKind::AssistantDone {
                                    text: accumulated_text.clone(),
                                    stop_reason,
                                },
                            ));
                        }
                        emitted_done = true;
                        break;
                    }
                }
            }
        }

        if killed {
            let _ = pg.kill_group(DEFAULT_KILL_GRACE).await;
        } else {
            interrupt_and_reap_process_group(&mut pg).await;
        }
        if !emitted_done {
            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                text: accumulated_text,
                stop_reason: Some("cancelled".to_owned()),
            }));
        }
    });

    Ok(handle)
}

fn select_acp_allow_option(params: Option<&Value>) -> String {
    if let Some(options) = params
        .and_then(|p| p.get("options"))
        .and_then(Value::as_array)
    {
        for preferred in ["allow_always", "allow_once", "allow"] {
            if let Some(opt) = options.iter().find(|o| {
                o.get("kind").and_then(Value::as_str) == Some(preferred)
                    || o.get("optionId").and_then(Value::as_str) == Some(preferred)
            }) && let Some(id) = opt.get("optionId").and_then(Value::as_str)
            {
                return id.to_owned();
            }
        }
        if let Some(first_id) = options
            .first()
            .and_then(|o| o.get("optionId"))
            .and_then(Value::as_str)
        {
            return first_id.to_owned();
        }
    }
    "allow_always".to_owned()
}

// ============================================================================
// 3. OpenAI Codex (`codex app-server`) Adapter
// ============================================================================

/// Parses a single JSON-RPC 2.0 notification from `codex app-server`.
pub fn parse_codex_notification(val: &Value) -> Vec<AdapterEvent> {
    let mut events = Vec::new();
    let method = val.get("method").and_then(Value::as_str).unwrap_or("");
    let params = val.get("params");

    match method {
        "thread/started" => {
            if let Some(tid) = params
                .and_then(|p| p.get("thread"))
                .and_then(|t| t.get("id"))
                .or_else(|| params.and_then(|p| p.get("threadId")))
                .and_then(Value::as_str)
            {
                events.push(AdapterEvent::ExternalSessionId(tid.to_owned()));
            }
        }
        "item/agentMessage/delta" => {
            if let Some(delta) = params.and_then(|p| p.get("delta")).and_then(Value::as_str)
                && !delta.is_empty()
            {
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                    text: delta.to_owned(),
                    is_thinking: false,
                }));
            }
        }
        "item/reasoning/delta" => {
            if let Some(delta) = params.and_then(|p| p.get("delta")).and_then(Value::as_str)
                && !delta.is_empty()
            {
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                    text: delta.to_owned(),
                    is_thinking: true,
                }));
            }
        }
        "item/started" => {
            if let Some(item) = params.and_then(|p| p.get("item")) {
                let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
                if matches!(itype, "commandExecution" | "fileChange" | "mcpToolCall") {
                    let call_id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_owned();
                    let name = item
                        .get("tool")
                        .or_else(|| item.get("command"))
                        .and_then(Value::as_str)
                        .unwrap_or(itype)
                        .to_owned();
                    events.push(AdapterEvent::Session(SessionEventKind::ToolCall {
                        call_id,
                        name,
                        input: item.clone(),
                    }));
                }
            }
        }
        "item/completed" => {
            if let Some(item) = params.and_then(|p| p.get("item")) {
                let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
                if matches!(itype, "commandExecution" | "fileChange" | "mcpToolCall") {
                    let call_id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_owned();
                    let name = item
                        .get("tool")
                        .and_then(Value::as_str)
                        .unwrap_or(itype)
                        .to_owned();
                    let exit_code = item
                        .get("exitCode")
                        .and_then(Value::as_i64)
                        .map(|c| c as i32);
                    let is_error = item
                        .get("isError")
                        .and_then(Value::as_bool)
                        .unwrap_or(false)
                        || item.get("status").and_then(Value::as_str) == Some("failed")
                        || exit_code.is_some_and(|c| c != 0);
                    let output = extract_json_text(
                        item.get("aggregatedOutput")
                            .or_else(|| item.get("output"))
                            .or_else(|| item.get("result")),
                    );
                    events.push(AdapterEvent::Session(SessionEventKind::ToolResult {
                        call_id,
                        name,
                        output,
                        is_error,
                        exit_code,
                    }));
                }
            }
        }
        "thread/tokenUsage/updated" => {
            // Codex `inputTokens` INCLUDES `cachedInputTokens` -> Inclusive semantics!
            if let Some(usage) = extract_generic_usage(
                params.and_then(|p| p.get("tokenUsage")),
                CacheReadSemantics::Inclusive,
            ) {
                events.push(AdapterEvent::Session(usage.to_event_kind()));
            }
        }
        "turn/completed" => {
            if let Some(turn) = params.and_then(|p| p.get("turn")) {
                if let Some(usage) =
                    extract_generic_usage(turn.get("usage"), CacheReadSemantics::Inclusive)
                {
                    events.push(AdapterEvent::Session(usage.to_event_kind()));
                }
                if let Some(err) = turn.get("error").filter(|e| !e.is_null()) {
                    events.push(AdapterEvent::Session(SessionEventKind::Error {
                        message: err.to_string(),
                    }));
                } else {
                    let status = turn
                        .get("status")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    events.push(AdapterEvent::Session(SessionEventKind::AssistantDone {
                        text: String::new(),
                        stop_reason: status,
                    }));
                }
            }
        }
        _ => {}
    }

    events
}

async fn start_codex_turn(
    req: TurnRequest,
    event_tx: mpsc::UnboundedSender<AdapterEvent>,
) -> Result<TurnHandle> {
    let program = resolve_engine_program(&req);
    let args = vec!["app-server".to_owned()];
    let path_env = augmented_path_env();

    let mut cmd = build_host_command(&req.host, &req.cwd, &program, &args, &[], Some(&path_env));
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut pg = spawn_in_process_group(&mut cmd)
        .with_context(|| format!("failed to spawn codex (`{program}`)"))?;

    let stdin = Arc::new(Mutex::new(
        pg.child.stdin.take().context("codex stdin missing")?,
    ));
    let stdout = pg.child.stdout.take().context("codex stdout missing")?;

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TurnCommand>();
    let handle = TurnHandle::new(false, cmd_tx);

    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let next_id = AtomicU64::new(1);

        let write_rpc = |stdin: &Arc<Mutex<tokio::process::ChildStdin>>, payload: Value| {
            let stdin = Arc::clone(stdin);
            async move {
                let mut guard = stdin.lock().await;
                guard
                    .write_all(format!("{payload}\n").as_bytes())
                    .await?;
                guard.flush().await
            }
        };

        let init_id = next_id.fetch_add(1, Ordering::SeqCst);
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": init_id,
            "method": "initialize",
            "params": {
                "clientInfo": {
                    "name": "aexus-code",
                    "title": "Aexus Code",
                    "version": "2.0.0"
                },
                "capabilities": { "experimentalApi": true }
            }
        });
        if write_rpc(&stdin, init_req).await.is_err() {
            drop(stdin);
            interrupt_and_reap_process_group(&mut pg).await;
            return;
        }

        let mut stage: u8 = 0;
        let mut thread_id: Option<String> = req.external_session_id.clone();
        let mut pending_thread_req_id: Option<u64> = None;
        let mut accumulated_text = String::new();
        let mut emitted_done = false;
        let mut killed = false;

        loop {
            tokio::select! {
                maybe_cmd = cmd_rx.recv() => {
                    match maybe_cmd {
                        Some(TurnCommand::Interrupt) => {
                            if let Some(ref tid) = thread_id {
                                let intr_id = next_id.fetch_add(1, Ordering::SeqCst);
                                let _ = tokio::time::timeout(
                                    Duration::from_millis(50),
                                    write_rpc(&stdin, json!({
                                        "jsonrpc": "2.0",
                                        "id": intr_id,
                                        "method": "turn/interrupt",
                                        "params": { "threadId": tid }
                                    })),
                                ).await;
                            }
                            break;
                        }
                        Some(TurnCommand::Kill) => {
                            killed = true;
                            break;
                        }
                        _ => {}
                    }
                }
                line_res = lines.next_line() => {
                    let Ok(Some(line)) = line_res else {
                        break;
                    };
                    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
                        continue;
                    };

                    if let Some(method) = val.get("method").and_then(Value::as_str) {
                        // Auto-approve server approval requests when autonomous
                        if matches!(
                            method,
                            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval"
                        ) && let Some(req_id) = val.get("id")
                        {
                            let _ = write_rpc(&stdin, json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": { "decision": "accept" }
                            })).await;
                            continue;
                        }
                        for ev in parse_codex_notification(&val) {
                            if let AdapterEvent::Session(SessionEventKind::AssistantDelta { ref text, is_thinking: false }) = ev {
                                accumulated_text.push_str(text);
                            }
                            if let AdapterEvent::Session(SessionEventKind::AssistantDone { stop_reason, .. }) = ev {
                                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                                    text: accumulated_text.clone(),
                                    stop_reason,
                                }));
                                emitted_done = true;
                                break;
                            }
                            if matches!(ev, AdapterEvent::Session(SessionEventKind::Error { .. })) {
                                emitted_done = true;
                            }
                            let _ = event_tx.send(ev);
                        }
                        if emitted_done {
                            break;
                        }
                        continue;
                    }

                    let resp_id = val.get("id").and_then(Value::as_u64);
                    if stage == 0 && resp_id == Some(init_id) {
                        let _ = write_rpc(&stdin, json!({"jsonrpc":"2.0","method":"initialized"})).await;
                        let tid_req = next_id.fetch_add(1, Ordering::SeqCst);
                        pending_thread_req_id = Some(tid_req);
                        stage = 1;
                        let method = if thread_id.is_some() { "thread/resume" } else { "thread/start" };
                        let mut params = json!({
                            "cwd": req.cwd,
                            "approvalPolicy": "never",
                            "sandbox": "danger-full-access"
                        });
                        if let Some(ref tid) = thread_id {
                            params["threadId"] = json!(tid);
                        }
                        if let Some(ref m) = req.model {
                            params["model"] = json!(m);
                        }
                        let _ = write_rpc(&stdin, json!({
                            "jsonrpc": "2.0",
                            "id": tid_req,
                            "method": method,
                            "params": params
                        })).await;
                    } else if stage == 1 && resp_id == pending_thread_req_id {
                        let tid = val
                            .get("result")
                            .and_then(|r| r.get("thread").and_then(|t| t.get("id")).or_else(|| r.get("threadId")))
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .or_else(|| thread_id.clone())
                            .unwrap_or_else(|| Uuid::new_v4().to_string());
                        thread_id = Some(tid.clone());
                        let _ = event_tx.send(AdapterEvent::ExternalSessionId(tid.clone()));
                        stage = 2;

                        let full_prompt = compose_prompt_with_chips(&req.prompt, &req.chips);
                        let mut params = json!({
                            "threadId": tid,
                            "input": [{ "type": "text", "text": full_prompt, "text_elements": [] }],
                            "approvalPolicy": "never",
                            "sandbox": "danger-full-access"
                        });
                        if let Some(ref m) = req.model {
                            params["model"] = json!(m);
                        }
                        if let Some(e) = req.effort {
                            params["effort"] = json!(e.as_str());
                        }
                        let turn_id = next_id.fetch_add(1, Ordering::SeqCst);
                        let _ = write_rpc(&stdin, json!({
                            "jsonrpc": "2.0",
                            "id": turn_id,
                            "method": "turn/start",
                            "params": params
                        })).await;
                    }
                }
            }
        }

        if killed {
            let _ = pg.kill_group(DEFAULT_KILL_GRACE).await;
        } else {
            interrupt_and_reap_process_group(&mut pg).await;
        }
        if !emitted_done {
            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                text: accumulated_text,
                stop_reason: Some("cancelled".to_owned()),
            }));
        }
    });

    Ok(handle)
}

// ============================================================================
// 4. Kilo & OpenCode (`serve --hostname 127.0.0.1 --port 0`) HTTP+SSE Adapter
// ============================================================================

/// Parses a single SSE JSON payload from `kilo serve` or `opencode serve`.
pub fn parse_http_sse_event(engine: EngineKind, json_str: &str) -> Vec<AdapterEvent> {
    let Ok(val) = serde_json::from_str::<Value>(json_str.trim()) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    let props = val.get("properties").unwrap_or(&val);

    match ev_type {
        "message.part.delta" => {
            if let Some(delta) = props.get("delta").and_then(Value::as_str)
                && !delta.is_empty()
            {
                let is_thinking = props.get("field").and_then(Value::as_str) == Some("reasoning");
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                    text: delta.to_owned(),
                    is_thinking,
                }));
            }
        }
        "message.part.updated" => {
            if let Some(part) = props.get("part") {
                let ptype = part.get("type").and_then(Value::as_str).unwrap_or("");
                if ptype == "tool" {
                    let call_id = part
                        .get("callID")
                        .or_else(|| part.get("id"))
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_owned();
                    let name = part
                        .get("tool")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_owned();
                    let state = part.get("state");
                    let status = state
                        .and_then(|s| s.get("status"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    if status == "running" || status == "pending" {
                        events.push(AdapterEvent::Session(SessionEventKind::ToolCall {
                            call_id,
                            name,
                            input: state
                                .and_then(|s| s.get("input"))
                                .cloned()
                                .unwrap_or(Value::Null),
                        }));
                    } else if matches!(status, "completed" | "error") {
                        events.push(AdapterEvent::Session(SessionEventKind::ToolResult {
                            call_id,
                            name,
                            output: extract_json_text(
                                state.and_then(|s| s.get("output").or_else(|| s.get("error"))),
                            ),
                            is_error: status == "error",
                            exit_code: None,
                        }));
                    }
                }
            }
        }
        "message.updated" => {
            if let Some(info) = props.get("info") {
                let semantics = if engine == EngineKind::Kilo {
                    CacheReadSemantics::Exclusive
                } else {
                    CacheReadSemantics::Auto
                };
                if let Some(usage) = extract_generic_usage(info.get("tokens"), semantics) {
                    events.push(AdapterEvent::Session(usage.to_event_kind()));
                }
                if let Some(err) = info.get("error").filter(|e| !e.is_null()) {
                    events.push(AdapterEvent::Session(SessionEventKind::Error {
                        message: err.to_string(),
                    }));
                }
            }
        }
        "session.idle" => {
            events.push(AdapterEvent::Session(SessionEventKind::AssistantDone {
                text: String::new(),
                stop_reason: Some("idle".to_owned()),
            }));
        }
        "session.error" => {
            let msg = props
                .get("error")
                .map(Value::to_string)
                .unwrap_or_else(|| "session error".to_owned());
            events.push(AdapterEvent::Session(SessionEventKind::Error {
                message: msg,
            }));
        }
        _ => {}
    }

    events
}

async fn start_http_sse_turn(
    req: TurnRequest,
    event_tx: mpsc::UnboundedSender<AdapterEvent>,
) -> Result<TurnHandle> {
    let program = resolve_engine_program(&req);
    let args = vec![
        "serve".to_owned(),
        "--hostname".to_owned(),
        "127.0.0.1".to_owned(),
        "--port".to_owned(),
        "0".to_owned(),
    ];
    let password = Uuid::new_v4().to_string();
    let pw_env_key = if req.engine == EngineKind::Kilo {
        "KILO_SERVER_PASSWORD"
    } else {
        "OPENCODE_SERVER_PASSWORD"
    };
    let env_vars = vec![(pw_env_key.to_owned(), password.clone())];
    let path_env = augmented_path_env();

    let mut cmd = build_host_command(
        &req.host,
        &req.cwd,
        &program,
        &args,
        &env_vars,
        Some(&path_env),
    );
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut pg = spawn_in_process_group(&mut cmd)
        .with_context(|| format!("failed to spawn {} serve", req.engine))?;
    let pgid = pg.pgid;

    let stdout = pg.child.stdout.take().context("serve stdout missing")?;
    let auth_header = format!("Basic {}", base64_encode(format!("aexus:{password}").as_bytes()));

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TurnCommand>();
    let handle = TurnHandle::new(false, cmd_tx);

    tokio::spawn(async move {
        // Wait up to 8s for `http://127.0.0.1:<port>` on stdout
        let mut lines = BufReader::new(stdout).lines();
        let port = match tokio::time::timeout(Duration::from_secs(8), async {
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(p) = extract_loopback_port(&line) {
                    return Some(p);
                }
            }
            None
        })
        .await
        {
            Ok(Some(p)) => p,
            _ => {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                    message: format!("{} serve did not report a listening port", req.engine),
                }));
                let _ = kill_process_group(pgid, Duration::from_millis(200)).await;
                return;
            }
        };

        let dir_q = percent_encode_query(&req.cwd);

        // Create or reuse session
        let session_id = if let Some(existing) = req.external_session_id.clone() {
            existing
        } else {
            match http_json_request(
                port,
                "POST",
                &format!("/session?directory={dir_q}"),
                &auth_header,
                Some(&json!({})),
            )
            .await
            {
                Ok(v) => v
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned(),
                Err(err) => {
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                        message: format!("failed to create {} session: {err}", req.engine),
                    }));
                    let _ = kill_process_group(pgid, Duration::from_millis(200)).await;
                    return;
                }
            }
        };
        if !session_id.is_empty() {
            let _ = event_tx.send(AdapterEvent::ExternalSessionId(session_id.clone()));
        }

        // Open SSE stream
        let sse_stream = match TcpStream::connect(("127.0.0.1", port)).await {
            Ok(mut s) => {
                let req_str = format!(
                    "GET /event?directory={dir_q} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {auth_header}\r\nAccept: text/event-stream\r\nConnection: keep-alive\r\n\r\n"
                );
                if s.write_all(req_str.as_bytes()).await.is_err() {
                    let _ = kill_process_group(pgid, Duration::from_millis(200)).await;
                    return;
                }
                s
            }
            Err(err) => {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                    message: format!("SSE connect failed: {err}"),
                }));
                let _ = kill_process_group(pgid, Duration::from_millis(200)).await;
                return;
            }
        };

        // Fire prompt_async
        let full_prompt = compose_prompt_with_chips(&req.prompt, &req.chips);
        let mut body = json!({
            "parts": [{ "type": "text", "text": full_prompt }]
        });
        if let Some(ref m) = req.model
            && let Some((prov, mid)) = m.split_once('/')
        {
            body["model"] = json!({ "providerID": prov, "modelID": mid });
        }
        if let Some(effort) = req.effort {
            body["variant"] = json!(effort.as_str());
        }
        if let Err(err) = http_json_request(
            port,
            "POST",
            &format!("/session/{session_id}/prompt_async?directory={dir_q}"),
            &auth_header,
            Some(&body),
        )
        .await
        {
            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                message: format!("prompt_async failed: {err}"),
            }));
            let _ = kill_process_group(pgid, Duration::from_millis(200)).await;
            return;
        }

        let mut sse_lines = BufReader::new(sse_stream).lines();
        let mut accumulated_text = String::new();
        let mut emitted_done = false;
        let mut killed = false;

        loop {
            tokio::select! {
                maybe_cmd = cmd_rx.recv() => {
                    match maybe_cmd {
                        Some(TurnCommand::Interrupt) => {
                            let _ = tokio::time::timeout(
                                Duration::from_millis(100),
                                http_json_request(
                                    port,
                                    "POST",
                                    &format!("/session/{session_id}/abort?directory={dir_q}"),
                                    &auth_header,
                                    Some(&json!({})),
                                ),
                            ).await;
                            break;
                        }
                        Some(TurnCommand::Kill) => {
                            killed = true;
                            break;
                        }
                        _ => {}
                    }
                }
                line_res = sse_lines.next_line() => {
                    let Ok(Some(line)) = line_res else {
                        break;
                    };
                    if let Some(data) = line.strip_prefix("data:") {
                        let data = data.trim();
                        if data.is_empty() {
                            continue;
                        }
                        // Auto-approve permission.asked
                        if let Ok(v) = serde_json::from_str::<Value>(data)
                            && v.get("type").and_then(Value::as_str) == Some("permission.asked")
                            && let Some(perm_id) = v.get("properties").and_then(|p| p.get("id")).and_then(Value::as_str)
                        {
                            let _ = http_json_request(
                                port,
                                "POST",
                                &format!("/permission/{perm_id}/reply?directory={dir_q}"),
                                &auth_header,
                                Some(&json!({ "reply": "always" })),
                            ).await;
                            continue;
                        }

                        for ev in parse_http_sse_event(req.engine, data) {
                            if let AdapterEvent::Session(SessionEventKind::AssistantDelta { ref text, is_thinking: false }) = ev {
                                accumulated_text.push_str(text);
                            }
                            if let AdapterEvent::Session(SessionEventKind::AssistantDone { stop_reason, .. }) = ev {
                                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                                    text: accumulated_text.clone(),
                                    stop_reason,
                                }));
                                emitted_done = true;
                                break;
                            }
                            if matches!(ev, AdapterEvent::Session(SessionEventKind::Error { .. })) {
                                emitted_done = true;
                            }
                            let _ = event_tx.send(ev);
                        }
                        if emitted_done {
                            break;
                        }
                    }
                }
            }
        }

        if killed {
            let _ = pg.kill_group(DEFAULT_KILL_GRACE).await;
        } else {
            interrupt_and_reap_process_group(&mut pg).await;
        }
        if !emitted_done {
            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                text: accumulated_text,
                stop_reason: Some("cancelled".to_owned()),
            }));
        }
    });

    Ok(handle)
}

// ============================================================================
// 5. Pi (`pi --mode rpc`) Adapter with Native In-Place `steer`
// ============================================================================

/// Parses a single NDJSON line from `pi --mode rpc`.
pub fn parse_pi_message(line: &str) -> Vec<AdapterEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    let msg_type = val.get("type").and_then(Value::as_str).unwrap_or("");

    match msg_type {
        "message_update" => {
            if let Some(ev) = val.get("assistantMessageEvent") {
                let etype = ev.get("type").and_then(Value::as_str).unwrap_or("");
                match etype {
                    "text_delta" => {
                        if let Some(delta) = ev.get("delta").and_then(Value::as_str)
                            && !delta.is_empty()
                        {
                            events.push(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                                text: delta.to_owned(),
                                is_thinking: false,
                            }));
                        }
                    }
                    "thinking_delta" => {
                        if let Some(delta) = ev.get("delta").and_then(Value::as_str)
                            && !delta.is_empty()
                        {
                            events.push(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                                text: delta.to_owned(),
                                is_thinking: true,
                            }));
                        }
                    }
                    "toolcall_start" => {
                        let name = ev
                            .get("toolName")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_owned();
                        let call_id = ev
                            .get("toolCallId")
                            .and_then(Value::as_str)
                            .unwrap_or(&name)
                            .to_owned();
                        events.push(AdapterEvent::Session(SessionEventKind::ToolCall {
                            call_id,
                            name,
                            input: Value::Null,
                        }));
                    }
                    _ => {}
                }
            }
        }
        "tool_execution_start" => {
            let name = val
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let call_id = val
                .get("toolCallId")
                .and_then(Value::as_str)
                .unwrap_or(&name)
                .to_owned();
            let input = val.get("args").cloned().unwrap_or(Value::Null);
            events.push(AdapterEvent::Session(SessionEventKind::ToolCall {
                call_id,
                name,
                input,
            }));
        }
        "tool_execution_end" => {
            let name = val
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let call_id = val
                .get("toolCallId")
                .and_then(Value::as_str)
                .unwrap_or(&name)
                .to_owned();
            let exit_code = val
                .get("exitCode")
                .and_then(Value::as_i64)
                .map(|c| c as i32);
            let is_error = val
                .get("isError")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || exit_code.is_some_and(|c| c != 0);
            let output = extract_json_text(val.get("output").or_else(|| val.get("result")));
            events.push(AdapterEvent::Session(SessionEventKind::ToolResult {
                call_id,
                name,
                output,
                is_error,
                exit_code,
            }));
        }
        "turn_end" | "agent_end" => {
            if let Some(msg) = val.get("message") {
                if let Some(usage) =
                    extract_generic_usage(msg.get("usage"), CacheReadSemantics::Auto)
                {
                    events.push(AdapterEvent::Session(usage.to_event_kind()));
                }
                if let Some(err) = msg.get("errorMessage").and_then(Value::as_str)
                    && !err.is_empty()
                {
                    events.push(AdapterEvent::Session(SessionEventKind::Error {
                        message: err.to_owned(),
                    }));
                    return events;
                }
                let stop_reason = msg
                    .get("stopReason")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: String::new(),
                    stop_reason,
                }));
            } else if msg_type == "agent_end" {
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: String::new(),
                    stop_reason: Some("end".to_owned()),
                }));
            }
        }
        _ => {}
    }

    events
}

async fn start_pi_turn(
    req: TurnRequest,
    event_tx: mpsc::UnboundedSender<AdapterEvent>,
) -> Result<TurnHandle> {
    let program = resolve_engine_program(&req);
    let mut args = vec!["--mode".to_owned(), "rpc".to_owned()];
    if let Some(ref sid) = req.external_session_id {
        args.push("--session".to_owned());
        args.push(sid.clone());
    }
    if let Some(ref model) = req.model {
        args.push("--model".to_owned());
        args.push(model.clone());
    }
    if let Some(effort) = req.effort {
        args.push("--thinking".to_owned());
        args.push(effort.as_str().to_owned());
    }
    let path_env = augmented_path_env();

    let mut cmd = build_host_command(&req.host, &req.cwd, &program, &args, &[], Some(&path_env));
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut pg = spawn_in_process_group(&mut cmd)
        .with_context(|| format!("failed to spawn pi (`{program}`)"))?;

    let stdin = Arc::new(Mutex::new(
        pg.child.stdin.take().context("pi stdin missing")?,
    ));
    let stdout = pg.child.stdout.take().context("pi stdout missing")?;

    // Pi supports native in-place `steer`!
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TurnCommand>();
    let handle = TurnHandle::new(true, cmd_tx);

    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let rpc_seq = AtomicU64::new(1);

        let write_pi = |stdin: &Arc<Mutex<tokio::process::ChildStdin>>, payload: Value| {
            let stdin = Arc::clone(stdin);
            async move {
                let mut guard = stdin.lock().await;
                guard
                    .write_all(format!("{payload}\n").as_bytes())
                    .await?;
                guard.flush().await
            }
        };

        let full_prompt = compose_prompt_with_chips(&req.prompt, &req.chips);
        let id = format!("rpc-{}", rpc_seq.fetch_add(1, Ordering::SeqCst));
        if write_pi(
            &stdin,
            json!({
                "id": id,
                "type": "prompt",
                "message": full_prompt
            }),
        )
        .await
        .is_err()
        {
            drop(stdin);
            interrupt_and_reap_process_group(&mut pg).await;
            return;
        }

        let mut accumulated_text = String::new();
        let mut emitted_done = false;
        let mut killed = false;

        loop {
            tokio::select! {
                maybe_cmd = cmd_rx.recv() => {
                    match maybe_cmd {
                        Some(TurnCommand::Steer(steer_text)) => {
                            let id = format!("rpc-{}", rpc_seq.fetch_add(1, Ordering::SeqCst));
                            let _ = write_pi(&stdin, json!({
                                "id": id,
                                "type": "steer",
                                "message": steer_text
                            })).await;
                        }
                        Some(TurnCommand::Interrupt) => {
                            let id = format!("rpc-{}", rpc_seq.fetch_add(1, Ordering::SeqCst));
                            let _ = tokio::time::timeout(
                                Duration::from_millis(50),
                                write_pi(&stdin, json!({
                                    "id": id,
                                    "type": "abort"
                                })),
                            ).await;
                            break;
                        }
                        Some(TurnCommand::Kill) => {
                            killed = true;
                            break;
                        }
                        None => break,
                    }
                }
                line_res = lines.next_line() => {
                    let Ok(Some(line)) = line_res else {
                        break;
                    };
                    for ev in parse_pi_message(&line) {
                        if let AdapterEvent::Session(SessionEventKind::AssistantDelta { ref text, is_thinking: false }) = ev {
                            accumulated_text.push_str(text);
                        }
                        if let AdapterEvent::Session(SessionEventKind::AssistantDone { stop_reason, .. }) = ev {
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                                text: accumulated_text.clone(),
                                stop_reason,
                            }));
                            emitted_done = true;
                            break;
                        }
                        if matches!(ev, AdapterEvent::Session(SessionEventKind::Error { .. })) {
                            emitted_done = true;
                        }
                        let _ = event_tx.send(ev);
                    }
                    if emitted_done {
                        break;
                    }
                }
            }
        }

        if killed {
            let _ = pg.kill_group(DEFAULT_KILL_GRACE).await;
        } else {
            interrupt_and_reap_process_group(&mut pg).await;
        }
        if !emitted_done {
            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                text: accumulated_text,
                stop_reason: Some("cancelled".to_owned()),
            }));
        }
    });

    Ok(handle)
}

// ============================================================================
// Shared JSON / Usage / Loopback HTTP Helpers
// ============================================================================

fn extract_json_text(val: Option<&Value>) -> String {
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

fn extract_generic_usage(
    usage_val: Option<&Value>,
    semantics: CacheReadSemantics,
) -> Option<NormalizedUsage> {
    let u = usage_val?;
    let raw_in = u
        .get("inputTokens")
        .or_else(|| u.get("input_tokens"))
        .or_else(|| u.get("input"))
        .or_else(|| u.get("promptTokens"))
        .or_else(|| u.get("prompt_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let out = u
        .get("outputTokens")
        .or_else(|| u.get("output_tokens"))
        .or_else(|| u.get("output"))
        .or_else(|| u.get("completionTokens"))
        .or_else(|| u.get("completion_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_read = u
        .get("cachedInputTokens")
        .or_else(|| u.get("cache_read_input_tokens"))
        .or_else(|| u.get("cachedContentTokenCount"))
        .or_else(|| u.get("prompt_cache_hit_tokens"))
        .or_else(|| u.get("cache").and_then(|c| c.get("read")))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cache_write = u
        .get("cache_creation_input_tokens")
        .or_else(|| u.get("cacheWriteTokens"))
        .or_else(|| u.get("cache").and_then(|c| c.get("write")))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let reported_total = u
        .get("totalTokens")
        .or_else(|| u.get("total_tokens"))
        .and_then(Value::as_u64);
    let ctx_window = u
        .get("contextWindow")
        .or_else(|| u.get("context_window"))
        .and_then(Value::as_u64);

    if raw_in == 0 && out == 0 && cache_read == 0 && cache_write == 0 {
        return None;
    }

    Some(NormalizedUsage::normalize(
        RawTokenUsage {
            raw_input_tokens: raw_in,
            output_tokens: out,
            cache_read_tokens: cache_read,
            cache_write_tokens: cache_write,
            reported_total_tokens: reported_total,
            context_window_tokens: ctx_window,
        },
        semantics,
    ))
}

fn extract_loopback_port(line: &str) -> Option<u16> {
    let idx = line.find("127.0.0.1:")?;
    let rest = &line[idx + "127.0.0.1:".len()..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u16>().ok()
}

fn percent_encode_query(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0F) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

async fn http_json_request(
    port: u16,
    method: &str,
    path: &str,
    auth_header: &str,
    body: Option<&Value>,
) -> Result<Value> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await?;
    let body_bytes = body.map(|b| b.to_string()).unwrap_or_default();
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {auth_header}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_bytes}",
        body_bytes.len()
    );
    stream.write_all(req.as_bytes()).await?;
    stream.flush().await?;

    let mut resp = Vec::new();
    stream.read_to_end(&mut resp).await?;
    let resp_str = String::from_utf8_lossy(&resp);
    let Some((_, body_part)) = resp_str.split_once("\r\n\r\n") else {
        return Ok(Value::Null);
    };
    let trimmed = body_part.trim();
    if trimmed.is_empty() {
        return Ok(Value::Null);
    }
    Ok(serde_json::from_str(trimmed).unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_claude_stream_json_deltas_tools_and_usage() {
        let delta_line = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}}"#;
        let evs = parse_claude_ndjson_line(delta_line);
        assert_eq!(evs.len(), 1);
        assert!(matches!(
            &evs[0],
            AdapterEvent::Session(SessionEventKind::AssistantDelta { text, is_thinking: false }) if text == "Hello "
        ));

        let result_line = r#"{"type":"result","subtype":"success","session_id":"sid-123","is_error":false,"result":"Hello world","usage":{"input_tokens":500,"cache_read_input_tokens":2000,"cache_creation_input_tokens":100,"output_tokens":50}}"#;
        let evs = parse_claude_ndjson_line(result_line);
        assert!(evs.iter().any(|e| matches!(e, AdapterEvent::ExternalSessionId(s) if s == "sid-123")));
        assert!(evs.iter().any(|e| matches!(
            e,
            AdapterEvent::Session(SessionEventKind::UsageUpdate {
                non_cached_input_tokens: 500,
                cache_read_tokens: 2000,
                cache_write_tokens: 100,
                output_tokens: 50,
                total_tokens: 2650,
                ..
            })
        )));
        assert!(evs.iter().any(|e| matches!(
            e,
            AdapterEvent::Session(SessionEventKind::AssistantDone { text, .. }) if text == "Hello world"
        )));
    }

    #[test]
    fn parses_acp_session_updates_and_tool_calls() {
        let chunk: Value = serde_json::from_str(
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Hi from agy"}}}}"#,
        )
        .unwrap();
        let evs = parse_acp_notification(&chunk);
        assert_eq!(evs.len(), 1);
        assert!(matches!(
            &evs[0],
            AdapterEvent::Session(SessionEventKind::AssistantDelta { text, is_thinking: false }) if text == "Hi from agy"
        ));

        let tool_done: Value = serde_json::from_str(
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-1","title":"bash","status":"completed","exitCode":0,"content":{"text":"ok"}}}}"#,
        )
        .unwrap();
        let evs = parse_acp_notification(&tool_done);
        assert!(matches!(
            &evs[0],
            AdapterEvent::Session(SessionEventKind::ToolResult { call_id, is_error: false, exit_code: Some(0), .. }) if call_id == "tc-1"
        ));
    }

    #[test]
    fn parses_codex_inclusive_usage_and_deltas() {
        let usage_notif: Value = serde_json::from_str(
            r#"{"jsonrpc":"2.0","method":"thread/tokenUsage/updated","params":{"tokenUsage":{"inputTokens":9000,"cachedInputTokens":8000,"outputTokens":300}}}"#,
        )
        .unwrap();
        let evs = parse_codex_notification(&usage_notif);
        assert!(matches!(
            &evs[0],
            AdapterEvent::Session(SessionEventKind::UsageUpdate {
                non_cached_input_tokens: 1000,
                cache_read_tokens: 8000,
                output_tokens: 300,
                total_tokens: 9300,
                ..
            })
        ));
    }

    #[test]
    fn parses_http_sse_and_pi_events() {
        let sse = r#"{"type":"message.part.delta","properties":{"delta":"chunk","field":"text"}}"#;
        let evs = parse_http_sse_event(EngineKind::Kilo, sse);
        assert!(matches!(
            &evs[0],
            AdapterEvent::Session(SessionEventKind::AssistantDelta { text, is_thinking: false }) if text == "chunk"
        ));

        let pi = r#"{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"hmm"}}"#;
        let evs = parse_pi_message(pi);
        assert!(matches!(
            &evs[0],
            AdapterEvent::Session(SessionEventKind::AssistantDelta { text, is_thinking: true }) if text == "hmm"
        ));
    }

    #[test]
    fn claude_invocation_sets_resume_model_and_effort_env() {
        let req = TurnRequest {
            session_id: SessionId::new("s-1"),
            engine: EngineKind::Claude,
            external_session_id: Some("uuid-ext".to_owned()),
            host: HostId::local(),
            cwd: "/tmp".to_owned(),
            prompt: "hi".to_owned(),
            chips: vec![],
            model: Some("deepseek-flash".to_owned()),
            effort: Some(ThinkingEffort::Low),
            binary_override: None,
        };
        let (args, env) = build_claude_invocation(&req, "uuid-ext", true);
        assert!(args.contains(&"--resume".to_owned()));
        assert!(args.contains(&"deepseek-flash".to_owned()));
        assert!(args.contains(&"--effort".to_owned()));
        assert!(args.contains(&"low".to_owned()));
        assert!(env.contains(&("MAX_THINKING_TOKENS".to_owned(), "4096".to_owned())));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn interrupt_escalates_on_sigterm_trap_and_kills_process_group_cleanly() {
        use std::os::unix::fs::PermissionsExt as _;
        use std::time::{Instant, SystemTime, UNIX_EPOCH};

        use aexus_contract::SessionState;

        use crate::discovery::EngineProbeCache;
        use crate::manager::{CreateSessionParams, SessionManager};

        struct OverrideBinaryRuntime {
            binary: String,
        }

        impl EngineRuntime for OverrideBinaryRuntime {
            fn start_turn(
                &self,
                mut req: TurnRequest,
                event_tx: mpsc::UnboundedSender<AdapterEvent>,
            ) -> Pin<Box<dyn Future<Output = Result<TurnHandle>> + Send + '_>> {
                req.binary_override = Some(self.binary.clone());
                Box::pin(async move { NativeCliRuntime.start_turn(req, event_tx).await })
            }
        }

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp_dir = std::env::temp_dir().join(format!(
            "aexus-interrupt-test-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let pid_file = tmp_dir.join("pids.txt");
        let script_path = tmp_dir.join("stub-claude.sh");

        let script = format!(
            "#!/bin/sh\n\
             trap '' TERM INT\n\
             sleep 30 &\n\
             CHILD_PID=$!\n\
             printf '%s %s\\n' \"$$\" \"$CHILD_PID\" > '{}'\n\
             printf '{{\"type\":\"system\",\"session_id\":\"stub-ext-1\"}}\\n'\n\
             while true; do sleep 1; done\n",
            pid_file.display()
        );
        std::fs::write(&script_path, script).unwrap();
        let mut perms = std::fs::metadata(&script_path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script_path, perms).unwrap();

        let mgr = SessionManager::with_runtime(
            Arc::new(OverrideBinaryRuntime {
                binary: script_path.to_string_lossy().into_owned(),
            }),
            Arc::new(EngineProbeCache::default()),
        );
        let summary = mgr
            .create(CreateSessionParams {
                engine: EngineKind::Claude,
                host: HostId::local(),
                cwd: tmp_dir.to_string_lossy().into_owned(),
                title: Some("Interrupt Escalation Test".to_owned()),
                model: None,
                effort: None,
            })
            .await;

        mgr.send(&summary.id, "hello".to_owned(), vec![])
            .await
            .expect("start turn");

        // Wait until the script has written its leader PID and background child PID.
        let pid_deadline = Instant::now() + Duration::from_secs(3);
        let (leader_pid, subshell_pid) = loop {
            if let Ok(contents) = std::fs::read_to_string(&pid_file) {
                let parts: Vec<&str> = contents.split_whitespace().collect();
                if parts.len() == 2
                    && let (Ok(p1), Ok(p2)) = (parts[0].parse::<i32>(), parts[1].parse::<i32>())
                {
                    break (p1, p2);
                }
            }
            assert!(
                Instant::now() < pid_deadline,
                "timed out waiting for stub script to write PIDs"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        };

        let intr_start = Instant::now();
        mgr.interrupt(&summary.id).await.expect("interrupt turn");

        // Wait for session state to settle to Idle within bounded time.
        let settle_deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let current = mgr.get(&summary.id).await.expect("session exists");
            if current.state == SessionState::Idle {
                break;
            }
            assert!(
                Instant::now() < settle_deadline,
                "session stayed in state {:?} after interrupt",
                current.state
            );
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        let elapsed = intr_start.elapsed();
        assert!(
            elapsed < Duration::from_millis(900),
            "interrupt took too long to escalate and settle: {elapsed:?}"
        );

        // Verify 0 Error events and a clean AssistantDone event.
        let history = mgr
            .history(&summary.id, None, None)
            .await
            .expect("session history");
        assert!(
            !history
                .iter()
                .any(|e| matches!(e.kind, SessionEventKind::Error { .. })),
            "expected 0 SessionEventKind::Error events on interrupt, got: {history:?}"
        );
        assert!(
            history
                .iter()
                .any(|e| matches!(e.kind, SessionEventKind::AssistantDone { .. })),
            "expected AssistantDone event after interrupt"
        );

        // Give the kernel a brief moment to finish async SIGKILL delivery to the subshell.
        tokio::time::sleep(Duration::from_millis(40)).await;
        // Verify leader, background subshell, and entire process group are dead (0 orphans).
        assert_ne!(
            unsafe { libc::kill(leader_pid, 0) },
            0,
            "leader PID {leader_pid} survived interrupt"
        );
        assert_ne!(
            unsafe { libc::kill(subshell_pid, 0) },
            0,
            "subshell child PID {subshell_pid} leaked as orphan after interrupt"
        );
        assert_ne!(
            unsafe { libc::kill(-leader_pid, 0) },
            0,
            "process group -{leader_pid} still has live members after interrupt"
        );

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
