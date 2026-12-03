//! Async NDJSON JSON-RPC 2.0 client for the Node.js `aexus-exthost` child process.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use aexus_contract::{EngineKind, ThemeKind};
use anyhow::{Context, Result, anyhow};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio::time::{Duration, timeout};
use tracing::{debug, warn};

/// Result returned by `exthost.openEngineSession`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenEngineSessionResult {
    #[serde(default)]
    pub ok: bool,
    pub webview_id: Option<String>,
    pub extension_id: Option<String>,
    pub html_url: Option<String>,
    pub title: Option<String>,
    pub error: Option<String>,
}

/// Inbound notifications/requests received from `aexus-exthost`.
#[derive(Clone, Debug)]
pub enum ExtHostInboundEvent {
    WebviewCreate { webview_id: String, extension_id: String, title: String, tab_id: Option<String> },
    WebviewSetHtml { webview_id: String, html_url: String },
    WebviewSetTitle { webview_id: String, title: String },
    WebviewReveal { webview_id: String },
    WebviewPostMessage { webview_id: String, message: Value },
    WebviewNativeSession { webview_id: String, native_id: String },
    WebviewDispose { webview_id: String },
    EditorOpenFile { path: String, line: Option<u32>, column: Option<u32> },
    EditorOpenDiff { left_path: String, right_path: String, title: Option<String> },
    EnvOpenExternal { uri: String },
    LogOutput { channel: String, level: String, text: String },
    Exited { reason: String },
}

/// Decoded single NDJSON JSON-RPC 2.0 frame.
#[derive(Clone, Debug, PartialEq)]
pub enum RpcFrame {
    Response { id: u64, result: Option<Value>, error: Option<String> },
    Request { id: Value, method: String, params: Value },
    Notification { method: String, params: Value },
}

pub fn encode_rpc_request(id: u64, method: &str, params: Value) -> Result<String> {
    let mut s = serde_json::to_string(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
    s.push('\n');
    Ok(s)
}

pub fn encode_rpc_notification(method: &str, params: Value) -> Result<String> {
    let mut s = serde_json::to_string(&json!({ "jsonrpc": "2.0", "method": method, "params": params }))?;
    s.push('\n');
    Ok(s)
}

pub fn encode_rpc_response(id: &Value, result: Value) -> Result<String> {
    let mut s = serde_json::to_string(&json!({ "jsonrpc": "2.0", "id": id, "result": result }))?;
    s.push('\n');
    Ok(s)
}

pub fn decode_rpc_line(line: &str) -> Result<RpcFrame> {
    let v: Value = serde_json::from_str(line.trim()).context("invalid JSON-RPC line")?;
    if let Some(method) = v.get("method").and_then(Value::as_str) {
        let params = v.get("params").cloned().unwrap_or(Value::Null);
        return Ok(match v.get("id") {
            Some(id) => RpcFrame::Request { id: id.clone(), method: method.to_string(), params },
            None => RpcFrame::Notification { method: method.to_string(), params },
        });
    }
    if let Some(id) = v.get("id").and_then(Value::as_u64) {
        let error = v.get("error").map(|e| {
            e.get("message")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| e.to_string())
        });
        return Ok(RpcFrame::Response { id, result: v.get("result").cloned(), error });
    }
    Err(anyhow!("unrecognized JSON-RPC frame: {line}"))
}

pub fn file_uri_to_path(uri: &str) -> String {
    if let Some(rest) = uri.strip_prefix("file://") {
        let stripped = rest.strip_prefix("localhost").unwrap_or(rest);
        let path_part = stripped.split(['?', '#']).next().unwrap_or(stripped);
        let decoded = percent_decode(path_part);
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            return decoded[1..].to_string();
        }
        decoded
    } else {
        uri.split(['?', '#']).next().unwrap_or(uri).to_string()
    }
}

