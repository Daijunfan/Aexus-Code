//! Built-in interactive DSH TTY bridge (`aexus-code internal dsh-tui`) used as Tier 2 native PTY
//! host for DSH 0.2.2-rc.1 when no `$DSH_HOME/profiles/tui` profile is installed.
//!
//! Drives `dsh --profile acp` over JSON-RPC 2.0 stdio with automatic fallback to
//! `dsh --profile headless` if ACP initialization fails.

use std::io::{self, BufRead, Write};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use aexus_contract::EngineKind;
use aexus_session::{
    augmented_path_env, discover_local_sessions_for_engine, load_discovered_history,
    resolve_binary, subprocess_proxy_env,
};
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

/// Options for the built-in DSH interactive TTY bridge.
#[derive(Debug, Clone)]
pub struct DshTuiOptions {
    pub cwd: String,
    pub session_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mode: Option<String>,
}

/// Runs the interactive DSH TTY REPL loop.
pub async fn run_dsh_tui(opts: DshTuiOptions) -> Result<()> {
    let dsh_bin = resolve_binary("dsh")
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "dsh".to_owned());

    print_banner(&opts);
    if let Some(ref sid) = opts.session_id {
        replay_local_dsh_history(sid);
    }

    let mut acp_client = match DshAcpBridge::spawn(&dsh_bin, &opts).await {
        Ok(client) => Some(client),
        Err(err) => {
            let _ = writeln!(
                io::stderr(),
                "[dsh-tui] ACP handshake unavailable ({err}); falling back to `dsh --profile headless`"
            );
            None
        }
    };

    let mut current_session_id = acp_client
        .as_ref()
        .and_then(|c| c.session_id.clone())
        .or_else(|| opts.session_id.clone());

    let (line_tx, mut line_rx) = tokio::sync::mpsc::unbounded_channel::<Option<String>>();
    std::thread::spawn(move || {
        let stdin = io::stdin();
        let mut locked = stdin.lock();
        let mut buf = String::new();
        loop {
            buf.clear();
            match locked.read_line(&mut buf) {
                Ok(0) => {
                    let _ = line_tx.send(None);
                    break;
                }
                Ok(_) => {
                    let _ = line_tx.send(Some(buf.clone()));
                }
                Err(_) => {
                    let _ = line_tx.send(None);
                    break;
                }
            }
        }
    });

    loop {
        print_prompt();
        let Some(maybe_line) = line_rx.recv().await else {
            break;
        };
        let Some(raw_line) = maybe_line else {
            break;
        };
        let prompt = raw_line.trim();
        if prompt.is_empty() {
            continue;
        }
        match prompt {
            "/exit" | "/quit" => break,
            "/clear" => {
                let _ = write!(io::stdout(), "\x1b[2J\x1b[H");
                let _ = io::stdout().flush();
                continue;
            }
            _ => {}
        }

        if let Some(ref mut acp) = acp_client {
            if let Err(err) = acp.prompt(prompt).await {
                let _ = writeln!(io::stderr(), "\n[dsh-tui] ACP error: {err}");
            }
            let _ = writeln!(io::stdout());
            let _ = io::stdout().flush();
        } else {
            match run_headless_turn(&dsh_bin, &opts.cwd, current_session_id.as_deref(), prompt)
                .await
            {
                Ok(maybe_sid) => {
                    if current_session_id.is_none() {
                        current_session_id = maybe_sid;
                    }
                }
                Err(err) => {
                    let _ = writeln!(io::stderr(), "[dsh-tui] error: {err}");
                }
            }
        }
    }

    if let Some(mut acp) = acp_client {
        acp.shutdown().await;
    }
    Ok(())
}

