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

pub use super::acp_parse::{
    acp_spawn_args, extract_acp_text, parse_acp_notification, resolve_acp_model_option,
};
use super::acp_parse::{select_acp_allow_option, select_acp_mode_value};
use super::{
    AdapterEvent, TurnCommand, TurnHandle, TurnRequest, compose_prompt_with_chips,
    extract_generic_usage, full_access_requested, interrupt_and_reap_process_group,
    resolve_engine_program, spawn_stderr_drain,
};
use crate::discovery::{augmented_path_env, clamp_effort_for_model};
use crate::process::{DEFAULT_KILL_GRACE, build_host_command_with_spec, spawn_in_process_group};
use crate::usage::CacheReadSemantics;

pub(crate) async fn start_acp_turn(
    req: TurnRequest,
    host_spec: Option<HostSpec>,
    event_tx: mpsc::UnboundedSender<AdapterEvent>,
) -> Result<TurnHandle> {
    let program = resolve_engine_program(&req);
    let mut args = acp_spawn_args(req.engine);
    let full_access = full_access_requested(req.execution_mode.as_deref());
    let env = if req.engine == EngineKind::Dsh && full_access {
        vec![("DSH_PERMISSION_MODE".to_owned(), "danger-full-access".to_owned())]
    } else {
        Vec::new()
    };
    if req.engine == EngineKind::Antigravity && full_access {
        args.extend(["--dangerously-skip-permissions", "--sandbox=false"].map(str::to_owned));
    }
    let path_env = augmented_path_env();

    let mut cmd = build_host_command_with_spec(
        &req.host,
        host_spec.as_ref(),
        &req.cwd,
        &program,
        &args,
        &env,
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
        .with_context(|| format!("failed to spawn ACP engine `{program}`"))?;

    let stdin = Arc::new(Mutex::new(
        pg.child.stdin.take().context("ACP stdin missing")?,
    ));
    let stdout = pg.child.stdout.take().context("ACP stdout missing")?;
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
                let bytes = format!("{payload}\n");
                guard.write_all(bytes.as_bytes()).await?;
                guard.flush().await
            }
        };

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

        let mut stage: u8 = 0;
        let mut active_session_id: Option<String> = req.external_session_id.clone();
        let mut pending_session_req_id: Option<u64> = None;
        const ACP_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
        let mut pending_cfg_ids: std::collections::HashSet<u64> = std::collections::HashSet::new();
        let mut pending_prompt_req_id: Option<u64> = None;
        let mut accumulated_text = String::new();
        let mut emitted_done = false;
        let mut cmd_open = true;
        let mut interrupted = false;
        let mut killed = false;
        let mut handshake_deadline: Option<tokio::time::Instant> =
            Some(tokio::time::Instant::now() + ACP_HANDSHAKE_TIMEOUT);

        loop {
            tokio::select! {
                _ = async {
                    match handshake_deadline {
                        Some(dl) => tokio::time::sleep_until(dl).await,
                        None => std::future::pending::<()>().await,
                    }
                } => {
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                        message: format!("{} ACP handshake timed out (stage {stage})", req.engine.display_name()),
                    }));
                    emitted_done = true;
                    break;
                }
                maybe_cmd = cmd_rx.recv(), if cmd_open => {
                    match maybe_cmd {
                        Some(TurnCommand::Interrupt) => {
                            interrupted = true;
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
                        if method == "session/request_permission"
                            && let Some(req_id) = val.get("id")
                        {
                            let outcome = if full_access {
                                json!({
                                    "outcome": "selected",
                                    "optionId": select_acp_allow_option(val.get("params")),
                                })
                            } else {
                                json!({ "outcome": "cancelled" })
                            };
                            let reply = json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": {
                                    "outcome": outcome
                                }
                            });
                            let _ = write_rpc(&stdin, reply).await;
                            continue;
                        }
                        if method == "elicitation/create"
                            && let Some(req_id) = val.get("id")
                        {
                            let reply = json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "result": { "action": "cancel" }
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
                        if let Some(err) = val.get("error") {
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                message: format!("ACP initialize error: {err}"),
                            }));
                            emitted_done = true;
                            break;
                        }
                        let req_id = next_id.fetch_add(1, Ordering::SeqCst);
                        pending_session_req_id = Some(req_id);
                        stage = 1;
                        handshake_deadline =
                            Some(tokio::time::Instant::now() + ACP_HANDSHAKE_TIMEOUT);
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
                        if let Err(err) = write_rpc(&stdin, session_rpc).await {
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                message: format!("ACP session request write failed: {err}"),
                            }));
                            emitted_done = true;
                            break;
                        }
                    } else if stage == 1 && resp_id == pending_session_req_id {
                        if let Some(err) = val.get("error") {
                            let method = if active_session_id.is_some() { "session/load" } else { "session/new" };
                            let msg = err.get("message").and_then(Value::as_str)
                                .map(ToOwned::to_owned).unwrap_or_else(|| err.to_string());
                            let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                message: format!("ACP {method} failed: {msg}"),
                            }));
                            emitted_done = true;
                            break;
                        }

                        let res_obj = val.get("result");
                        let sid = res_obj
                            .and_then(|r| r.get("sessionId"))
                            .and_then(Value::as_str)
                            .map(str::to_owned)
                            .or_else(|| active_session_id.clone())
                            .unwrap_or_else(|| Uuid::new_v4().to_string());
                        active_session_id = Some(sid.clone());
                        let _ = event_tx.send(AdapterEvent::ExternalSessionId(sid.clone()));

                        let mut model_opt_values = std::collections::HashSet::new();
                        let mut current_model_val: Option<String> = None;
                        let mut has_model_cfg = false;
                        let mut has_thought_level_cfg = false;
                        let mut mode_opt_values = Vec::new();
                        if let Some(cfg_opts) = res_obj
                            .and_then(|r| r.get("configOptions"))
                            .and_then(Value::as_array)
                        {
                            for opt in cfg_opts {
                                let oid = opt.get("id").and_then(Value::as_str).unwrap_or("");
                                if oid == "model" {
                                    has_model_cfg = true;
                                    current_model_val = opt
                                        .get("currentValue")
                                        .and_then(Value::as_str)
                                        .map(str::to_owned);
                                    if let Some(arr) = opt.get("options").and_then(Value::as_array) {
                                        for o in arr {
                                            if let Some(v) = o.get("value").and_then(Value::as_str) {
                                                model_opt_values.insert(v.to_owned());
                                            }
                                        }
                                    }
                                } else if oid == "thought_level" {
                                    has_thought_level_cfg = true;
                                } else if oid == "mode"
                                    && let Some(arr) = opt.get("options").and_then(Value::as_array)
                                {
                                    for o in arr {
                                        if let Some(v) = o.get("value").and_then(Value::as_str) {
                                            mode_opt_values.push(v.to_owned());
                                        }
                                    }
                                }
                            }
                        }

                        if let Some(chosen_model) = resolve_acp_model_option(
                            req.engine,
                            req.model.as_deref(),
                            req.effort,
                            current_model_val.as_deref(),
                            &model_opt_values,
                            has_thought_level_cfg,
                        ) {
                            let cfg_id = next_id.fetch_add(1, Ordering::SeqCst);
                            pending_cfg_ids.insert(cfg_id);
                            let cfg_rpc = if has_model_cfg || req.engine == EngineKind::Dsh {
                                json!({
                                    "jsonrpc": "2.0",
                                    "id": cfg_id,
                                    "method": "session/set_config_option",
                                    "params": {
                                        "sessionId": sid,
                                        "configId": "model",
                                        "value": chosen_model
                                    }
                                })
                            } else {
                                json!({
                                    "jsonrpc": "2.0",
                                    "id": cfg_id,
                                    "method": "session/set_model",
                                    "params": {
                                        "sessionId": sid,
                                        "modelId": chosen_model
                                    }
                                })
                            };
                            let _ = write_rpc(&stdin, cfg_rpc).await;
                        }

                        if let Some(effort) = req.effort
                            && (has_thought_level_cfg || req.engine != EngineKind::Antigravity)
                        {
                            let clamped = req.model.as_deref().map_or(Some(effort), |m| {
                                clamp_effort_for_model(req.engine, m, Some(effort), None)
                            });
                            if let Some(eff) = clamped {
                                let eff_str = match (req.engine, eff) {
                                    (EngineKind::Antigravity, ThinkingEffort::Off) => "low",
                                    _ => eff.as_str(),
                                };
                                let cfg_id = next_id.fetch_add(1, Ordering::SeqCst);
                                pending_cfg_ids.insert(cfg_id);
                                let cfg_rpc = json!({
                                    "jsonrpc": "2.0",
                                    "id": cfg_id,
                                    "method": "session/set_config_option",
                                    "params": {
                                        "sessionId": sid,
                                        "configId": "thought_level",
                                        "value": eff_str
                                    }
                                });
                                let _ = write_rpc(&stdin, cfg_rpc).await;
                            }
                        }

                        if let Some(mode_val) = select_acp_mode_value(
                            req.execution_mode.as_deref(),
                            &mode_opt_values,
                        ) {
                            let cfg_id = next_id.fetch_add(1, Ordering::SeqCst);
                            pending_cfg_ids.insert(cfg_id);
                            let mode_rpc = json!({
                                "jsonrpc": "2.0",
                                "id": cfg_id,
                                "method": "session/set_config_option",
                                "params": {
                                    "sessionId": sid,
                                    "configId": "mode",
                                    "value": mode_val
                                }
                            });
                            let _ = write_rpc(&stdin, mode_rpc).await;
                        }

                        if pending_cfg_ids.is_empty() {
                            let prompt_id = next_id.fetch_add(1, Ordering::SeqCst);
                            pending_prompt_req_id = Some(prompt_id);
                            stage = 3;
                            handshake_deadline = None;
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
                            if let Err(err) = write_rpc(&stdin, prompt_rpc).await {
                                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                    message: format!("ACP prompt write failed: {err}"),
                                }));
                                emitted_done = true;
                                break;
                            }
                        } else {
                            stage = 2;
                            handshake_deadline =
                                Some(tokio::time::Instant::now() + ACP_HANDSHAKE_TIMEOUT);
                        }
                    } else if stage == 2
                        && let Some(rid) = resp_id
                        && pending_cfg_ids.remove(&rid)
                    {
                        if pending_cfg_ids.is_empty()
                            && let Some(ref sid) = active_session_id
                        {
                            let prompt_id = next_id.fetch_add(1, Ordering::SeqCst);
                            pending_prompt_req_id = Some(prompt_id);
                            stage = 3;
                            handshake_deadline = None;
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
                            if let Err(err) = write_rpc(&stdin, prompt_rpc).await {
                                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                                    message: format!("ACP prompt write failed: {err}"),
                                }));
                                emitted_done = true;
                                break;
                            }
                        }
                    } else if stage == 3 && resp_id == pending_prompt_req_id {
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
                    format!("{} ACP exited unexpectedly before completing the turn", req.engine)
                } else {
                    format!("{} ACP exited unexpectedly: {stderr_msg}", req.engine)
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
    fn resolves_acp_antigravity_hydrogen_medium() {
        let mut agy_opts = std::collections::HashSet::new();
        agy_opts.insert("gemini-4-hydrogen-low".to_owned());
        agy_opts.insert("gemini-4-hydrogen-medium".to_owned());
        agy_opts.insert("gemini-4-hydrogen-high".to_owned());
        agy_opts.insert("gemini-4-hydrogen-xhigh".to_owned());

        assert_eq!(
            resolve_acp_model_option(
                EngineKind::Antigravity,
                Some("Hydrogen Medium"),
                None,
                None,
                &agy_opts,
                false,
            ),
            Some("gemini-4-hydrogen-medium".to_owned())
        );
        assert_eq!(
            resolve_acp_model_option(
                EngineKind::Antigravity,
                Some("gemini-4-hydrogen"),
                None,
                None,
                &agy_opts,
                false,
            ),
            Some("gemini-4-hydrogen-medium".to_owned())
        );
    }
}