/// Parses 1-based `(line, column)` anchors from a URI fragment or query string
/// (e.g. `#L42`, `#L42C5`, `#L42-L50`, `#42:5`, `#42,5`, `?line=42&column=5`).
pub fn parse_uri_line_col(uri: &str) -> (Option<u32>, Option<u32>) {
    if let Some((_, frag)) = uri.split_once('#') {
        let f = frag.trim();
        let body = f.strip_prefix('L').or_else(|| f.strip_prefix('l')).unwrap_or(f);
        let first_span = body.split('-').next().unwrap_or(body);
        if let Some((l_str, c_part)) = first_span
            .split_once([':', ','])
            .or_else(|| first_span.split_once('C'))
            .or_else(|| first_span.split_once('c'))
        {
            let line = l_str.trim().parse::<u32>().ok().filter(|&v| v > 0);
            let col = c_part.trim().parse::<u32>().ok().filter(|&v| v > 0);
            if line.is_some() {
                return (line, col);
            }
        } else if let Ok(line) = first_span.trim().parse::<u32>()
            && line > 0
        {
            return (Some(line), None);
        }
    }
    if let Some((_, query_part)) = uri.split_once('?') {
        let query = query_part.split('#').next().unwrap_or(query_part);
        let mut q_line = None;
        let mut q_col = None;
        for pair in query.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                match k {
                    "line" => q_line = v.parse::<u32>().ok().filter(|&n| n > 0),
                    "column" | "col" => q_col = v.parse::<u32>().ok().filter(|&n| n > 0),
                    _ => {}
                }
            }
        }
        if q_line.is_some() || q_col.is_some() {
            return (q_line, q_col);
        }
    }
    (None, None)
}

pub fn path_to_file_uri(path: &str) -> String {
    if path.starts_with("file://") {
        return path.to_string();
    }
    let normalized = path.replace('\\', "/");
    let bytes = normalized.as_bytes();
    let mut out = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        String::from("file:///")
    } else {
        String::from("file://")
    };
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    for &b in bytes {
        if b >= 0x80 || b <= 0x1F || matches!(b, b' ' | b'#' | b'?' | b'%' | b'[' | b']') {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0F) as usize] as char);
        } else {
            out.push(b as char);
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Normalizes a `(first, second)` workspace tuple into `(path, name)`.
/// Accepts both `(path, name)` and `(name, path)` (as passed by `aexus-ui`/`aexus-app`).
pub fn normalize_workspace_folder<'a>(first: &'a str, second: &'a str) -> (&'a str, &'a str) {
    let looks_like_path = |s: &str| {
        s.starts_with('/')
            || s.starts_with("file://")
            || (s.len() >= 3 && s.as_bytes()[1] == b':')
    };
    if !looks_like_path(first) && looks_like_path(second) {
        (second, first)
    } else {
        (first, second)
    }
}

/// Builds an augmented PATH string including common Node.js and agent CLI installation locations.
pub fn build_augmented_path() -> String {
    let mut dirs_list: Vec<PathBuf> = Vec::new();
    if let Some(home) = dirs::home_dir() {
        dirs_list.push(home.join(".local/node-current/bin"));
        dirs_list.push(home.join(".fnm/aliases/default/bin"));
        collect_versioned_bins(&home.join(".nvm/versions/node"), "bin", &mut dirs_list);
        collect_versioned_bins(&home.join(".fnm/node-versions"), "installation/bin", &mut dirs_list);
        dirs_list.push(home.join(".local/bin"));
        dirs_list.push(home.join(".opencode/bin"));
        dirs_list.push(home.join(".cargo/bin"));
        dirs_list.push(home.join(".bun/bin"));
        dirs_list.push(home.join("go/bin"));
        dirs_list.push(home.join(".npm-global/bin"));
    }
    dirs_list.push(PathBuf::from("/opt/homebrew/bin"));
    dirs_list.push(PathBuf::from("/opt/homebrew/sbin"));
    dirs_list.push(PathBuf::from("/usr/local/bin"));
    dirs_list.push(PathBuf::from("/usr/local/sbin"));
    if let Ok(existing) = std::env::var("PATH") {
        dirs_list.extend(std::env::split_paths(&existing).filter(|p| !p.as_os_str().is_empty()));
    }
    let mut deduped: Vec<PathBuf> = Vec::with_capacity(dirs_list.len());
    for dir in dirs_list {
        if !deduped.contains(&dir) {
            deduped.push(dir);
        }
    }
    std::env::join_paths(deduped)
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn collect_versioned_bins(root: &Path, suffix: &str, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(root) else { return };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_dir())
        .collect();
    dirs.sort();
    dirs.reverse();
    for d in dirs {
        let bin = d.join(suffix);
        if bin.is_dir() {
            out.push(bin);
        }
    }
}

