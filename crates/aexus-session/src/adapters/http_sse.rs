use std::process::Stdio;
use std::time::Duration;

use aexus_contract::{EngineKind, HostSpec, SessionEventKind, ThinkingEffort};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use uuid::Uuid;

use super::{
    AdapterEvent, TurnCommand, TurnHandle, TurnRequest, compose_prompt_with_chips,
    extract_generic_usage, extract_json_text, interrupt_and_reap_process_group,
    resolve_engine_program,
};
use crate::discovery::{augmented_path_env, clamp_effort_for_model};
use crate::process::{
    DEFAULT_KILL_GRACE, ProcessGroupHandle, build_host_command_with_spec,
    build_ssh_local_forward_command, spawn_in_process_group,
};
use crate::usage::CacheReadSemantics;

fn sse_event_matches_session(val: &Value, expected_sid: &str) -> bool {
    if expected_sid.is_empty() {
        return true;
    }
    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");
    let props = val.get("properties").unwrap_or(val);
    let candidate = props
        .get("sessionID")
        .or_else(|| props.get("sessionId"))
        .or_else(|| props.pointer("/part/sessionID"))
        .or_else(|| props.pointer("/part/sessionId"))
        .or_else(|| props.pointer("/info/sessionID"))
        .or_else(|| props.pointer("/info/sessionId"))
        .and_then(Value::as_str)
        .or_else(|| {
            if ev_type.starts_with("session.") {
                props.pointer("/info/id").and_then(Value::as_str)
            } else {
                None
            }
        });
    match candidate.map(str::trim).filter(|s| !s.is_empty()) {
        Some(found) => found == expected_sid,
        None => true,
    }
}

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
                    let input_val = state
                        .and_then(|s| s.get("input"))
                        .cloned()
                        .unwrap_or(Value::Null);
                    let has_input = !input_val.is_null()
                        && !input_val.as_object().is_some_and(|o| o.is_empty());
                    if status == "running" || (status == "pending" && has_input) {
                        events.push(AdapterEvent::Session(SessionEventKind::ToolCall {
                            call_id,
                            name,
                            input: input_val,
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
                        message: extract_http_sse_error_message(err),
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
                .map(extract_http_sse_error_message)
                .unwrap_or_else(|| "session error".to_owned());
            events.push(AdapterEvent::Session(SessionEventKind::Error {
                message: msg,
            }));
        }
        _ => {}
    }

    events
}

fn extract_http_sse_error_message(err: &Value) -> String {
    if let Some(s) = err.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        return s.to_owned();
    }
    if let Some(msg) = err
        .pointer("/data/message")
        .or_else(|| err.get("message"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Some(name) = err
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|n| !n.is_empty() && !msg.contains(n))
        {
            return format!("{name}: {msg}");
        }
        return msg.to_owned();
    }
    err.to_string()
}