fn print_banner(opts: &DshTuiOptions) {
    let mut out = io::stdout().lock();
    let _ = writeln!(out, "\x1b[1;36mAexus DSH Interactive Bridge\x1b[0m");
    let _ = writeln!(
        out,
        "  cwd: {}  session: {}",
        opts.cwd,
        opts.session_id.as_deref().unwrap_or("(new)"),
    );
    let _ = writeln!(out, "  commands: /clear  /exit  (Ctrl+D to quit)\n");
    let _ = out.flush();
}

fn print_prompt() {
    let mut out = io::stdout().lock();
    let _ = write!(out, "\x1b[1;32mdsh>\x1b[0m ");
    let _ = out.flush();
}

fn replay_local_dsh_history(session_id: &str) {
    let source = discover_local_sessions_for_engine(EngineKind::Dsh, None)
        .into_iter()
        .find(|session| session.external_session_id == session_id)
        .and_then(|session| session.source_path);
    if let Ok(messages) = load_discovered_history(EngineKind::Dsh, session_id, source.as_deref()) {
        let tail: Vec<_> = messages
            .iter()
            .rev()
            .take(6)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        if !tail.is_empty() {
            let mut out = io::stdout().lock();
            let _ = writeln!(out, "\x1b[2m--- recent history ({} messages) ---\x1b[0m", messages.len());
            for msg in tail {
                let role = format!("{:?}", msg.role).to_ascii_lowercase();
                let preview = msg.text.trim();
                if !preview.is_empty() {
                    let clipped: String = preview.chars().take(160).collect();
                    let _ = writeln!(out, "\x1b[2m[{role}] {clipped}\x1b[0m");
                }
            }
            let _ = writeln!(out, "\x1b[2m------------------------------------\x1b[0m\n");
            let _ = out.flush();
        }
    }
}

struct DshAcpBridge {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    session_id: Option<String>,
}

impl DshAcpBridge {
    async fn spawn(dsh_bin: &str, opts: &DshTuiOptions) -> Result<Self> {
        let mut cmd = Command::new(dsh_bin);
        cmd.args(["--profile", "acp"])
            .env_remove("CLAUDECODE")
            .env("PATH", augmented_path_env())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        for (k, v) in subprocess_proxy_env() {
            cmd.env(k, v);
        }
        if Path::new(&opts.cwd).is_dir() {
            cmd.current_dir(&opts.cwd);
        }
        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to spawn `{dsh_bin} --profile acp`"))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing dsh stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing dsh stdout"))?;

        let mut bridge = Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            next_id: 1,
            session_id: None,
        };

        let init_req = build_acp_request(
            bridge.take_id(),
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": { "name": "aexus-code", "version": env!("CARGO_PKG_VERSION") }
            }),
        );
        let _ = bridge.rpc_call(init_req, Duration::from_secs(10)).await?;

        let sid = if let Some(ref existing) = opts.session_id {
            let load_req = build_acp_request(
                bridge.take_id(),
                "session/load",
                json!({ "sessionId": existing, "cwd": opts.cwd, "mcpServers": [] }),
            );
            bridge.rpc_call(load_req, Duration::from_secs(10)).await?;
            existing.clone()
        } else {
            bridge.create_new_session(&opts.cwd).await?
        };
        bridge.session_id = Some(sid.clone());

        if let Some(ref model) = opts.model {
            let req = build_acp_request(
                bridge.take_id(),
                "session/set_config_option",
                json!({ "sessionId": sid, "configId": "model", "value": model }),
            );
            let _ = bridge.rpc_call(req, Duration::from_secs(5)).await;
        }
        if let Some(ref mode) = opts.mode {
            let req = build_acp_request(
                bridge.take_id(),
                "session/set_mode",
                json!({ "sessionId": sid, "modeId": mode }),
            );
            let _ = bridge.rpc_call(req, Duration::from_secs(5)).await;
        }

        Ok(bridge)
    }

    fn take_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    async fn create_new_session(&mut self, cwd: &str) -> Result<String> {
        let req = build_acp_request(
            self.take_id(),
            "session/new",
            json!({ "cwd": cwd, "mcpServers": [] }),
        );
        let res = self.rpc_call(req, Duration::from_secs(10)).await?;
        res.get("sessionId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .ok_or_else(|| anyhow::anyhow!("ACP session/new returned no sessionId"))
    }

    async fn rpc_call(&mut self, req: Value, timeout: Duration) -> Result<Value> {
        let req_id = req.get("id").and_then(Value::as_u64).unwrap_or(0);
        let mut encoded = serde_json::to_string(&req)?;
        encoded.push('\n');
        self.stdin.write_all(encoded.as_bytes()).await?;
        self.stdin.flush().await?;

        let fut = async {
            let mut line = String::new();
            loop {
                line.clear();
                let n = self.stdout.read_line(&mut line).await?;
                if n == 0 {
                    bail!("dsh ACP process exited unexpectedly");
                }
                let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                if let Some(delta) = extract_acp_text_delta(&msg) {
                    let mut out = io::stdout().lock();
                    let _ = write!(out, "{delta}");
                    let _ = out.flush();
                }
                if msg.get("id").and_then(Value::as_u64) == Some(req_id) {
                    if let Some(err) = msg.get("error") {
                        bail!("ACP error: {err}");
                    }
                    return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
                }
            }
        };
        tokio::time::timeout(timeout, fut)
            .await
            .map_err(|_| anyhow::anyhow!("timed out waiting for dsh ACP response"))?
    }

    async fn prompt(&mut self, text: &str) -> Result<()> {
        let sid = self
            .session_id
            .clone()
            .ok_or_else(|| anyhow::anyhow!("no active ACP session"))?;
        let req = build_acp_request(
            self.take_id(),
            "session/prompt",
            json!({
                "sessionId": sid,
                "prompt": [{ "type": "text", "text": text }]
            }),
        );
        let _ = self.rpc_call(req, Duration::from_secs(600)).await?;
        Ok(())
    }

    async fn shutdown(&mut self) {
        let _ = self.child.kill().await;
    }
}