/// Resolves the `node` executable across augmented standard macOS/Unix paths.
pub fn resolve_node_binary() -> Option<PathBuf> {
    std::env::split_paths(&build_augmented_path())
        .map(|dir| dir.join("node"))
        .find(|p| p.is_file())
}

#[cfg(target_os = "macos")]
fn detect_system_http_proxy() -> Option<String> {
    let out = std::process::Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut enabled = false;
    let mut host: Option<String> = None;
    let mut port: Option<String> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim();
            let val = v.trim();
            match key {
                "HTTPSEnable" | "HTTPEnable" if val == "1" => enabled = true,
                "HTTPSProxy" => host = Some(val.to_string()),
                "HTTPSPort" => port = Some(val.to_string()),
                "HTTPProxy" if host.is_none() => host = Some(val.to_string()),
                "HTTPPort" if port.is_none() => port = Some(val.to_string()),
                _ => {}
            }
        }
    }
    if enabled && let (Some(h), Some(p)) = (host, port) && !h.is_empty() && !p.is_empty() {
        Some(format!("http://{h}:{p}"))
    } else {
        None
    }
}

#[cfg(not(target_os = "macos"))]
fn detect_system_http_proxy() -> Option<String> {
    None
}

/// Resolves `assets/exthost/main.js` from `AEXUS_EXTHOST_DIR`, app bundle `Resources/exthost`,
/// current working directory, or workspace dev layout.
pub fn resolve_exthost_entry() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(dir) = std::env::var("AEXUS_EXTHOST_DIR") {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            candidates.push(if p.is_file() { p } else { p.join("main.js") });
        }
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(macos_dir) = exe.parent()
    {
        if let Some(contents_dir) = macos_dir.parent() {
            candidates.push(contents_dir.join("Resources/exthost/main.js"));
        }
        candidates.push(macos_dir.join("assets/exthost/main.js"));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("assets/exthost/main.js"));
    }
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../assets/exthost/main.js"));
    candidates.into_iter().find(|p| p.is_file())
}

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>;

/// Manages a running `node assets/exthost/main.js` child process over NDJSON JSON-RPC 2.0.
pub struct ExtHostClient {
    stdin: Arc<Mutex<ChildStdin>>,
    pending: PendingMap,
    next_id: AtomicU64,
    alive: Arc<AtomicBool>,
    #[cfg_attr(not(unix), allow(dead_code))]
    child_pid: Option<u32>,
    _child: Mutex<Option<Child>>,
}

impl ExtHostClient {
    pub fn spawn(
        rt: &tokio::runtime::Handle,
        inbound_tx: mpsc::UnboundedSender<ExtHostInboundEvent>,
    ) -> Result<Self> {
        let node = resolve_node_binary()
            .ok_or_else(|| anyhow!("node binary not found in augmented PATH"))?;
        let entry = resolve_exthost_entry()
            .ok_or_else(|| anyhow!("aexus-exthost entry main.js not found"))?;
        Self::spawn_with_paths(rt, &node, &entry, inbound_tx)
    }