pub(crate) async fn start_http_sse_turn(
    req: TurnRequest,
    host_spec: Option<HostSpec>,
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
    let prefix = if req.engine == EngineKind::Kilo {
        "KILO"
    } else {
        "OPENCODE"
    };
    let full_access = super::full_access_requested(req.execution_mode.as_deref());
    let mut env_vars = vec![
        (format!("{prefix}_SERVER_USERNAME"), "aexus".to_owned()),
        (format!("{prefix}_SERVER_PASSWORD"), password.clone()),
    ];
    if full_access {
        env_vars.push((format!("{prefix}_PERMISSION"), "{\"*\":\"allow\"}".to_owned()));
    }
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
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut pg = spawn_in_process_group(&mut cmd)
        .with_context(|| format!("failed to spawn {} serve", req.engine))?;

    let stdout = pg.child.stdout.take().context("serve stdout missing")?;
    let stderr = pg.child.stderr.take().context("serve stderr missing")?;
    let auth_header = format!(
        "Basic {}",
        base64_encode(format!("aexus:{password}").as_bytes())
    );

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TurnCommand>();
    let handle = TurnHandle::new(false, cmd_tx);

    tokio::spawn(async move {
        let mut out_lines = BufReader::new(stdout).lines();
        let mut err_lines = BufReader::new(stderr).lines();
        let mut out_done = false;
        let mut err_done = false;
        let port = match tokio::time::timeout(Duration::from_secs(8), async {
            while !out_done || !err_done {
                tokio::select! {
                    res = out_lines.next_line(), if !out_done => {
                        match res {
                            Ok(Some(line)) => {
                                if let Some(p) = extract_loopback_port(&line) {
                                    return Some(p);
                                }
                            }
                            _ => out_done = true,
                        }
                    }
                    res = err_lines.next_line(), if !err_done => {
                        match res {
                            Ok(Some(line)) => {
                                if let Some(p) = extract_loopback_port(&line) {
                                    return Some(p);
                                }
                            }
                            _ => err_done = true,
                        }
                    }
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
                let _ = pg.kill_group(Duration::from_millis(200)).await;
                return;
            }
        };

        // Continuously drain serve stdout/stderr so logging never blocks the HTTP server on pipe backpressure.
        if !out_done {
            tokio::spawn(async move {
                while let Ok(Some(_)) = out_lines.next_line().await {}
            });
        }
        if !err_done {
            tokio::spawn(async move {
                while let Ok(Some(_)) = err_lines.next_line().await {}
            });
        }

        let mut tunnel_pg: Option<ProcessGroupHandle> = None;
        let connect_port = if req.host.is_local() {
            port
        } else {
            let local_port = match std::net::TcpListener::bind(("127.0.0.1", 0))
                .and_then(|l| l.local_addr().map(|a| a.port()))
            {
                Ok(lp) => lp,
                Err(err) => {
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                        message: format!("failed to allocate local tunnel port: {err}"),
                    }));
                    let _ = pg.kill_group(Duration::from_millis(200)).await;
                    return;
                }
            };
            let mut tcmd = build_ssh_local_forward_command(
                &req.host,
                host_spec.as_ref(),
                local_port,
                port,
            );
            tcmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let mut tpg = match spawn_in_process_group(&mut tcmd) {
                Ok(h) => h,
                Err(err) => {
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                        message: format!("failed to spawn SSH tunnel for {}: {err}", req.host),
                    }));
                    let _ = pg.kill_group(Duration::from_millis(200)).await;
                    return;
                }
            };
            let mut ready = false;
            for _ in 0..30 {
                if matches!(tpg.child.try_wait(), Ok(Some(_))) {
                    break;
                }
                if TcpStream::connect(("127.0.0.1", local_port)).await.is_ok() {
                    ready = true;
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            if !ready {
                let _ = tpg.kill_group(Duration::from_millis(100)).await;
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                    message: format!("SSH local port tunnel to {}:{} failed to establish", req.host, port),
                }));
                let _ = pg.kill_group(Duration::from_millis(200)).await;
                return;
            }
            tunnel_pg = Some(tpg);
            local_port
        };

        let cleanup_tunnel = |mut tpg: Option<ProcessGroupHandle>| async move {
            if let Some(ref mut h) = tpg {
                let _ = h.kill_group(Duration::from_millis(150)).await;
            }
        };

        let dir_q = percent_encode_query(&req.cwd);

        let session_id = if let Some(existing) = req.external_session_id.clone() {
            existing
        } else {
            match http_json_request(
                connect_port,
                "POST",
                &format!("/session?directory={dir_q}"),
                &auth_header,
                Some(&json!({})),
            )
            .await
            {
                Ok(v) => {
                    let sid = v
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or("")
                        .to_owned();
                    if sid.is_empty() {
                        let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                            message: format!("{} server returned an empty session ID", req.engine),
                        }));
                        cleanup_tunnel(tunnel_pg).await;
                        let _ = pg.kill_group(Duration::from_millis(200)).await;
                        return;
                    }
                    sid
                }
                Err(err) => {
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                        message: format!("failed to create {} session: {err}", req.engine),
                    }));
                    cleanup_tunnel(tunnel_pg).await;
                    let _ = pg.kill_group(Duration::from_millis(200)).await;
                    return;
                }
            }
        };
        let _ = event_tx.send(AdapterEvent::ExternalSessionId(session_id.clone()));

        let sse_stream = match tokio::time::timeout(
            Duration::from_secs(5),
            TcpStream::connect(("127.0.0.1", connect_port)),
        )
        .await
        {
            Ok(Ok(mut s)) => {
                let req_str = format!(
                    "GET /event?directory={dir_q} HTTP/1.1\r\nHost: 127.0.0.1:{connect_port}\r\nAuthorization: {auth_header}\r\nAccept: text/event-stream\r\nConnection: keep-alive\r\n\r\n"
                );
                if let Err(err) = tokio::time::timeout(
                    Duration::from_secs(5),
                    s.write_all(req_str.as_bytes()),
                )
                .await
                .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "SSE write timed out"))
                .and_then(|r| r)
                {
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                        message: format!("SSE request write failed: {err}"),
                    }));
                    cleanup_tunnel(tunnel_pg).await;
                    let _ = pg.kill_group(Duration::from_millis(200)).await;
                    return;
                }
                s
            }
            Ok(Err(err)) => {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                    message: format!("SSE connect failed: {err}"),
                }));
                cleanup_tunnel(tunnel_pg).await;
                let _ = pg.kill_group(Duration::from_millis(200)).await;
                return;
            }
            Err(_) => {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                    message: "SSE connect timed out".to_owned(),
                }));
                cleanup_tunnel(tunnel_pg).await;
                let _ = pg.kill_group(Duration::from_millis(200)).await;
                return;
            }
        };

        let mut sse_lines = BufReader::new(sse_stream).lines();
        let sse_handshake = tokio::time::timeout(Duration::from_secs(10), async {
            let status_line = sse_lines
                .next_line()
                .await
                .ok()
                .flatten()
                .unwrap_or_default();
            let status = status_line
                .split_whitespace()
                .nth(1)
                .and_then(|c| c.parse::<u16>().ok())
                .unwrap_or(0);
            if !(200..300).contains(&status) {
                return Err(format!("SSE stream rejected ({})", status_line.trim()));
            }
            while let Ok(Some(hdr_line)) = sse_lines.next_line().await {
                if hdr_line.trim().is_empty() {
                    break;
                }
            }
            Ok(())
        })
        .await;
        match sse_handshake {
            Ok(Ok(())) => {}
            Ok(Err(msg)) => {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                    message: msg,
                }));
                cleanup_tunnel(tunnel_pg).await;
                let _ = pg.kill_group(Duration::from_millis(200)).await;
                return;
            }
            Err(_) => {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                    message: "SSE stream handshake timed out".to_owned(),
                }));
                cleanup_tunnel(tunnel_pg).await;
                let _ = pg.kill_group(Duration::from_millis(200)).await;
                return;
            }
        }

        let full_prompt = compose_prompt_with_chips(&req.prompt, &req.chips);
        let mut body = json!({
            "parts": [{ "type": "text", "text": full_prompt }]
        });
        if let Some(ref mode) = req.execution_mode
            && !full_access
            && !mode.trim().is_empty()
        {
            body["agent"] = json!(mode.trim());
        }
        if let Some(ref m) = req.model
            && let Some((prov, mid)) = m.split_once('/')
        {
            body["model"] = json!({ "providerID": prov, "modelID": mid });
        }
        let clamped_effort = req.model.as_deref().map_or(req.effort, |m| {
            clamp_effort_for_model(req.engine, m, req.effort, None)
        });
        if let Some(effort) = clamped_effort {
            let variant_str = if req.engine == EngineKind::Kilo && effort == ThinkingEffort::Off {
                "none"
            } else {
                effort.as_str()
            };
            body["variant"] = json!(variant_str);
        }
        if let Err(err) = http_json_request(
            connect_port,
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
            cleanup_tunnel(tunnel_pg).await;
            let _ = pg.kill_group(Duration::from_millis(200)).await;
            return;
        }

        let mut cmd_open = true;
        let mut accumulated_text = String::new();
        let mut emitted_done = false;
        let mut interrupted = false;
        let mut killed = false;
        let mut seen_tool_calls = std::collections::HashSet::new();
        let mut liveness_tick = tokio::time::interval(Duration::from_millis(500));
        liveness_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        liveness_tick.tick().await;
        let mut child_exited_once = false;

        loop {
            tokio::select! {
                _ = liveness_tick.tick() => {
                    let serve_dead = matches!(pg.child.try_wait(), Ok(Some(_)));
                    let tunnel_dead = tunnel_pg
                        .as_mut()
                        .is_some_and(|t| matches!(t.child.try_wait(), Ok(Some(_))));
                    if serve_dead || tunnel_dead {
                        if child_exited_once {
                            break;
                        }
                        child_exited_once = true;
                    }
                }
                maybe_cmd = cmd_rx.recv(), if cmd_open => {
                    match maybe_cmd {
                        Some(TurnCommand::Interrupt) => {
                            interrupted = true;
                            let _ = tokio::time::timeout(
                                Duration::from_millis(100),
                                http_json_request(
                                    connect_port,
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
                        None => {
                            cmd_open = false;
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
                        if let Ok(v) = serde_json::from_str::<Value>(data) {
                            if !sse_event_matches_session(&v, &session_id) {
                                continue;
                            }
                            if v.get("type").and_then(Value::as_str) == Some("permission.asked")
                                && let Some(perm_id) = v.get("properties").and_then(|p| p.get("id")).and_then(Value::as_str)
                            {
                                let _ = http_json_request(
                                    connect_port,
                                    "POST",
                                    &format!("/permission/{perm_id}/reply?directory={dir_q}"),
                                    &auth_header,
                                    Some(&json!({ "reply": if full_access { "always" } else { "reject" } })),
                                ).await;
                                continue;
                            }
                        }

                        for ev in parse_http_sse_event(req.engine, data) {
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
        }

        cleanup_tunnel(tunnel_pg).await;
        if killed {
            let _ = pg.kill_group(DEFAULT_KILL_GRACE).await;
        } else {
            interrupt_and_reap_process_group(&mut pg).await;
        }
        if !emitted_done {
            if killed || interrupted {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                    text: accumulated_text,
                    stop_reason: Some("cancelled".to_owned()),
                }));
            } else {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                    message: format!("{} server closed SSE stream unexpectedly", req.engine),
                }));
            }
        }
    });

    Ok(handle)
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
    let mut stream = tokio::time::timeout(
        Duration::from_secs(5),
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    .map_err(|_| anyhow::anyhow!("HTTP connect timeout on {method} {path}"))??;
    let body_bytes = body.map(|b| b.to_string()).unwrap_or_default();
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: {auth_header}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body_bytes}",
        body_bytes.len()
    );
    let resp = tokio::time::timeout(Duration::from_secs(15), async {
        stream.write_all(req.as_bytes()).await?;
        stream.flush().await?;
        let mut buf = Vec::new();
        (&mut stream).take(4 * 1024 * 1024).read_to_end(&mut buf).await?;
        Ok::<Vec<u8>, std::io::Error>(buf)
    })
    .await
    .map_err(|_| anyhow::anyhow!("HTTP request timeout on {method} {path}"))??;
    parse_http_json_response(&resp)
}

