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

/// Parses a single NDJSON line from `pi --mode rpc`.
pub fn parse_pi_message(line: &str) -> Vec<AdapterEvent> {
    let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    let msg_type = val.get("type").and_then(Value::as_str).unwrap_or("");

    match msg_type {
        "session" => {
            if let Some(sid) = val.get("id").and_then(Value::as_str)
                && !sid.is_empty()
            {
                events.push(AdapterEvent::ExternalSessionId(sid.to_owned()));
            }
        }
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
                        if let Some(inp) = ev.get("args").or_else(|| ev.get("input"))
                            && !inp.is_null()
                        {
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
                                input: inp.clone(),
                            }));
                        }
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
        "turn_end" => {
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
                }
            }
        }
        "agent_end" => {
            let final_msg = val.get("message").or_else(|| {
                val.get("messages")
                    .and_then(Value::as_array)
                    .and_then(|arr| {
                        arr.iter()
                            .rev()
                            .find(|m| m.get("role").and_then(Value::as_str) == Some("assistant"))
                            .or_else(|| arr.last())
                    })
            });
            if let Some(msg) = final_msg {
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
                    .map(str::to_owned)
                    .or_else(|| Some("end".to_owned()));
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: String::new(),
                    stop_reason,
                }));
            } else {
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: String::new(),
                    stop_reason: Some("end".to_owned()),
                }));
            }
        }
        "response" => {
            let command = val.get("command").and_then(Value::as_str).unwrap_or("");
            if val.get("success").and_then(Value::as_bool) == Some(false) && command != "abort" {
                let err_msg = val
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| "Pi RPC command failed".to_owned());
                events.push(AdapterEvent::Session(SessionEventKind::Error {
                    message: err_msg,
                }));
            }
        }
        _ => {}
    }

    events
}

pub(crate) async fn start_pi_turn(
    req: TurnRequest,
    host_spec: Option<HostSpec>,
    event_tx: mpsc::UnboundedSender<AdapterEvent>,
) -> Result<TurnHandle> {
    let program = resolve_engine_program(&req);
    let mut args = vec!["--mode".to_owned(), "rpc".to_owned()];
    let (session_arg, session_target, native_id) = match req.external_session_id.as_ref() {
        Some(id) => {
            let target = if req.host.is_local() {
                crate::discovery::local::pi::resolve_local_pi_session_target(id)
            } else {
                id.clone()
            };
            ("--session", target, id.clone())
        }
        None => {
            let uuid = Uuid::new_v4().to_string();
            ("--session-id", uuid.clone(), uuid)
        }
    };
    args.extend([session_arg.to_owned(), session_target]);
    if let Some(ref model) = req.model {
        args.push("--model".to_owned());
        args.push(model.clone());
    }
    let pi_effort = req.model.as_deref().map_or(req.effort, |m| {
        clamp_effort_for_model(EngineKind::Pi, m, req.effort, None)
    });
    if let Some(effort) = pi_effort {
        let level = match effort {
            ThinkingEffort::Max => "xhigh",
            other => other.as_str(),
        };
        args.push("--thinking".to_owned());
        args.push(level.to_owned());
    }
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
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut pg = spawn_in_process_group(&mut cmd)
        .with_context(|| format!("failed to spawn pi (`{program}`)"))?;

    let stdin = Arc::new(Mutex::new(
        pg.child.stdin.take().context("pi stdin missing")?,
    ));
    let stdout = pg.child.stdout.take().context("pi stdout missing")?;
    let stderr_drain = spawn_stderr_drain(pg.child.stderr.take());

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
        if let Err(err) = write_pi(
            &stdin,
            json!({
                "id": id,
                "type": "prompt",
                "message": full_prompt
            }),
        )
        .await
        {
            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                message: format!("Pi prompt write failed: {err}"),
            }));
            drop(stdin);
            interrupt_and_reap_process_group(&mut pg).await;
            return;
        }
        let _ = event_tx.send(AdapterEvent::ExternalSessionId(native_id));

        let mut accumulated_text = String::new();
        let mut emitted_done = false;
        let mut interrupted = false;
        let mut killed = false;
        let mut seen_tool_calls = std::collections::HashSet::new();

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
                            interrupted = true;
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
                        if let AdapterEvent::Session(SessionEventKind::ToolCall { ref call_id, .. }) = ev
                            && !seen_tool_calls.insert(call_id.clone())
                        {
                            continue;
                        }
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
                    "Pi exited unexpectedly before completing the turn".to_owned()
                } else {
                    format!("Pi exited unexpectedly: {stderr_msg}")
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
    fn parses_pi_thinking_delta_event() {
        let pi = r#"{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"hmm"}}"#;
        let evs = parse_pi_message(pi);
        assert!(matches!(
            &evs[0],
            AdapterEvent::Session(SessionEventKind::AssistantDelta { text, is_thinking: true }) if text == "hmm"
        ));

        // `turn_end` must NOT emit `AssistantDone` (which would kill Pi before tool execution!)
        let turn_end = r#"{"type":"turn_end","message":{"stopReason":"toolUse","usage":{"input":120,"output":30}}}"#;
        let te_evs = parse_pi_message(turn_end);
        assert!(!te_evs.iter().any(|e| matches!(e, AdapterEvent::Session(SessionEventKind::AssistantDone { .. }))));
        assert!(te_evs.iter().any(|e| matches!(e, AdapterEvent::Session(SessionEventKind::UsageUpdate { .. }))));

        // `agent_end` emits `AssistantDone`
        let agent_end = r#"{"type":"agent_end","messages":[{"role":"assistant","stopReason":"stop"}]}"#;
        let ae_evs = parse_pi_message(agent_end);
        assert!(ae_evs.iter().any(|e| matches!(e, AdapterEvent::Session(SessionEventKind::AssistantDone { .. }))));

        // Failed RPC `response` emits `Error` instead of hanging forever
        let bad_resp = r#"{"type":"response","command":"prompt","success":false,"error":"Invalid model"}"#;
        let br_evs = parse_pi_message(bad_resp);
        assert!(matches!(
            &br_evs[0],
            AdapterEvent::Session(SessionEventKind::Error { message }) if message == "Invalid model"
        ));
    }
}