    pub fn spawn_with_paths(
        rt: &tokio::runtime::Handle,
        node_bin: &Path,
        entry_script: &Path,
        inbound_tx: mpsc::UnboundedSender<ExtHostInboundEvent>,
    ) -> Result<Self> {
        let mut cmd = Command::new(node_bin);
        cmd.arg(entry_script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env_remove("CLAUDECODE")
            .env_remove("CLAUDE_CODE_CHILD_SESSION")
            .env("PATH", build_augmented_path())
            .env("NODE_USE_ENV_PROXY", "1")
            .env("LANG", "en_US.UTF-8")
            .env("LC_ALL", "en_US.UTF-8")
            .kill_on_drop(true);
        if std::env::var_os("HTTPS_PROXY").is_none()
            && std::env::var_os("https_proxy").is_none()
            && let Some(proxy_url) = detect_system_http_proxy()
        {
            cmd.env("HTTP_PROXY", &proxy_url)
                .env("HTTPS_PROXY", &proxy_url)
                .env("http_proxy", &proxy_url)
                .env("https_proxy", &proxy_url);
        }
        let merged_no_proxy = build_loopback_no_proxy();
        cmd.env("NO_PROXY", &merged_no_proxy)
            .env("no_proxy", &merged_no_proxy);
        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd.spawn().with_context(|| {
            format!("failed to spawn {} {}", node_bin.display(), entry_script.display())
        })?;
        let child_pid = child.id();
        let stdin = Arc::new(Mutex::new(
            child.stdin.take().ok_or_else(|| anyhow!("exthost child stdin unavailable"))?,
        ));
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("exthost child stdout unavailable"))?;
        let stderr = child.stderr.take();
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));

        let (r_stdin, r_pending, r_alive) = (Arc::clone(&stdin), Arc::clone(&pending), Arc::clone(&alive));
        rt.spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                match decode_rpc_line(&line) {
                    Ok(RpcFrame::Response { id, result, error }) => {
                        if let Some(tx) = r_pending.lock().await.remove(&id) {
                            let _ = tx.send(match error {
                                Some(msg) => Err(anyhow!(msg)),
                                None => Ok(result.unwrap_or(Value::Null)),
                            });
                        }
                    }
                    Ok(RpcFrame::Notification { method, params }) => {
                        dispatch_inbound(&method, &params, &inbound_tx);
                    }
                    Ok(RpcFrame::Request { id, method, params }) => {
                        let reply = handle_inbound_request(&method, &params, &inbound_tx);
                        if let Ok(encoded) = encode_rpc_response(&id, reply) {
                            let mut guard = r_stdin.lock().await;
                            let _ = guard.write_all(encoded.as_bytes()).await;
                            let _ = guard.flush().await;
                        }
                    }
                    Err(err) => debug!(target: "aexus_webview::exthost", "non-RPC stdout: {err}"),
                }
            }
            r_alive.store(false, Ordering::Release);
            for (_, tx) in r_pending.lock().await.drain() {
                let _ = tx.send(Err(anyhow!("aexus-exthost process exited unexpectedly")));
            }
            let _ = inbound_tx.send(ExtHostInboundEvent::Exited {
                reason: "aexus-exthost stdout closed".to_string(),
            });
        });

        if let Some(stderr) = stderr {
            rt.spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    debug!(target: "aexus_webview::exthost_stderr", "{line}");
                }
            });
        }

        Ok(Self {
            stdin,
            pending,
            next_id: AtomicU64::new(1),
            alive,
            child_pid,
            _child: Mutex::new(Some(child)),
        })
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }

    pub async fn request(&self, method: &str, params: Value, wait: Duration) -> Result<Value> {
        if !self.is_alive() {
            return Err(anyhow!("aexus-exthost process is not running"));
        }
        let id = self.next_id.fetch_add(1, Ordering::AcqRel);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let encoded = encode_rpc_request(id, method, params)?;
        {
            let mut stdin = self.stdin.lock().await;
            if let Err(err) = stdin.write_all(encoded.as_bytes()).await {
                self.pending.lock().await.remove(&id);
                return Err(err.into());
            }
            let _ = stdin.flush().await;
        }
        match timeout(wait, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(anyhow!("exthost request `{method}` cancelled")),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(anyhow!("exthost request `{method}` timed out after {}ms", wait.as_millis()))
            }
        }
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<()> {
        if !self.is_alive() {
            return Ok(());
        }
        let encoded = encode_rpc_notification(method, params)?;
        let mut stdin = self.stdin.lock().await;
        stdin.write_all(encoded.as_bytes()).await?;
        let _ = stdin.flush().await;
        Ok(())
    }

    pub async fn init(
        &self,
        workspaces: &[(String, String)],
        storage_root: &Path,
        theme_kind: ThemeKind,
    ) -> Result<Value> {
        let folders: Vec<Value> = workspaces
            .iter()
            .map(|(a, b)| {
                let (p, n) = normalize_workspace_folder(a, b);
                json!({ "uri": path_to_file_uri(p), "name": n })
            })
            .collect();
        let mut ext_dirs = Vec::new();
        if let Some(home) = dirs::home_dir() {
            ext_dirs.push(home.join(".vscode/extensions").to_string_lossy().into_owned());
            ext_dirs.push(home.join(".aexus-code/extensions").to_string_lossy().into_owned());
        }
        self.request(
            "exthost.init",
            json!({
                "workspaceFolders": folders,
                "extensionDirs": ext_dirs,
                "storageRoot": storage_root.to_string_lossy(),
                "themeKind": theme_kind_str(theme_kind),
                "locale": "en",
                "appName": "Aexus Code",
            }),
            Duration::from_secs(15),
        )
        .await
    }

    pub async fn open_engine_session(
        &self,
        session_id: &str,
        tab_id: &str,
        engine: EngineKind,
        cwd: &str,
        external_session_id: Option<&str>,
        title: &str,
        read_only: bool,
    ) -> Result<OpenEngineSessionResult> {
        let value = self
            .request(
                "exthost.openEngineSession",
                json!({
                    "sessionId": session_id,
                    "tabId": tab_id,
                    "engine": engine.as_str(),
                    "cwd": cwd,
                    "externalSessionId": external_session_id,
                    "title": title,
                    "readOnly": read_only,
                    "timeoutMs": 15000,
                }),
                Duration::from_secs(30),
            )
            .await?;
        serde_json::from_value(value).context("failed to decode openEngineSession result")
    }

    pub async fn set_workspace_folders(&self, workspaces: &[(String, String)]) -> Result<()> {
        let folders: Vec<Value> = workspaces
            .iter()
            .map(|(a, b)| {
                let (p, n) = normalize_workspace_folder(a, b);
                json!({ "uri": path_to_file_uri(p), "name": n })
            })
            .collect();
        let _ = self
            .request("exthost.setWorkspaceFolders", json!({ "workspaceFolders": folders }), Duration::from_secs(5))
            .await?;
        Ok(())
    }

    pub async fn set_theme(&self, theme_kind: ThemeKind) -> Result<()> {
        let _ = self
            .request("exthost.setTheme", json!({ "themeKind": theme_kind_str(theme_kind) }), Duration::from_secs(5))
            .await?;
        Ok(())
    }

    pub async fn dispose_webview(&self, webview_id: &str) -> Result<()> {
        let _ = self
            .request("exthost.disposeWebview", json!({ "webviewId": webview_id }), Duration::from_secs(5))
            .await;
        Ok(())
    }

    pub async fn did_receive_message(&self, webview_id: &str, message: Value) -> Result<()> {
        self.notify("webview.didReceiveMessage", json!({ "webviewId": webview_id, "message": message }))
            .await
    }

    pub async fn did_change_visibility(&self, webview_id: &str, visible: bool, active: bool) -> Result<()> {
        self.notify("webview.didChangeVisibility", json!({ "webviewId": webview_id, "visible": visible, "active": active }))
            .await
    }

    pub async fn did_dispose(&self, webview_id: &str) -> Result<()> {
        self.notify("webview.didDispose", json!({ "webviewId": webview_id }))
            .await
    }

    pub async fn did_update_state(&self, webview_id: &str, state_json: Option<&str>) -> Result<()> {
        self.notify(
            "webview.didUpdateState",
            json!({ "webviewId": webview_id, "stateJson": state_json }),
        )
        .await
    }

    pub async fn shutdown(&self) {
        if self.is_alive() {
            let _ = self.request("exthost.shutdown", json!({}), Duration::from_secs(3)).await;
        }
        self.alive.store(false, Ordering::Release);
        self.terminate_process_group();
        if let Some(mut child) = self._child.lock().await.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
    }

    fn terminate_process_group(&self) {
        #[cfg(unix)]
        if let Some(pid) = self.child_pid
            && pid > 1
        {
            unsafe {
                let _ = libc::killpg(pid as libc::pid_t, libc::SIGTERM);
            }
        }
    }
}