fn decode_http_chunked_body(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut idx = 0usize;
    while idx < raw.len() {
        let Some(rel_end) = raw[idx..].windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_line = std::str::from_utf8(&raw[idx..idx + rel_end]).unwrap_or("");
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let Ok(chunk_len) = usize::from_str_radix(hex_part, 16) else {
            break;
        };
        idx += rel_end + 2;
        if chunk_len == 0 {
            break;
        }
        let end = (idx + chunk_len).min(raw.len());
        out.extend_from_slice(&raw[idx..end]);
        idx = end;
        if raw.get(idx..idx + 2) == Some(b"\r\n") {
            idx += 2;
        }
    }
    out
}

fn parse_http_json_response(resp: &[u8]) -> Result<Value> {
    let Some(sep) = resp.windows(4).position(|w| w == b"\r\n\r\n") else {
        let line = String::from_utf8_lossy(resp);
        anyhow::bail!("malformed HTTP response: {}", line.trim());
    };
    let head_str = String::from_utf8_lossy(&resp[..sep]);
    let raw_body = &resp[sep + 4..];
    let status_code = head_str
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .unwrap_or(0);
    let is_chunked = head_str.lines().any(|line| {
        line.split_once(':').is_some_and(|(k, v)| {
            k.trim().eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
        })
    });
    let decoded_vec = if is_chunked {
        Some(decode_http_chunked_body(raw_body))
    } else {
        None
    };
    let body_bytes = decoded_vec.as_deref().unwrap_or(raw_body);
    let body_str = String::from_utf8_lossy(body_bytes);
    let trimmed = body_str.trim();
    if status_code >= 400 || status_code == 0 {
        let detail = if trimmed.is_empty() {
            head_str
                .lines()
                .next()
                .unwrap_or("HTTP error")
                .trim()
                .to_owned()
        } else {
            trimmed.chars().take(300).collect()
        };
        anyhow::bail!("HTTP {status_code}: {detail}");
    }
    if trimmed.is_empty() {
        return Ok(Value::Null);
    }
    Ok(serde_json::from_str(trimmed).unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_http_sse_delta_event() {
        let sse = r#"{"type":"message.part.delta","properties":{"delta":"chunk","field":"text"}}"#;
        let evs = parse_http_sse_event(EngineKind::Kilo, sse);
        assert!(matches!(
            &evs[0],
            AdapterEvent::Session(SessionEventKind::AssistantDelta { text, is_thinking: false }) if text == "chunk"
        ));

        let chunked_resp = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n14\r\n{\"id\":\"ses_chunked\"}\r\n0\r\n\r\n";
        let parsed = parse_http_json_response(chunked_resp).expect("decode chunked JSON");
        assert_eq!(parsed.get("id").and_then(Value::as_str), Some("ses_chunked"));

        let err_resp = b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 12\r\n\r\ninvalid auth";
        assert!(parse_http_json_response(err_resp).is_err());

        let other_sess: Value = serde_json::from_str(
            r#"{"type":"message.part.delta","properties":{"sessionID":"ses_other","delta":"leak"}}"#, 
        ).unwrap();
        assert!(!sse_event_matches_session(&other_sess, "ses_mine"));
        assert!(sse_event_matches_session(&other_sess, "ses_other"));

        let structured_err = r#"{"type":"session.error","properties":{"error":{"name":"ProviderAuthError","data":{"message":"Invalid API key"}}}}"#;
        let err_evs = parse_http_sse_event(EngineKind::Opencode, structured_err);
        assert!(matches!(
            &err_evs[0],
            AdapterEvent::Session(SessionEventKind::Error { message })
                if message == "ProviderAuthError: Invalid API key"
        ));
    }
}