async fn run_headless_turn(
    dsh_bin: &str,
    cwd: &str,
    session_id: Option<&str>,
    prompt: &str,
) -> Result<Option<String>> {
    let mut cmd = Command::new(dsh_bin);
    cmd.args(["--profile", "headless"])
        .env_remove("CLAUDECODE")
        .env("PATH", augmented_path_env())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in subprocess_proxy_env() {
        cmd.env(k, v);
    }
    if Path::new(cwd).is_dir() {
        cmd.current_dir(cwd);
    }
    if let Some(sid) = session_id {
        cmd.args(["--session-id", sid]);
    }
    cmd.arg(prompt);

    let output = cmd
        .output()
        .await
        .with_context(|| format!("failed to spawn `{dsh_bin} --profile headless`"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stdout.is_empty() {
        let _ = writeln!(io::stdout(), "{}", stdout.trim_end());
    }
    if !output.status.success() {
        bail!(
            "dsh headless exited with {:?}: {}",
            output.status.code(),
            stderr.trim()
        );
    }
    Ok(session_id.map(ToOwned::to_owned))
}

/// Builds a JSON-RPC 2.0 ACP request frame.
pub fn build_acp_request(id: u64, method: &str, params: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    })
}

/// Extracts assistant text delta chunks from an ACP `session/update` notification frame.
pub fn extract_acp_text_delta(msg: &Value) -> Option<&str> {
    if msg.get("method").and_then(Value::as_str) != Some("session/update") {
        return None;
    }
    let update = msg.get("params")?.get("update")?;
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !matches!(
        kind,
        "agent_message_chunk" | "assistant_delta" | "agent_thought_chunk"
    ) {
        return None;
    }
    update
        .get("content")
        .and_then(|c| c.get("text"))
        .or_else(|| update.get("text"))
        .and_then(Value::as_str)
}