impl Drop for ExtHostClient {
    fn drop(&mut self) {
        self.alive.store(false, Ordering::Release);
        self.terminate_process_group();
    }
}

fn theme_kind_str(kind: ThemeKind) -> &'static str {
    match kind {
        ThemeKind::Dark => "dark",
        ThemeKind::Light => "light",
    }
}

fn build_loopback_no_proxy() -> String {
    let existing = std::env::var("NO_PROXY")
        .or_else(|_| std::env::var("no_proxy"))
        .unwrap_or_default();
    let mut parts: Vec<String> = existing
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect();
    for host in ["127.0.0.1", "localhost", "::1"] {
        if !parts.iter().any(|p| p.eq_ignore_ascii_case(host)) {
            parts.push(host.to_string());
        }
    }
    parts.join(",")
}

fn s_opt(params: &Value, key: &str) -> Option<String> {
    params.get(key).and_then(Value::as_str).map(ToString::to_string)
}

fn dispatch_host_navigation(
    method: &str,
    params: &Value,
    tx: &mpsc::UnboundedSender<ExtHostInboundEvent>,
) -> bool {
    match method {
        "editor.openFile" => {
            if let Some(uri) = s_opt(params, "uri") {
                let (frag_line, frag_col) = parse_uri_line_col(&uri);
                let line = params
                    .get("line")
                    .and_then(Value::as_u64)
                    .map(|v| v as u32)
                    .filter(|&v| v > 0)
                    .or(frag_line);
                let column = params
                    .get("column")
                    .and_then(Value::as_u64)
                    .map(|v| v as u32)
                    .filter(|&v| v > 0)
                    .or(frag_col);
                let _ = tx.send(ExtHostInboundEvent::EditorOpenFile {
                    path: file_uri_to_path(&uri),
                    line,
                    column,
                });
            }
            true
        }
        "editor.openDiff" => {
            if let (Some(left), Some(right)) = (s_opt(params, "leftUri"), s_opt(params, "rightUri")) {
                let _ = tx.send(ExtHostInboundEvent::EditorOpenDiff {
                    left_path: file_uri_to_path(&left),
                    right_path: file_uri_to_path(&right),
                    title: s_opt(params, "title"),
                });
            }
            true
        }
        "env.openExternal" => {
            if let Some(uri) = s_opt(params, "uri") {
                let _ = tx.send(ExtHostInboundEvent::EnvOpenExternal { uri });
            }
            true
        }
        _ => false,
    }
}

