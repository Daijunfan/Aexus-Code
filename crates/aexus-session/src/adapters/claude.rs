use std::process::Stdio;

use aexus_contract::{EngineKind, HostSpec, SessionEventKind, ThinkingEffort};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use uuid::Uuid;

use super::{
    AdapterEvent, TurnCommand, TurnHandle, TurnRequest, compose_prompt_with_chips,
    extract_json_text, interrupt_and_reap_process_group, resolve_engine_program,
    spawn_stderr_drain,
};
use crate::discovery::{
    augmented_path_env, clamp_effort_for_model, normalize_claude_model_and_effort,
};
use crate::process::{DEFAULT_KILL_GRACE, build_host_command_with_spec, spawn_in_process_group};
use crate::usage::{CacheReadSemantics, NormalizedUsage, RawTokenUsage};

pub(super) fn claude_permission_mode(mode: Option<&str>) -> &'static str {
    match mode
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("plan" | "planning") => "plan",
        Some("acceptedits" | "accept-edits" | "auto-edit" | "auto_edit") => "acceptEdits",
        Some("default" | "ask" | "manual") => "default",
        _ => "bypassPermissions",
    }
}

/// Builds CLI args and environment overrides for headless Claude Code streaming.
pub fn build_claude_invocation(
    req: &TurnRequest,
    session_uuid: &str,
    is_resume: bool,
) -> (Vec<String>, Vec<(String, String)>) {
    let claude_perm_mode = claude_permission_mode(req.execution_mode.as_deref());
    let mut args = vec![
        "--print".to_owned(),
        "--verbose".to_owned(),
        "--input-format".to_owned(),
        "stream-json".to_owned(),
        "--output-format".to_owned(),
        "stream-json".to_owned(),
        "--include-partial-messages".to_owned(),
        "--permission-mode".to_owned(),
        claude_perm_mode.to_owned(),
        "--permission-prompts".to_owned(),
        "none".to_owned(),
    ];

    let (normalized_model, effective_effort) = match req.model.as_deref() {
        Some(m) if !m.trim().is_empty() => {
            let (norm_m, eff) = normalize_claude_model_and_effort(m, req.effort);
            (Some(norm_m), eff)
        }
        _ => (None, req.effort),
    };

    if let Some(ref model) = normalized_model {
        args.push("--model".to_owned());
        args.push(model.clone());
    }

    let clamped = normalized_model.as_deref().map_or(effective_effort, |m| {
        clamp_effort_for_model(EngineKind::Claude, m, effective_effort, None)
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

const MAX_CLAUDE_TOOL_OUTPUT_BYTES: usize = 65_536;

fn cap_tool_output(mut output: String) -> String {
    if output.len() <= MAX_CLAUDE_TOOL_OUTPUT_BYTES {
        return output;
    }
    let total_bytes = output.len();
    let mut end = MAX_CLAUDE_TOOL_OUTPUT_BYTES;
    while end > 0 && !output.is_char_boundary(end) {
        end -= 1;
    }
    output.truncate(end);
    output.push_str(&format!("\n… [truncated from {total_bytes} bytes]"));
    output
}

/// Parses a single NDJSON stdout line from `claude --output-format stream-json`.
pub fn parse_claude_ndjson_line(line: &str) -> Vec<AdapterEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.len() > MAX_CLAUDE_TOOL_OUTPUT_BYTES
        && trimmed.contains("\"type\":\"user\"")
        && !trimmed.contains("\"tool_result\"")
    {
        return Vec::new();
    }

    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    let msg_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    let from_subagent = val
        .get("parent_tool_use_id")
        .is_some_and(|v| !v.is_null() && v.as_str().is_some_and(|s| !s.is_empty()));

    match msg_type {
        "system" => {
            if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                events.push(AdapterEvent::ExternalSessionId(sid.to_owned()));
            }
        }
        "stream_event" if !from_subagent => {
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
                            && let Some(inp) = cb.get("input")
                            && !inp.is_null()
                            && !inp.as_object().is_some_and(|o| o.is_empty())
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
        "assistant" if !from_subagent => {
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
                        let output = cap_tool_output(extract_json_text(item.get("content")));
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

pub(crate) async fn start_claude_turn(
    req: TurnRequest,
    host_spec: Option<HostSpec>,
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

    let mut cmd = build_host_command_with_spec(
        &req.host,
        host_spec.as_ref(),
        &req.cwd,
        &program,
        &args,
        &env_vars,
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
        .with_context(|| format!("failed to spawn claude (`{program}`)"))?;

    let mut stdin = pg.child.stdin.take().context("claude stdin missing")?;
    let stdout = pg.child.stdout.take().context("claude stdout missing")?;
    let stderr_drain = spawn_stderr_drain(pg.child.stderr.take());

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
    if let Err(err) = stdin.write_all(format!("{user_line}\n").as_bytes()).await {
        drop(stdin);
        interrupt_and_reap_process_group(&mut pg).await;
        return Err(err).context("failed to write claude prompt");
    }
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
        let mut cmd_open = true;
        let mut accumulated_text = String::new();
        let mut seen_tool_calls = std::collections::HashSet::new();

        loop {
            tokio::select! {
                maybe_cmd = cmd_rx.recv(), if cmd_open => {
                    match maybe_cmd {
                        Some(TurnCommand::Interrupt) => {
                            interrupted = true;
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
                    match line_res {
                        Ok(Some(line)) => {
                            for ev in parse_claude_ndjson_line(&line) {
                                if let AdapterEvent::Session(SessionEventKind::ToolCall { ref call_id, .. }) = ev
                                    && !seen_tool_calls.insert(call_id.clone())
                                {
                                    continue;
                                }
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
                        let _ =
                            event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                                text: accumulated_text,
                                stop_reason: Some("eof".to_owned()),
                            }));
                    }
                    Ok(s) => {
                        let stderr_msg = stderr_drain.finish().await;
                        let msg = if stderr_msg.is_empty() {
                            format!("claude exited with status {s}")
                        } else {
                            format!("claude exited with status {s}: {stderr_msg}")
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

#[cfg(test)]
mod tests {
    use aexus_contract::{HostId, SessionId};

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
        assert!(
            evs.iter()
                .any(|e| matches!(e, AdapterEvent::ExternalSessionId(s) if s == "sid-123"))
        );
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
            execution_mode: None,
            binary_override: None,
        };
        let (args, env) = build_claude_invocation(&req, "uuid-ext", true);
        assert!(args.contains(&"--resume".to_owned()));
        assert!(args.contains(&"deepseek-flash".to_owned()));
        assert!(args.contains(&"--effort".to_owned()));
        assert!(args.contains(&"low".to_owned()));
        assert!(env.contains(&("MAX_THINKING_TOKENS".to_owned(), "4096".to_owned())));

        let req_friendly = TurnRequest {
            model: Some("Deepseek Flash low".to_owned()),
            effort: None,
            ..req
        };
        let (args2, env2) = build_claude_invocation(&req_friendly, "uuid-ext", false);
        assert!(args2.contains(&"--session-id".to_owned()));
        assert!(args2.contains(&"deepseek-flash".to_owned()));
        assert!(args2.contains(&"low".to_owned()));
        assert!(env2.contains(&("MAX_THINKING_TOKENS".to_owned(), "4096".to_owned())));

        let req_plan = TurnRequest {
            execution_mode: Some("plan".to_owned()),
            ..req_friendly
        };
        let (args_plan, _) = build_claude_invocation(&req_plan, "uuid-ext", false);
        assert!(
            args_plan
                .windows(2)
                .any(|w| w == ["--permission-mode", "plan"])
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn interrupt_escalates_on_sigterm_trap_and_kills_process_group_cleanly() {
        use std::future::Future;
        use std::os::unix::fs::PermissionsExt as _;
        use std::pin::Pin;
        use std::sync::Arc;
        use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

        use aexus_contract::SessionState;

        use crate::adapters::{EngineRuntime, NativeCliRuntime};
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
                Box::pin(async move { NativeCliRuntime::new().start_turn(req, event_tx).await })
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
            assert!(Instant::now() < pid_deadline, "timed out waiting for PIDs");
            tokio::time::sleep(Duration::from_millis(20)).await;
        };

        let intr_start = Instant::now();
        mgr.interrupt(&summary.id).await.expect("interrupt turn");

        let settle_deadline = Instant::now() + Duration::from_secs(2);
        while mgr.get(&summary.id).await.expect("session").state != SessionState::Idle {
            assert!(Instant::now() < settle_deadline, "session failed to settle to Idle");
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert!(intr_start.elapsed() < Duration::from_millis(900));

        let history = mgr
            .history(&summary.id, None, None)
            .await
            .expect("session history");
        assert!(!history.iter().any(|e| matches!(e.kind, SessionEventKind::Error { .. })));
        assert!(history.iter().any(|e| matches!(e.kind, SessionEventKind::AssistantDone { .. })));

        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_ne!(unsafe { libc::kill(leader_pid, 0) }, 0);
        assert_ne!(unsafe { libc::kill(subshell_pid, 0) }, 0);
        assert_ne!(unsafe { libc::kill(-leader_pid, 0) }, 0);
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn large_tool_result_frame_is_preserved_and_capped_without_orphaning_tool_call() {
        let big_payload = "x".repeat(MAX_CLAUDE_TOOL_OUTPUT_BYTES + 4096);
        let tool_line = serde_json::json!({
            "type": "user",
            "message": {
                "content": [{
                    "type": "tool_result",
                    "tool_use_id": "toolu_big_1",
                    "content": big_payload,
                    "is_error": false
                }]
            }
        })
        .to_string();
        let evs = parse_claude_ndjson_line(&tool_line);
        assert_eq!(evs.len(), 1);
        match &evs[0] {
            AdapterEvent::Session(SessionEventKind::ToolResult {
                call_id,
                output,
                is_error,
                ..
            }) => {
                assert_eq!(call_id, "toolu_big_1");
                assert!(!is_error);
                assert!(output.contains("truncated from"));
                assert!(output.len() < MAX_CLAUDE_TOOL_OUTPUT_BYTES + 128);
            }
            other => panic!("unexpected event: {other:?}"),
        }

        let plain_user_echo = format!(
            "{{\"type\":\"user\",\"message\":{{\"content\":\"{}\"}}}}",
            "y".repeat(MAX_CLAUDE_TOOL_OUTPUT_BYTES + 1024)
        );
        assert!(parse_claude_ndjson_line(&plain_user_echo).is_empty());
    }
}
