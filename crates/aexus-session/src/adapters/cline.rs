use std::process::Stdio;
use std::time::{Duration, SystemTime};

use aexus_contract::{HostSpec, SessionEventKind, ThinkingEffort};
use anyhow::{Context, Result};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc;

use super::{
    AdapterEvent, TurnCommand, TurnHandle, TurnRequest, compose_prompt_with_chips,
    extract_generic_usage, full_access_requested, interrupt_and_reap_process_group,
    resolve_engine_program,
};
use crate::discovery::augmented_path_env;
use crate::discovery::local::cline::native_session_for_process_group;
use crate::process::{DEFAULT_KILL_GRACE, build_host_command_with_spec, spawn_in_process_group};
use crate::usage::CacheReadSemantics;

pub(super) async fn start_cline_turn(
    req: TurnRequest,
    host_spec: Option<HostSpec>,
    event_tx: mpsc::UnboundedSender<AdapterEvent>,
) -> Result<TurnHandle> {
    let program = resolve_engine_program(&req);
    let mode = req.execution_mode.as_deref();
    let auto_approve = if full_access_requested(mode) {
        "true"
    } else {
        "false"
    };
    let mut args = vec![
        "--json".to_owned(),
        "--auto-approve".to_owned(),
        auto_approve.to_owned(),
    ];
    if matches!(
        mode.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("plan" | "planning")
    ) {
        args.push("--plan".to_owned());
    }
    if let Some(id) = &req.external_session_id {
        args.extend(["--id".to_owned(), id.clone()]);
    }
    if let Some(model) = &req.model {
        let (provider, name) = model
            .split_once('/')
            .map_or((None, model.as_str()), |(p, m)| (Some(p), m));
        if let Some(provider) = provider {
            args.extend(["--provider", provider].map(str::to_owned));
        }
        args.extend(["--model", name].map(str::to_owned));
    }
    if let Some(effort) = req.effort {
        let level = match effort {
            ThinkingEffort::Off => "none",
            ThinkingEffort::Max => "xhigh",
            effort => effort.as_str(),
        };
        args.extend(["--thinking", level].map(str::to_owned));
    }
    args.extend([
        "--".to_owned(),
        compose_prompt_with_chips(&req.prompt, &req.chips),
    ]);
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
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let started_at = SystemTime::now();
    let mut group = spawn_in_process_group(&mut cmd).context("failed to start Cline")?;
    let stdout = group.child.stdout.take().context("Cline stdout missing")?;
    let stderr = group.child.stderr.take().context("Cline stderr missing")?;
    let (commands, mut control) = mpsc::unbounded_channel();

    let stderr = tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        let mut json_message: Option<String> = None;
        let mut fallback_line: Option<String> = None;
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(error) = serde_json::from_str::<Value>(trimmed) {
                if error.get("type").and_then(Value::as_str) == Some("error")
                    && let Some(msg) = error
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                {
                    json_message = Some(msg.to_owned());
                }
                continue;
            }
            let capped: String = trimmed.chars().take(512).collect();
            fallback_line = Some(capped);
        }
        json_message.or(fallback_line)
    });
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let mut text = String::new();
        let mut control_open = true;
        let mut identify_session = req.host.is_local() && req.external_session_id.is_none();
        loop {
            let frame = tokio::select! {
                control = control.recv(), if control_open => {
                    match control {
                        Some(TurnCommand::Interrupt) => interrupt_and_reap_process_group(&mut group).await,
                        Some(TurnCommand::Kill) => { let _ = group.kill_group(DEFAULT_KILL_GRACE).await; }
                        None => {
                            control_open = false;
                            continue;
                        }
                        _ => continue,
                    }
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                        text, stop_reason: Some("cancelled".to_owned()),
                    }));
                    return;
                }
                line = lines.next_line() => line,
            };
            let Ok(Some(line)) = frame else { break };
            let Ok(frame) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let final_frame = frame.get("type").and_then(Value::as_str) == Some("run_result");
            if identify_session
                && (final_frame
                    || frame.pointer("/event/type").and_then(Value::as_str)
                        == Some("iteration_start"))
            {
                let group_id = group.pgid;
                if let Ok(Some(id)) = tokio::task::spawn_blocking(move || {
                    native_session_for_process_group(group_id, started_at)
                })
                .await
                {
                    let _ = event_tx.send(AdapterEvent::ExternalSessionId(id));
                    identify_session = false;
                }
            }
            if let Some(event) = frame.get("event") {
                if !event.get("parentAgentId").is_none_or(Value::is_null) {
                    continue;
                }
                if let Some(update) = stream_event(event) {
                    if let SessionEventKind::AssistantDelta {
                        text: part,
                        is_thinking: false,
                    } = &update
                    {
                        text.push_str(part);
                    }
                    let _ = event_tx.send(AdapterEvent::Session(update));
                }
                continue;
            }
            if !final_frame {
                continue;
            }
            if let Some(usage) = extract_generic_usage(frame.get("usage"), CacheReadSemantics::Auto)
            {
                let _ = event_tx.send(AdapterEvent::Session(usage.to_event_kind()));
            }
            let reason = frame
                .get("finishReason")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            let event = if reason == "completed" {
                if text.is_empty() {
                    text = frame
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                }
                SessionEventKind::AssistantDone {
                    text,
                    stop_reason: Some(reason.to_owned()),
                }
            } else {
                SessionEventKind::Error {
                    message: format!("Cline ended with {reason}"),
                }
            };
            let _ = event_tx.send(AdapterEvent::Session(event));
            if tokio::time::timeout(Duration::from_secs(2), group.child.wait())
                .await
                .is_err()
            {
                let _ = group.kill_group(DEFAULT_KILL_GRACE).await;
            }
            return;
        }
        let _ = group.kill_group(DEFAULT_KILL_GRACE).await;
        let message = stderr
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| "Cline exited before returning a result.".to_owned());
        let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error { message }));
    });
    Ok(TurnHandle::new(false, commands))
}

