use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use aexus_contract::{EngineKind, HostSpec, SessionEventKind, ThinkingEffort};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex, mpsc};
use uuid::Uuid;

use super::{
    AdapterEvent, TurnCommand, TurnHandle, TurnRequest, compose_prompt_with_chips,
    extract_generic_usage, extract_json_text, interrupt_and_reap_process_group,
    resolve_engine_program, spawn_stderr_drain,
};
use crate::discovery::{augmented_path_env, clamp_effort_for_model};
use crate::process::{DEFAULT_KILL_GRACE, build_host_command_with_spec, spawn_in_process_group};
use crate::usage::CacheReadSemantics;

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
                    let msg = err
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| err.to_string());
                    events.push(AdapterEvent::Session(SessionEventKind::Error {
                        message: msg,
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

pub(super) fn codex_policy_for_mode(execution_mode: Option<&str>) -> (&'static str, &'static str) {
    match execution_mode
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("plan" | "read-only" | "readonly") => ("on-request", "read-only"),
        Some("workspace-write" | "workspace" | "on-request" | "ask" | "default") => ("on-request", "workspace-write"),
        _ => ("never", "danger-full-access"),
    }
}

/// Creates a resumable blank thread before attaching the interactive CLI. An unnamed,
/// empty thread is not written to disk by `thread/start` alone.
pub(crate) async fn prepare_pty_thread(
    spec: &super::pty_launch::NativePtyLaunchSpec,
    title: &str,
    mode: Option<&str>,
) -> Result<String> {
    let mut cmd = tokio::process::Command::new(&spec.program);
    for key in &spec.env_remove {
        cmd.env_remove(key);
    }
    cmd.args(["app-server", "--stdio"])
        .envs(&spec.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if !spec.cwd.is_empty() {
        cmd.current_dir(&spec.cwd);
    }
    let mut proc = spawn_in_process_group(&mut cmd)?;
    let mut input = proc.child.stdin.take().context("Codex app-server stdin")?;
    let mut replies = BufReader::new(proc.child.stdout.take().context("Codex app-server stdout")?).lines();
    let (approval, sandbox) = codex_policy_for_mode(mode);
    pty_rpc(&mut input, &mut replies, 1, "initialize", json!({
        "clientInfo":{"name":"aexus-code","version":"2.0.0"},
        "capabilities":{"experimentalApi":true},
    })).await?;
    input.write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"initialized\"}\n").await?;
    let thread = pty_rpc(&mut input, &mut replies, 2, "thread/start", json!({
        "cwd":spec.cwd,"approvalPolicy":approval,"sandbox":sandbox,
    })).await?;
    let native_id = thread.pointer("/thread/id").and_then(Value::as_str).context("Codex thread ID")?;
    Uuid::parse_str(native_id)?;
    pty_rpc(&mut input, &mut replies, 3, "thread/name/set", json!({"threadId":native_id,"name":title})).await?;
    drop(input);
    if tokio::time::timeout(Duration::from_millis(250), proc.child.wait()).await.is_err() {
        proc.kill_group(Duration::from_millis(100)).await?;
    }
    Ok(native_id.to_owned())
}

async fn pty_rpc(
    input: &mut tokio::process::ChildStdin,
    replies: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value> {
    let request = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
    input.write_all(format!("{request}\n").as_bytes()).await?;
    input.flush().await?;
    tokio::time::timeout(Duration::from_millis(1500), async {
        while let Some(line) = replies.next_line().await? {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(reply) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            if reply.get("id").and_then(Value::as_u64) == Some(id) {
                return reply.get("result").cloned().with_context(|| {
                    let reason = reply.pointer("/error/message").and_then(Value::as_str).unwrap_or("no result");
                    format!("Codex {method}: {reason}")
                });
            }
        }
        anyhow::bail!("Codex app-server closed during {method}")
    }).await.with_context(|| format!("Codex {method} timed out"))?
}

pub(crate) async fn start_codex_turn(
    req: TurnRequest,
    host_spec: Option<HostSpec>,
    event_tx: mpsc::UnboundedSender<AdapterEvent>,
) -> Result<TurnHandle> {
    let program = resolve_engine_program(&req);
    let args = vec!["app-server".to_owned()];
    let path_env = augmented_path_env();

    let mut cmd = build_host_command_with_spec(
        &req.host,
        host_spec.as_ref(),
        &req.cwd,
        &program,
        &args,
        &[],
        Some(&path_env),
    );
    if req.host.is_local() {
        cmd.env_remove("CLAUDECODE")
            .env_remove("CLAUDE_CODE_ENTRYPOINT");
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut pg = spawn_in_process_group(&mut cmd)
        .with_context(|| format!("failed to spawn codex (`{program}`)"))?;

    let stdin = Arc::new(Mutex::new(
        pg.child.stdin.take().context("codex stdin missing")?,
    ));
    let stdout = pg.child.stdout.take().context("codex stdout missing")?;
    let stderr_drain = spawn_stderr_drain(pg.child.stderr.take());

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
        if let Err(err) = write_rpc(&stdin, init_req).await {
            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                message: format!("Codex initialize write failed: {err}"),
            }));
            drop(stdin);
            interrupt_and_reap_process_group(&mut pg).await;
            return;
        }

        const CODEX_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
        let mut stage: u8 = 0;
        let mut thread_id: Option<String> = req.external_session_id.clone();
        let mut pending_thread_req_id: Option<u64> = None;
        let mut pending_turn_req_id: Option<u64> = None;
        let mut accumulated_text = String::new();
        let mut emitted_done = false;
        let mut cmd_open = true;
        let mut interrupted = false;
        let mut killed = false;
        let mut handshake_deadline: Option<tokio::time::Instant> =
            Some(tokio::time::Instant::now() + CODEX_HANDSHAKE_TIMEOUT);
        let (codex_approval, codex_sandbox) = codex_policy_for_mode(req.execution_mode.as_deref());

        loop {
            tokio::select! {
                _ = async {
                    match handshake_deadline {
                        Some(dl) => tokio::time::sleep_until(dl).await,
                        None => std::future::pending::<()>().await,
                    }
                } => {
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                        message: format!("Codex RPC handshake timed out (stage {stage})"),
                    }));
                    emitted_done = true;
                    break;
                }
                maybe_cmd = cmd_rx.recv(), if cmd_open => {
                    match maybe_cmd {
                        Some(TurnCommand::Interrupt) => {
                            interrupted = true;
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
                        None => {
                            cmd_open = false;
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
                        if let Some(err) = val.get("error") {
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                message: format!("Codex initialize error: {err}"),
                            }));
                            emitted_done = true;
                            break;
                        }
                        let _ = write_rpc(&stdin, json!({"jsonrpc":"2.0","method":"initialized"})).await;
                        let tid_req = next_id.fetch_add(1, Ordering::SeqCst);
                        pending_thread_req_id = Some(tid_req);
                        stage = 1;
                        handshake_deadline =
                            Some(tokio::time::Instant::now() + CODEX_HANDSHAKE_TIMEOUT);
                        let method = if thread_id.is_some() { "thread/resume" } else { "thread/start" };
                        let mut params = json!({
                            "cwd": req.cwd,
                            "approvalPolicy": codex_approval,
                            "sandbox": codex_sandbox
                        });
                        if let Some(ref tid) = thread_id {
                            params["threadId"] = json!(tid);
                        }
                        if let Some(ref m) = req.model {
                            params["model"] = json!(m);
                        }
                        if let Err(err) = write_rpc(&stdin, json!({
                            "jsonrpc": "2.0",
                            "id": tid_req,
                            "method": method,
                            "params": params
                        })).await {
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                message: format!("Codex {method} write failed: {err}"),
                            }));
                            emitted_done = true;
                            break;
                        }
                    } else if stage == 1 && resp_id == pending_thread_req_id {
                        if let Some(err) = val.get("error") {
                            let method = if thread_id.is_some() { "thread/resume" } else { "thread/start" };
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                message: format!("Codex {method} error: {err}"),
                            }));
                            emitted_done = true;
                            break;
                        }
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
                        handshake_deadline =
                            Some(tokio::time::Instant::now() + CODEX_HANDSHAKE_TIMEOUT);

                        let full_prompt = compose_prompt_with_chips(&req.prompt, &req.chips);
                        let mut params = json!({
                            "threadId": tid,
                            "input": [{ "type": "text", "text": full_prompt, "text_elements": [] }],
                            "approvalPolicy": codex_approval
                        });
                        if let Some(ref m) = req.model {
                            params["model"] = json!(m);
                        }
                        let clamped_effort = clamp_effort_for_model(
                            EngineKind::Codex,
                            req.model.as_deref().unwrap_or("gpt-5.4"),
                            req.effort,
                            None,
                        );
                        if let Some(e) = clamped_effort
                            && e != ThinkingEffort::Off
                        {
                            params["effort"] = json!(e.as_str());
                        }
                        let turn_id = next_id.fetch_add(1, Ordering::SeqCst);
                        pending_turn_req_id = Some(turn_id);
                        if let Err(err) = write_rpc(&stdin, json!({
                            "jsonrpc": "2.0",
                            "id": turn_id,
                            "method": "turn/start",
                            "params": params
                        })).await {
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                message: format!("Codex turn/start write failed: {err}"),
                            }));
                            emitted_done = true;
                            break;
                        }
                    } else if stage == 2 && resp_id == pending_turn_req_id {
                        if let Some(err) = val.get("error") {
                            let reason = err
                                .get("message")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned)
                                .unwrap_or_else(|| err.to_string());
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                message: format!("Codex turn/start error: {reason}"),
                            }));
                            emitted_done = true;
                            break;
                        }
                        stage = 3;
                        handshake_deadline = None;
                    }
                }
            }
        }

        drop(stdin);
        if killed {
            let _ = pg.kill_group(DEFAULT_KILL_GRACE).await;
            if !emitted_done {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: accumulated_text,
                    stop_reason: Some("cancelled".to_owned()),
                }));
            }
        } else if interrupted || emitted_done {
            interrupt_and_reap_process_group(&mut pg).await;
            if !emitted_done {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: accumulated_text,
                    stop_reason: Some("cancelled".to_owned()),
                }));
            }
        } else {
            let wait_res = tokio::time::timeout(Duration::from_millis(400), pg.child.wait()).await;
            if wait_res.is_err() {
                interrupt_and_reap_process_group(&mut pg).await;
            }
            let exited_ok = matches!(wait_res, Ok(Ok(s)) if s.success()) && !accumulated_text.is_empty();
            if exited_ok {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: accumulated_text,
                    stop_reason: Some("eof".to_owned()),
                }));
            } else {
                let stderr_msg = stderr_drain.finish().await;
                let msg = if stderr_msg.is_empty() {
                    "Codex app-server exited unexpectedly before completing the turn".to_owned()
                } else {
                    format!("Codex exited unexpectedly: {stderr_msg}")
                };
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                    message: msg,
                }));
            }
        }
    });

    Ok(handle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_codex_inclusive_usage_and_nested_last_usage() {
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

        let nested_codex: Value = serde_json::from_str(
            r#"{"jsonrpc":"2.0","method":"thread/tokenUsage/updated","params":{"tokenUsage":{"last":{"inputTokens":12000,"cachedInputTokens":10000,"outputTokens":500},"total":{"inputTokens":90000,"cachedInputTokens":80000,"outputTokens":4000},"modelContextWindow":258400}}}"#,
        )
        .unwrap();
        let evs = parse_codex_notification(&nested_codex);
        assert!(matches!(
            &evs[0],
            AdapterEvent::Session(SessionEventKind::UsageUpdate {
                non_cached_input_tokens: 2000,
                cache_read_tokens: 10000,
                output_tokens: 500,
                total_tokens: 12500,
                context_window_tokens: Some(258400),
                ..
            })
        ));
    }
}