fn dispatch_inbound(method: &str, params: &Value, tx: &mpsc::UnboundedSender<ExtHostInboundEvent>) {
    if dispatch_host_navigation(method, params, tx) {
        return;
    }
    match method {
        "webview.create" => {
            if let Some(webview_id) = s_opt(params, "webviewId") {
                let _ = tx.send(ExtHostInboundEvent::WebviewCreate {
                    webview_id,
                    extension_id: s_opt(params, "extensionId").unwrap_or_default(),
                    title: s_opt(params, "title").unwrap_or_default(),
                    tab_id: s_opt(params, "tabId"),
                });
            }
        }
        "webview.setHtml" => {
            if let (Some(webview_id), Some(html_url)) = (s_opt(params, "webviewId"), s_opt(params, "htmlUrl")) {
                let _ = tx.send(ExtHostInboundEvent::WebviewSetHtml { webview_id, html_url });
            }
        }
        "webview.setTitle" => {
            if let (Some(webview_id), Some(title)) = (s_opt(params, "webviewId"), s_opt(params, "title")) {
                let _ = tx.send(ExtHostInboundEvent::WebviewSetTitle { webview_id, title });
            }
        }
        "webview.reveal" => {
            if let Some(webview_id) = s_opt(params, "webviewId") {
                let _ = tx.send(ExtHostInboundEvent::WebviewReveal { webview_id });
            }
        }
        "webview.postMessage" => {
            if let Some(webview_id) = s_opt(params, "webviewId") {
                let _ = tx.send(ExtHostInboundEvent::WebviewPostMessage {
                    webview_id,
                    message: params.get("message").cloned().unwrap_or(Value::Null),
                });
            }
        }
        "webview.nativeSession" => {
            if let (Some(webview_id), Some(native_id)) = (s_opt(params, "webviewId"), s_opt(params, "nativeId")) {
                let _ = tx.send(ExtHostInboundEvent::WebviewNativeSession { webview_id, native_id });
            }
        }
        "webview.dispose" => {
            if let Some(webview_id) = s_opt(params, "webviewId") {
                let _ = tx.send(ExtHostInboundEvent::WebviewDispose { webview_id });
            }
        }
        "log.output" => {
            let _ = tx.send(ExtHostInboundEvent::LogOutput {
                channel: s_opt(params, "channel").unwrap_or_else(|| "exthost".to_string()),
                level: s_opt(params, "level").unwrap_or_else(|| "info".to_string()),
                text: s_opt(params, "text").unwrap_or_default(),
            });
        }
        other => warn!(target: "aexus_webview::exthost", "unhandled exthost notification: {other}"),
    }
}