const MAX_CLINE_TOOL_OUTPUT_BYTES: usize = 65_536;

fn cap_cline_output(mut output: String) -> String {
    if output.len() <= MAX_CLINE_TOOL_OUTPUT_BYTES {
        return output;
    }
    let total_bytes = output.len();
    let mut end = MAX_CLINE_TOOL_OUTPUT_BYTES;
    while end > 0 && !output.is_char_boundary(end) {
        end -= 1;
    }
    output.truncate(end);
    output.push_str(&format!("\n… [truncated from {total_bytes} bytes]"));
    output
}

fn stream_event(event: &Value) -> Option<SessionEventKind> {
    let kind = event.get("type")?.as_str()?;
    if matches!(kind, "content_start" | "content_delta" | "delta")
        && event.get("toolCallId").is_none_or(Value::is_null)
    {
        if let Some(text) = event
            .get("text")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            return Some(SessionEventKind::AssistantDelta {
                text: text.to_owned(),
                is_thinking: false,
            });
        }
        if let Some(text) = event
            .get("reasoning")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            return Some(SessionEventKind::AssistantDelta {
                text: text.to_owned(),
                is_thinking: true,
            });
        }
    }
    let (call_id, name) = (
        event.get("toolCallId")?.as_str()?.to_owned(),
        event.get("toolName")?.as_str()?.to_owned(),
    );
    match kind {
        "content_start" => Some(SessionEventKind::ToolCall {
            call_id,
            name,
            input: event.get("input").cloned().unwrap_or(Value::Null),
        }),
        "content_end" => Some(SessionEventKind::ToolResult {
            call_id,
            name,
            output: cap_cline_output(
                event
                    .get("output")
                    .map(|val| val.as_str().map_or_else(|| val.to_string(), str::to_owned))
                    .unwrap_or_default(),
            ),
            is_error: event
                .get("isError")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            exit_code: event
                .get("exitCode")
                .and_then(Value::as_i64)
                .map(|code| code as i32),
        }),
        _ => None,
    }
}