fn handle_inbound_request(
    method: &str,
    params: &Value,
    tx: &mpsc::UnboundedSender<ExtHostInboundEvent>,
) -> Value {
    if dispatch_host_navigation(method, params, tx) {
        return json!({ "ok": true });
    }
    match method {
        "ui.showMessage" => {
            let severity = s_opt(params, "severity").unwrap_or_else(|| "info".to_string());
            let message = s_opt(params, "message").unwrap_or_default();
            if severity == "error" || severity == "warn" {
                warn!(
                    target: "aexus_webview::exthost",
                    severity = %severity,
                    "exthost ui.showMessage: {message}"
                );
            } else {
                debug!(
                    target: "aexus_webview::exthost",
                    severity = %severity,
                    "exthost ui.showMessage: {message}"
                );
            }
            if !message.is_empty() {
                let _ = tx.send(ExtHostInboundEvent::LogOutput {
                    channel: "exthost.ui".to_string(),
                    level: severity,
                    text: message,
                });
            }
            json!({ "selected": null })
        }
        "ui.showQuickPick" => json!({ "selectedIndices": [] }),
        "ui.showInputBox" => json!({ "value": null }),
        "ui.showOpenDialog" => json!({ "uris": [] }),
        other => {
            dispatch_inbound(other, params, tx);
            json!({ "ok": true })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_rpc_ndjson_framing_roundtrip() {
        let req = encode_rpc_request(42, "exthost.init", json!({ "themeKind": "dark" })).unwrap();
        assert!(req.ends_with('\n') && req.matches('\n').count() == 1);
        assert_eq!(
            decode_rpc_line(&req).unwrap(),
            RpcFrame::Request {
                id: json!(42),
                method: "exthost.init".to_string(),
                params: json!({ "themeKind": "dark" }),
            }
        );

        let notif = encode_rpc_notification("webview.didDispose", json!({ "webviewId": "w1" })).unwrap();
        assert_eq!(
            decode_rpc_line(&notif).unwrap(),
            RpcFrame::Notification {
                method: "webview.didDispose".to_string(),
                params: json!({ "webviewId": "w1" }),
            }
        );

        let resp = encode_rpc_response(&json!(7), json!({ "ok": true })).unwrap();
        assert_eq!(
            decode_rpc_line(&resp).unwrap(),
            RpcFrame::Response { id: 7, result: Some(json!({ "ok": true })), error: None }
        );

        let err_line = r#"{"jsonrpc":"2.0","id":9,"error":{"code":-32000,"message":"boom"}}"#;
        assert_eq!(
            decode_rpc_line(err_line).unwrap(),
            RpcFrame::Response { id: 9, result: None, error: Some("boom".to_string()) }
        );
    }

    #[test]
    fn extension_navigation_notifications_dispatch_once() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        dispatch_inbound("editor.openFile", &json!({
            "uri": "file:///tmp/My%20File.rs", "line": 7, "column": 3
        }), &tx);
        assert!(matches!(
            rx.try_recv().unwrap(),
            ExtHostInboundEvent::EditorOpenFile { path, line: Some(7), column: Some(3) }
                if path == "/tmp/My File.rs"
        ));
        dispatch_inbound("editor.openDiff", &json!({
            "leftUri": "file:///tmp/left.rs", "rightUri": "file:///tmp/right.rs", "title": "Changes"
        }), &tx);
        assert!(matches!(
            rx.try_recv().unwrap(),
            ExtHostInboundEvent::EditorOpenDiff { left_path, right_path, title: Some(title) }
                if left_path == "/tmp/left.rs" && right_path == "/tmp/right.rs" && title == "Changes"
        ));
        dispatch_inbound("env.openExternal", &json!({ "uri": "https://example.invalid/" }), &tx);
        assert!(matches!(
            rx.try_recv().unwrap(),
            ExtHostInboundEvent::EnvOpenExternal { uri } if uri == "https://example.invalid/"
        ));
        assert!(rx.try_recv().is_err(), "notification delivered more than once");
        let result = handle_inbound_request("editor.openFile", &json!({
            "uri": "file:///tmp/next.rs"
        }), &tx);
        assert_eq!(result, json!({"ok": true}));
        assert!(matches!(rx.try_recv().unwrap(),
            ExtHostInboundEvent::EditorOpenFile { path, .. } if path == "/tmp/next.rs"));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn file_uri_conversion_handles_spaces() {
        let uri = path_to_file_uri("/Users/djf/My Project/main.rs");
        assert_eq!(uri, "file:///Users/djf/My%20Project/main.rs");
        assert_eq!(file_uri_to_path(&uri), "/Users/djf/My Project/main.rs");
        assert_eq!(
            file_uri_to_path("file:///Users/djf/My%20Project/main.rs#L42"),
            "/Users/djf/My Project/main.rs"
        );
        assert_eq!(
            file_uri_to_path("file:///C:/Users/djf/src/lib.rs?foo=1#12:4"),
            "C:/Users/djf/src/lib.rs"
        );
        assert_eq!(parse_uri_line_col("file:///tmp/a.rs#L42"), (Some(42), None));
        assert_eq!(parse_uri_line_col("file:///tmp/a.rs#L18C7"), (Some(18), Some(7)));
        assert_eq!(parse_uri_line_col("file:///tmp/a.rs#18:7"), (Some(18), Some(7)));

        let cjk_path = "/Users/djf/开发/项目 Aexus/main.rs";
        let cjk_uri = path_to_file_uri(cjk_path);
        assert!(cjk_uri.is_ascii());
        assert_eq!(file_uri_to_path(&cjk_uri), cjk_path);
    }

    #[test]
    fn normalize_workspace_folder_handles_both_orders() {
        assert_eq!(
            normalize_workspace_folder("Aexus-Code", "/Users/djf/develop/CS/Aexus-Code"),
            ("/Users/djf/develop/CS/Aexus-Code", "Aexus-Code")
        );
        assert_eq!(
            normalize_workspace_folder("/Users/djf/develop/CS/Aexus-Code", "Aexus-Code"),
            ("/Users/djf/develop/CS/Aexus-Code", "Aexus-Code")
        );
    }

    #[test]
    fn build_augmented_path_includes_cli_and_node_dirs() {
        let p = build_augmented_path();
        assert!(p.contains("/opt/homebrew/bin"));
        assert!(p.contains("/opt/homebrew/sbin"));
        assert!(p.contains("/usr/local/bin"));
        assert!(p.contains("/usr/local/sbin"));
        if let Some(home) = dirs::home_dir() {
            assert!(p.contains(&home.join(".local/bin").to_string_lossy().into_owned()));
            assert!(p.contains(&home.join(".opencode/bin").to_string_lossy().into_owned()));
            assert!(p.contains(&home.join(".npm-global/bin").to_string_lossy().into_owned()));
            assert!(p.contains(&home.join(".cargo/bin").to_string_lossy().into_owned()));
            assert!(p.contains(&home.join(".bun/bin").to_string_lossy().into_owned()));
            assert!(p.contains(&home.join("go/bin").to_string_lossy().into_owned()));
        }
    }
}
