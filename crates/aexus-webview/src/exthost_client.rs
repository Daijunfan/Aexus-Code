//! Async NDJSON JSON-RPC 2.0 client for the Node.js `aexus-exthost` child process.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Weak};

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
        return Ok(match v.get("id").filter(|id| !id.is_null()) {
            Some(id) => RpcFrame::Request {
                id: id.clone(),
                method: method.to_string(),
                params,
            },
            None => RpcFrame::Notification {
                method: method.to_string(),
                params,
            },
        });
    }
    let resp_id = v
        .get("id")
        .and_then(Value::as_u64)
        .or_else(|| {
            v.get("id")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<u64>().ok())
        });
    if let Some(id) = resp_id {
        let error = v.get("error").map(|e| {
            e.get("message")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| e.to_string())
        });
        return Ok(RpcFrame::Response {
            id,
            result: v.get("result").cloned(),
            error,
        });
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
        dirs_list.push(home.join(".gemini/bin"));
        dirs_list.push(home.join(".local/bin"));
        dirs_list.push(home.join(".opencode/bin"));
        dirs_list.push(home.join(".cargo/bin"));
        dirs_list.push(home.join(".bun/bin"));
        dirs_list.push(home.join("go/bin"));
        dirs_list.push(home.join(".npm-global/bin"));
    }
    dirs_list.push(PathBuf::from("/Applications/Antigravity.app/Contents/Resources/bin"));
    dirs_list.push(PathBuf::from("/Applications/Visual Studio Code.app/Contents/Resources/app/bin"));
    dirs_list.push(PathBuf::from("/Applications/Cursor.app/Contents/Resources/app/bin"));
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
        .stdin(Stdio::null())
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

const INIT_RPC_TIMEOUT: Duration = Duration::from_secs(15);
const SET_STATE_RPC_TIMEOUT: Duration = Duration::from_secs(15);

/// Monotonic desired vs. acknowledged host state so delayed `init`, transient RPC timeouts,
/// or rapid Dark/Light Modern toggles always converge idempotently to the latest state.
#[derive(Clone, Debug, Default)]
struct ExtHostSyncState {
    next_rev: u64,
    init_completed: bool,
    last_init_result: Option<Value>,
    storage_root: Option<PathBuf>,
    desired_theme: Option<(u64, ThemeKind)>,
    last_sent_theme_rev: u64,
    acked_theme_rev: u64,
    acked_theme: Option<ThemeKind>,
    desired_workspaces: Option<(u64, Vec<Value>)>,
    last_sent_workspaces_rev: u64,
    acked_workspaces_rev: u64,
    acked_workspaces: Option<Vec<Value>>,
    retry_scheduled: bool,
    state_rpc_timeout_override: Option<Duration>,
}

impl ExtHostSyncState {
    fn next_revision(&mut self) -> u64 {
        self.next_rev = self.next_rev.wrapping_add(1);
        self.next_rev
    }

    fn record_desired_theme(&mut self, kind: ThemeKind) -> u64 {
        let rev = self.next_revision();
        self.desired_theme = Some((rev, kind));
        rev
    }

    fn record_desired_workspaces(&mut self, folders: Vec<Value>) -> u64 {
        let rev = self.next_revision();
        self.desired_workspaces = Some((rev, folders));
        rev
    }

    fn prepare_init_snapshot(
        &mut self,
        fallback_folders: Vec<Value>,
        storage_root: &Path,
        fallback_theme: ThemeKind,
    ) -> (u64, Vec<Value>, u64, ThemeKind) {
        self.storage_root = Some(storage_root.to_path_buf());
        let (ws_rev, ws_folders) = match self.desired_workspaces.clone() {
            Some((rev, existing)) => (rev, existing),
            None => {
                let rev = self.next_revision();
                self.desired_workspaces = Some((rev, fallback_folders.clone()));
                (rev, fallback_folders)
            }
        };
        let (theme_rev, theme_kind) = match self.desired_theme {
            Some((rev, existing)) => (rev, existing),
            None => {
                let rev = self.next_revision();
                self.desired_theme = Some((rev, fallback_theme));
                (rev, fallback_theme)
            }
        };
        self.last_sent_workspaces_rev = self.last_sent_workspaces_rev.max(ws_rev);
        self.last_sent_theme_rev = self.last_sent_theme_rev.max(theme_rev);
        (ws_rev, ws_folders, theme_rev, theme_kind)
    }

    fn mark_init_acked(
        &mut self,
        ws_rev: u64,
        ws_folders: Vec<Value>,
        theme_rev: u64,
        theme_kind: ThemeKind,
        result: Value,
    ) {
        self.init_completed = true;
        self.last_init_result = Some(result);
        if ws_rev >= self.acked_workspaces_rev {
            self.acked_workspaces_rev = ws_rev;
            self.acked_workspaces = Some(ws_folders);
        }
        if theme_rev >= self.acked_theme_rev {
            self.acked_theme_rev = theme_rev;
            self.acked_theme = Some(theme_kind);
        }
    }

    fn pending_workspaces_to_send(&mut self) -> Option<(u64, Vec<Value>)> {
        if !self.init_completed {
            return None;
        }
        let (rev, ref folders) = self.desired_workspaces.clone()?;
        if rev <= self.acked_workspaces_rev {
            return None;
        }
        if self.last_sent_workspaces_rev <= self.acked_workspaces_rev
            && self.acked_workspaces.as_ref() == Some(folders)
        {
            self.acked_workspaces_rev = rev;
            return None;
        }
        self.last_sent_workspaces_rev = self.last_sent_workspaces_rev.max(rev);
        self.acked_workspaces = None;
        Some((rev, folders.clone()))
    }

    fn mark_workspaces_acked(&mut self, rev: u64, folders: Vec<Value>) {
        if rev >= self.acked_workspaces_rev {
            self.acked_workspaces_rev = rev;
            self.acked_workspaces = Some(folders);
        }
    }

    fn pending_theme_to_send(&mut self) -> Option<(u64, ThemeKind)> {
        if !self.init_completed {
            return None;
        }
        let (rev, kind) = self.desired_theme?;
        if rev <= self.acked_theme_rev {
            return None;
        }
        if self.last_sent_theme_rev <= self.acked_theme_rev && self.acked_theme == Some(kind) {
            self.acked_theme_rev = rev;
            return None;
        }
        self.last_sent_theme_rev = self.last_sent_theme_rev.max(rev);
        self.acked_theme = None;
        Some((rev, kind))
    }

    fn mark_theme_acked(&mut self, rev: u64, kind: ThemeKind) {
        if rev >= self.acked_theme_rev {
            self.acked_theme_rev = rev;
            self.acked_theme = Some(kind);
        }
    }

    fn has_unsynced_state(&self) -> bool {
        if !self.init_completed {
            return self.storage_root.is_some();
        }
        let ws_dirty = self
            .desired_workspaces
            .as_ref()
            .is_some_and(|(rev, _)| *rev > self.acked_workspaces_rev);
        let theme_dirty = self
            .desired_theme
            .is_some_and(|(rev, _)| rev > self.acked_theme_rev);
        ws_dirty || theme_dirty
    }

    fn effective_state_timeout(&self) -> Duration {
        self.state_rpc_timeout_override
            .unwrap_or(SET_STATE_RPC_TIMEOUT)
    }
}

fn build_workspace_folder_values(workspaces: &[(String, String)]) -> Vec<Value> {
    workspaces
        .iter()
        .filter_map(|(a, b)| {
            let (p, n) = normalize_workspace_folder(a, b);
            let trimmed = p.trim();
            (!trimmed.is_empty()).then(|| json!({ "uri": path_to_file_uri(trimmed), "name": n }))
        })
        .collect()
}

fn default_extension_dirs() -> Vec<String> {
    let mut ext_dirs = Vec::new();
    if let Some(home) = dirs::home_dir() {
        ext_dirs.push(home.join(".vscode/extensions").to_string_lossy().into_owned());
        ext_dirs.push(home.join(".cursor/extensions").to_string_lossy().into_owned());
        ext_dirs.push(home.join(".aexus-code/extensions").to_string_lossy().into_owned());
    }
    ext_dirs
}

struct ExtHostRpcCore {
    rt: tokio::runtime::Handle,
    stdin: Arc<Mutex<ChildStdin>>,
    pending: PendingMap,
    next_id: AtomicU64,
    alive: Arc<AtomicBool>,
    shutting_down: Arc<AtomicBool>,
    exit_notified: Arc<AtomicBool>,
    unreaped_pgid: Arc<AtomicU32>,
    inbound_tx: mpsc::UnboundedSender<ExtHostInboundEvent>,
    stderr_tail: Arc<std::sync::Mutex<Vec<String>>>,
    child: Arc<Mutex<Option<Child>>>,
    sync_state: std::sync::Mutex<ExtHostSyncState>,
    sync_gate: Mutex<()>,
}

impl ExtHostRpcCore {
    fn is_alive(&self) -> bool {
        if !self.alive.load(Ordering::Acquire) || self.shutting_down.load(Ordering::Acquire) {
            return false;
        }
        if let Ok(mut guard) = self.child.try_lock()
            && let Some(ref mut ch) = *guard
            && let Ok(Some(_)) = ch.try_wait()
        {
            self.unreaped_pgid.store(0, Ordering::Release);
            *guard = None;
            self.alive.store(false, Ordering::Release);
            return false;
        }
        true
    }

    async fn request_inner(
        &self,
        method: &str,
        params: Value,
        wait: Duration,
        allow_during_shutdown: bool,
    ) -> Result<Value> {
        if allow_during_shutdown {
            if !self.alive.load(Ordering::Acquire) {
                return Err(anyhow!("aexus-exthost process is not running"));
            }
        } else if !self.is_alive() {
            return Err(anyhow!("aexus-exthost process is not running"));
        }
        let id = self.next_id.fetch_add(1, Ordering::AcqRel);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let encoded = encode_rpc_request(id, method, params)?;
        let write_res = {
            let mut stdin = self.stdin.lock().await;
            match stdin.write_all(encoded.as_bytes()).await {
                Ok(()) => stdin.flush().await,
                Err(err) => Err(err),
            }
        };
        if let Err(err) = write_res {
            self.pending.lock().await.remove(&id);
            finalize_exthost_exit(
                &self.alive,
                &self.shutting_down,
                &self.exit_notified,
                &self.unreaped_pgid,
                &self.child,
                &self.pending,
                &self.stderr_tail,
                &self.inbound_tx,
                &format!("aexus-exthost stdin broken ({err})"),
            )
            .await;
            return Err(err.into());
        }
        match timeout(wait, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(anyhow!("exthost request `{method}` cancelled")),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(anyhow!(
                    "exthost request `{method}` timed out after {}ms",
                    wait.as_millis()
                ))
            }
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<()> {
        if !self.is_alive() {
            return Err(anyhow!("aexus-exthost process is not running"));
        }
        let encoded = encode_rpc_notification(method, params)?;
        let write_res = {
            let mut stdin = self.stdin.lock().await;
            match stdin.write_all(encoded.as_bytes()).await {
                Ok(()) => stdin.flush().await,
                Err(err) => Err(err),
            }
        };
        if let Err(err) = write_res {
            finalize_exthost_exit(
                &self.alive,
                &self.shutting_down,
                &self.exit_notified,
                &self.unreaped_pgid,
                &self.child,
                &self.pending,
                &self.stderr_tail,
                &self.inbound_tx,
                &format!("aexus-exthost stdin broken ({err})"),
            )
            .await;
            return Err(err.into());
        }
        Ok(())
    }

    fn has_unsynced_state(&self) -> bool {
        self.sync_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .has_unsynced_state()
    }

    fn state_rpc_timeout(&self) -> Duration {
        self.sync_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .effective_state_timeout()
    }

    /// Must be called while holding `self.sync_gate`. Replays any unacknowledged `init`,
    /// `workspaceFolders`, and `themeKind` updates in deterministic revision order.
    async fn flush_pending_state_locked(self: &Arc<Self>, wait: Duration) -> Result<()> {
        if !self.is_alive() {
            return Err(anyhow!("aexus-exthost process is not running"));
        }

        // 1. Replay `exthost.init` if a previous `init` attempt timed out while the child stayed alive.
        let uninit_snapshot = {
            let mut st = self.sync_state.lock().unwrap_or_else(|e| e.into_inner());
            if !st.init_completed
                && let Some(storage_root) = st.storage_root.clone()
            {
                let folders = st
                    .desired_workspaces
                    .as_ref()
                    .map(|(_, v)| v.clone())
                    .unwrap_or_default();
                let theme = st
                    .desired_theme
                    .map(|(_, k)| k)
                    .unwrap_or(ThemeKind::Dark);
                let (ws_rev, eff_ws, th_rev, eff_th) =
                    st.prepare_init_snapshot(folders, &storage_root, theme);
                Some((storage_root, ws_rev, eff_ws, th_rev, eff_th))
            } else {
                None
            }
        };
        if let Some((storage_root, ws_rev, eff_ws, th_rev, eff_th)) = uninit_snapshot {
            let init_wait = wait.max(
                self.sync_state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .state_rpc_timeout_override
                    .unwrap_or(INIT_RPC_TIMEOUT),
            );
            let res = self
                .request_inner(
                    "exthost.init",
                    json!({
                        "workspaceFolders": eff_ws.clone(),
                        "extensionDirs": default_extension_dirs(),
                        "storageRoot": storage_root.to_string_lossy(),
                        "themeKind": theme_kind_str(eff_th),
                        "locale": "en",
                        "appName": "Aexus Code",
                    }),
                    init_wait,
                    false,
                )
                .await;
            match res {
                Ok(val) => {
                    let mut st = self.sync_state.lock().unwrap_or_else(|e| e.into_inner());
                    st.mark_init_acked(ws_rev, eff_ws, th_rev, eff_th, val);
                }
                Err(err) => {
                    self.schedule_background_replay();
                    return Err(err);
                }
            }
        }

        // 2. Replay latest `workspaceFolders` until desired revision is acknowledged.
        loop {
            let next_ws = {
                let mut st = self.sync_state.lock().unwrap_or_else(|e| e.into_inner());
                st.pending_workspaces_to_send()
            };
            let Some((rev, folders)) = next_ws else {
                break;
            };
            match self
                .request_inner(
                    "exthost.setWorkspaceFolders",
                    json!({ "workspaceFolders": folders.clone() }),
                    wait,
                    false,
                )
                .await
            {
                Ok(_) => {
                    let mut st = self.sync_state.lock().unwrap_or_else(|e| e.into_inner());
                    st.mark_workspaces_acked(rev, folders);
                }
                Err(err) => {
                    self.schedule_background_replay();
                    return Err(err);
                }
            }
        }

        // 3. Replay latest `themeKind` until desired revision is acknowledged.
        loop {
            let next_theme = {
                let mut st = self.sync_state.lock().unwrap_or_else(|e| e.into_inner());
                st.pending_theme_to_send()
            };
            let Some((rev, kind)) = next_theme else {
                break;
            };
            match self
                .request_inner(
                    "exthost.setTheme",
                    json!({ "themeKind": theme_kind_str(kind) }),
                    wait,
                    false,
                )
                .await
            {
                Ok(_) => {
                    let mut st = self.sync_state.lock().unwrap_or_else(|e| e.into_inner());
                    st.mark_theme_acked(rev, kind);
                }
                Err(err) => {
                    self.schedule_background_replay();
                    return Err(err);
                }
            }
        }

        Ok(())
    }

    fn schedule_background_replay(self: &Arc<Self>) {
        if !self.is_alive() {
            return;
        }
        {
            let mut st = self.sync_state.lock().unwrap_or_else(|e| e.into_inner());
            if st.retry_scheduled || !st.has_unsynced_state() {
                return;
            }
            st.retry_scheduled = true;
        }
        let weak: Weak<Self> = Arc::downgrade(self);
        self.rt.spawn(async move {
            for delay_ms in [120_u64, 350, 900, 2_000] {
                tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                let Some(core) = weak.upgrade() else {
                    return;
                };
                if !core.is_alive() || !core.has_unsynced_state() {
                    break;
                }
                let _gate = core.sync_gate.lock().await;
                let wait = core.state_rpc_timeout();
                if core.flush_pending_state_locked(wait).await.is_ok()
                    && !core.has_unsynced_state()
                {
                    break;
                }
            }
            if let Some(core) = weak.upgrade() {
                let mut st = core.sync_state.lock().unwrap_or_else(|e| e.into_inner());
                st.retry_scheduled = false;
            }
        });
    }
}

/// Manages a running `node assets/exthost/main.js` child process over NDJSON JSON-RPC 2.0.
pub struct ExtHostClient {
    core: Arc<ExtHostRpcCore>,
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

        let mut spawned = cmd.spawn().with_context(|| {
            format!(
                "failed to spawn {} {}",
                node_bin.display(),
                entry_script.display()
            )
        })?;
        let child_pid = spawned.id();
        let stdin = Arc::new(Mutex::new(
            spawned
                .stdin
                .take()
                .ok_or_else(|| anyhow!("exthost child stdin unavailable"))?,
        ));
        let stdout = spawned
            .stdout
            .take()
            .ok_or_else(|| anyhow!("exthost child stdout unavailable"))?;
        let stderr = spawned.stderr.take();
        let child = Arc::new(Mutex::new(Some(spawned)));
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let shutting_down = Arc::new(AtomicBool::new(false));
        let exit_notified = Arc::new(AtomicBool::new(false));
        let unreaped_pgid = Arc::new(AtomicU32::new(child_pid.unwrap_or(0)));
        let stderr_tail: Arc<std::sync::Mutex<Vec<String>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));

        // Dedicated non-blocking reply writer so stdout draining can never deadlock on stdin.
        let (reply_tx, mut reply_rx) = mpsc::unbounded_channel::<String>();
        let reply_stdin = Arc::clone(&stdin);
        rt.spawn(async move {
            while let Some(encoded) = reply_rx.recv().await {
                let mut guard = reply_stdin.lock().await;
                if guard.write_all(encoded.as_bytes()).await.is_err() {
                    break;
                }
                if guard.flush().await.is_err() {
                    break;
                }
            }
        });

        if let Some(stderr) = stderr {
            let se_tail = Arc::clone(&stderr_tail);
            rt.spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    debug!(target: "aexus_webview::exthost_stderr", "{line}");
                    let trimmed = line.trim();
                    if !trimmed.is_empty()
                        && let Ok(mut guard) = se_tail.lock()
                    {
                        if guard.len() >= 8 {
                            guard.remove(0);
                        }
                        let mut capped = trimmed.to_owned();
                        if capped.len() > 240 {
                            let mut cut = 240;
                            while cut > 0 && !capped.is_char_boundary(cut) {
                                cut -= 1;
                            }
                            capped.truncate(cut);
                        }
                        guard.push(capped);
                    }
                }
            });
        }

        let (r_pending, r_alive, r_shut, r_exit, r_pgid, r_child, r_stderr, r_tx) = (
            Arc::clone(&pending),
            Arc::clone(&alive),
            Arc::clone(&shutting_down),
            Arc::clone(&exit_notified),
            Arc::clone(&unreaped_pgid),
            Arc::clone(&child),
            Arc::clone(&stderr_tail),
            inbound_tx.clone(),
        );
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
                        dispatch_inbound(&method, &params, &r_tx);
                    }
                    Ok(RpcFrame::Request { id, method, params }) => {
                        let reply = handle_inbound_request(&method, &params, &r_tx);
                        if let Ok(encoded) = encode_rpc_response(&id, reply) {
                            let _ = reply_tx.send(encoded);
                        }
                    }
                    Err(err) => debug!(target: "aexus_webview::exthost", "non-RPC stdout: {err}"),
                }
            }
            finalize_exthost_exit(
                &r_alive,
                &r_shut,
                &r_exit,
                &r_pgid,
                &r_child,
                &r_pending,
                &r_stderr,
                &r_tx,
                "aexus-exthost stdout closed",
            )
            .await;
        });

        // Periodic non-blocking process liveness check so crashes are detected even if
        // a spawned engine grandchild still holds an inherited stdout pipe descriptor open.
        let (w_alive, w_shut, w_exit, w_pgid, w_child, w_pending, w_stderr, w_tx) = (
            Arc::clone(&alive),
            Arc::clone(&shutting_down),
            Arc::clone(&exit_notified),
            Arc::clone(&unreaped_pgid),
            Arc::clone(&child),
            Arc::clone(&pending),
            Arc::clone(&stderr_tail),
            inbound_tx.clone(),
        );
        rt.spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(500));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            interval.tick().await;
            while w_alive.load(Ordering::Acquire) && !w_shut.load(Ordering::Acquire) {
                interval.tick().await;
                if !w_alive.load(Ordering::Acquire) || w_shut.load(Ordering::Acquire) {
                    break;
                }
                let exited_opt = if let Ok(mut guard) = w_child.try_lock()
                    && let Some(ref mut ch) = *guard
                {
                    let res = ch.try_wait().ok().flatten();
                    if res.is_some() {
                        w_pgid.store(0, Ordering::Release);
                        *guard = None;
                    }
                    res
                } else {
                    None
                };
                if let Some(status) = exited_opt {
                    finalize_exthost_exit(
                        &w_alive,
                        &w_shut,
                        &w_exit,
                        &w_pgid,
                        &w_child,
                        &w_pending,
                        &w_stderr,
                        &w_tx,
                        &format!("aexus-exthost process exited ({status})"),
                    )
                    .await;
                    break;
                }
            }
        });

        Ok(Self {
            core: Arc::new(ExtHostRpcCore {
                rt: rt.clone(),
                stdin,
                pending,
                next_id: AtomicU64::new(1),
                alive,
                shutting_down,
                exit_notified,
                unreaped_pgid,
                inbound_tx,
                stderr_tail,
                child,
                sync_state: std::sync::Mutex::new(ExtHostSyncState::default()),
                sync_gate: Mutex::new(()),
            }),
        })
    }

    pub fn is_alive(&self) -> bool {
        self.core.is_alive()
    }

    pub async fn request(&self, method: &str, params: Value, wait: Duration) -> Result<Value> {
        self.core.request_inner(method, params, wait, false).await
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<()> {
        self.core.notify(method, params).await
    }

    async fn ensure_synced_best_effort(&self) {
        if !self.is_alive() || !self.core.has_unsynced_state() {
            return;
        }
        let _gate = self.core.sync_gate.lock().await;
        if self.core.has_unsynced_state() {
            let wait = self.core.state_rpc_timeout();
            let _ = self.core.flush_pending_state_locked(wait).await;
        }
    }

    #[cfg(test)]
    fn set_state_rpc_timeout_for_test(&self, timeout_override: Option<Duration>) {
        let mut st = self
            .core
            .sync_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        st.state_rpc_timeout_override = timeout_override;
    }

    pub async fn init(
        &self,
        workspaces: &[(String, String)],
        storage_root: &Path,
        theme_kind: ThemeKind,
    ) -> Result<Value> {
        let folders = build_workspace_folder_values(workspaces);
        let _gate = self.core.sync_gate.lock().await;

        let already_init = {
            let mut st = self
                .core
                .sync_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.storage_root = Some(storage_root.to_path_buf());
            if st.init_completed {
                if st.acked_workspaces.as_ref() != Some(&folders) {
                    st.record_desired_workspaces(folders.clone());
                }
                if st.acked_theme != Some(theme_kind) {
                    st.record_desired_theme(theme_kind);
                }
                Some(st.last_init_result.clone().unwrap_or_else(|| json!({ "ok": true })))
            } else {
                None
            }
        };
        if let Some(prev_res) = already_init {
            let wait = self.core.state_rpc_timeout();
            self.core.flush_pending_state_locked(wait).await?;
            return Ok(prev_res);
        }

        let (ws_rev, eff_ws, th_rev, eff_th, init_wait) = {
            let mut st = self
                .core
                .sync_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let (ws_rev, eff_ws, th_rev, eff_th) =
                st.prepare_init_snapshot(folders, storage_root, theme_kind);
            let wait = st.state_rpc_timeout_override.unwrap_or(INIT_RPC_TIMEOUT);
            (ws_rev, eff_ws, th_rev, eff_th, wait)
        };

        let init_res = self
            .core
            .request_inner(
                "exthost.init",
                json!({
                    "workspaceFolders": eff_ws.clone(),
                    "extensionDirs": default_extension_dirs(),
                    "storageRoot": storage_root.to_string_lossy(),
                    "themeKind": theme_kind_str(eff_th),
                    "locale": "en",
                    "appName": "Aexus Code",
                }),
                init_wait,
                false,
            )
            .await;

        match init_res {
            Ok(val) => {
                {
                    let mut st = self
                        .core
                        .sync_state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    st.mark_init_acked(ws_rev, eff_ws, th_rev, eff_th, val.clone());
                }
                if self.core.has_unsynced_state() {
                    let wait = self.core.state_rpc_timeout();
                    let _ = self.core.flush_pending_state_locked(wait).await;
                }
                Ok(val)
            }
            Err(err) => {
                self.core.schedule_background_replay();
                Err(err)
            }
        }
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
        remote_host: Option<&crate::types::RemoteHostTransport>,
    ) -> Result<OpenEngineSessionResult> {
        self.ensure_synced_best_effort().await;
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
                    "remoteHost": remote_host,
                    "timeoutMs": 15000,
                }),
                Duration::from_secs(30),
            )
            .await?;
        serde_json::from_value(value).context("failed to decode openEngineSession result")
    }

    pub async fn set_workspace_folders(&self, workspaces: &[(String, String)]) -> Result<()> {
        let folders = build_workspace_folder_values(workspaces);
        {
            let mut st = self
                .core
                .sync_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.record_desired_workspaces(folders);
        }
        if !self.is_alive() {
            return Err(anyhow!("aexus-exthost process is not running"));
        }
        let _gate = self.core.sync_gate.lock().await;
        let ready_for_rpc = {
            let st = self
                .core
                .sync_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.init_completed || st.storage_root.is_some()
        };
        if !ready_for_rpc {
            return Ok(());
        }
        let wait = self.core.state_rpc_timeout();
        self.core.flush_pending_state_locked(wait).await
    }

    pub async fn set_theme(&self, theme_kind: ThemeKind) -> Result<()> {
        {
            let mut st = self
                .core
                .sync_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.record_desired_theme(theme_kind);
        }
        if !self.is_alive() {
            return Err(anyhow!("aexus-exthost process is not running"));
        }
        let _gate = self.core.sync_gate.lock().await;
        let ready_for_rpc = {
            let st = self
                .core
                .sync_state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            st.init_completed || st.storage_root.is_some()
        };
        if !ready_for_rpc {
            return Ok(());
        }
        let wait = self.core.state_rpc_timeout();
        self.core.flush_pending_state_locked(wait).await
    }

    pub async fn dispose_webview(&self, webview_id: &str) -> Result<()> {
        let _ = self
            .request("exthost.disposeWebview", json!({ "webviewId": webview_id }), Duration::from_secs(5))
            .await;
        Ok(())
    }

    pub async fn did_receive_message(&self, webview_id: &str, message: Value) -> Result<()> {
        self.ensure_synced_best_effort().await;
        self.notify("webview.didReceiveMessage", json!({ "webviewId": webview_id, "message": message }))
            .await
    }

    pub async fn did_change_visibility(&self, webview_id: &str, visible: bool, active: bool) -> Result<()> {
        self.ensure_synced_best_effort().await;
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
        self.core.shutting_down.store(true, Ordering::Release);
        self.core.exit_notified.store(true, Ordering::Release);
        if self.core.alive.load(Ordering::Acquire) {
            let _ = self
                .core
                .request_inner(
                    "exthost.shutdown",
                    json!({}),
                    Duration::from_millis(800),
                    true,
                )
                .await;
        }
        self.core.alive.store(false, Ordering::Release);
        for (_, tx) in self.core.pending.lock().await.drain() {
            let _ = tx.send(Err(anyhow!("aexus-exthost shut down")));
        }
        if let Some(mut child) = self.core.child.lock().await.take() {
            if child.try_wait().ok().flatten().is_some() {
                self.core.unreaped_pgid.store(0, Ordering::Release);
            } else {
                let pgid = self.core.unreaped_pgid.load(Ordering::Acquire);
                if pgid > 1 {
                    terminate_process_group(pgid, false);
                }
                let _ = child.kill().await;
                if pgid > 1 {
                    terminate_process_group(pgid, true);
                }
                let _ = timeout(Duration::from_millis(300), child.wait()).await;
                self.core.unreaped_pgid.store(0, Ordering::Release);
            }
        } else {
            self.core.unreaped_pgid.store(0, Ordering::Release);
        }
    }
}

impl Drop for ExtHostClient {
    fn drop(&mut self) {
        self.core.shutting_down.store(true, Ordering::Release);
        self.core.alive.store(false, Ordering::Release);
        // Only signal if Child has never been reaped; prevents recycled-PID killpg hazards.
        let pgid = self.core.unreaped_pgid.swap(0, Ordering::AcqRel);
        if pgid > 1 {
            terminate_process_group(pgid, false);
        }
    }
}

fn terminate_process_group(
    #[cfg_attr(not(unix), allow(unused_variables))] pgid_u32: u32,
    #[cfg_attr(not(unix), allow(unused_variables))] force: bool,
) {
    #[cfg(unix)]
    if pgid_u32 > 1
        && let Ok(pgid) = libc::pid_t::try_from(pgid_u32)
    {
        let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
        unsafe {
            let _ = libc::killpg(pgid, sig);
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn finalize_exthost_exit(
    alive: &AtomicBool,
    shutting_down: &AtomicBool,
    exit_notified: &AtomicBool,
    unreaped_pgid: &AtomicU32,
    child_slot: &Mutex<Option<Child>>,
    pending: &PendingMap,
    stderr_tail: &std::sync::Mutex<Vec<String>>,
    inbound_tx: &mpsc::UnboundedSender<ExtHostInboundEvent>,
    fallback_reason: &str,
) {
    alive.store(false, Ordering::Release);
    if exit_notified
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }

    let is_shutting_down = shutting_down.load(Ordering::Acquire);
    let exit_status = {
        let mut guard = child_slot.lock().await;
        if let Some(ref mut ch) = *guard {
            let pgid = unreaped_pgid.load(Ordering::Acquire);
            if !is_shutting_down && pgid > 1 {
                terminate_process_group(pgid, false);
            }
            let st = ch.try_wait().ok().flatten();
            if st.is_some() {
                unreaped_pgid.store(0, Ordering::Release);
                *guard = None;
            }
            st
        } else {
            unreaped_pgid.store(0, Ordering::Release);
            None
        }
    };

    let last_err = stderr_tail
        .lock()
        .ok()
        .and_then(|lines| lines.last().cloned());

    let reason = match (exit_status, last_err) {
        (Some(st), Some(err)) => format!("aexus-exthost exited ({st}): {err}"),
        (Some(st), None) => format!("aexus-exthost exited ({st})"),
        (None, Some(err)) => format!("{fallback_reason}: {err}"),
        (None, None) => fallback_reason.to_string(),
    };

    for (_, tx) in pending.lock().await.drain() {
        let _ = tx.send(Err(anyhow!("{reason}")));
    }
    if !is_shutting_down {
        let _ = inbound_tx.send(ExtHostInboundEvent::Exited { reason });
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

        let null_id_notif = r#"{"jsonrpc":"2.0","id":null,"method":"log.output","params":{"text":"hi"}}"#;
        assert_eq!(
            decode_rpc_line(null_id_notif).unwrap(),
            RpcFrame::Notification {
                method: "log.output".to_string(),
                params: json!({ "text": "hi" }),
            }
        );

        let str_id_resp = r#"{"jsonrpc":"2.0","id":"17","result":{"ok":true}}"#;
        assert_eq!(
            decode_rpc_line(str_id_resp).unwrap(),
            RpcFrame::Response { id: 17, result: Some(json!({ "ok": true })), error: None }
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
        assert!(p.contains("/Applications/Antigravity.app/Contents/Resources/bin"));
        assert!(p.contains("/opt/homebrew/bin"));
        assert!(p.contains("/opt/homebrew/sbin"));
        assert!(p.contains("/usr/local/bin"));
        assert!(p.contains("/usr/local/sbin"));
        if let Some(home) = dirs::home_dir() {
            assert!(p.contains(&home.join(".gemini/bin").to_string_lossy().into_owned()));
            assert!(p.contains(&home.join(".local/bin").to_string_lossy().into_owned()));
            assert!(p.contains(&home.join(".opencode/bin").to_string_lossy().into_owned()));
            assert!(p.contains(&home.join(".npm-global/bin").to_string_lossy().into_owned()));
            assert!(p.contains(&home.join(".cargo/bin").to_string_lossy().into_owned()));
            assert!(p.contains(&home.join(".bun/bin").to_string_lossy().into_owned()));
            assert!(p.contains(&home.join("go/bin").to_string_lossy().into_owned()));
        }
    }

    #[test]
    fn sync_state_preserves_pre_init_mid_init_and_timeout_theme_workspace_convergence() {
        let mut st = ExtHostSyncState::default();

        // 1. Pre-init `set_theme(Light)` + `set_workspace_folders` wins over stale init fallback
        st.record_desired_theme(ThemeKind::Light);
        let ws_v1 = build_workspace_folder_values(&[(
            "/Users/djf/proj-a".to_string(),
            "proj-a".to_string(),
        )]);
        st.record_desired_workspaces(ws_v1.clone());

        let (ws_rev, eff_ws, th_rev, eff_th) =
            st.prepare_init_snapshot(Vec::new(), Path::new("/tmp/exthost-store"), ThemeKind::Dark);
        assert_eq!(eff_th, ThemeKind::Light);
        assert_eq!(eff_ws, ws_v1);

        // 2. Concurrent `set_theme(Dark)` arrives while `exthost.init` is in flight
        let mid_rev = st.record_desired_theme(ThemeKind::Dark);
        st.mark_init_acked(ws_rev, eff_ws, th_rev, eff_th, json!({ "assetPort": 1 }));
        assert!(st.has_unsynced_state());
        assert_eq!(st.pending_workspaces_to_send(), None);
        assert_eq!(st.pending_theme_to_send(), Some((mid_rev, ThemeKind::Dark)));
        st.mark_theme_acked(mid_rev, ThemeKind::Dark);
        assert!(!st.has_unsynced_state());

        // 3. Timed-out `set_theme(Light)` followed by `set_theme(Dark)` must still replay Dark
        //    so a late-processed `setTheme(light)` on stdin can never leave exthost on Light.
        let r_light = st.record_desired_theme(ThemeKind::Light);
        assert_eq!(st.pending_theme_to_send(), Some((r_light, ThemeKind::Light)));
        // Simulate RPC timeout: `mark_theme_acked` is NOT called.
        assert!(st.has_unsynced_state());
        let r_dark = st.record_desired_theme(ThemeKind::Dark);
        assert_eq!(
            st.pending_theme_to_send(),
            Some((r_dark, ThemeKind::Dark)),
            "must force wire replay after intermediate timeout even if returning to prior theme"
        );
        st.mark_theme_acked(r_dark, ThemeKind::Dark);
        assert!(!st.has_unsynced_state());
    }

    #[test]
    fn exthost_client_replays_timed_out_theme_and_workspaces_before_open_session() {
        let Some(node_bin) = resolve_node_binary() else {
            return;
        };
        let tmp_dir = std::env::temp_dir().join(format!(
            "aexus-exthost-sync-test-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&tmp_dir);
        let script_path = tmp_dir.join("mock_exthost.js");
        let mock_js = r#"
const readline = require('node:readline');
let themeKind = 'dark';
let workspaceFolders = [];
let slowThemeOnce = true;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'exthost.init') {
    themeKind = msg.params.themeKind || 'dark';
    workspaceFolders = msg.params.workspaceFolders || [];
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { assetPort: 9999 } }) + '\n');
    }, 35);
  } else if (msg.method === 'exthost.setTheme') {
    if (slowThemeOnce) {
      slowThemeOnce = false;
      // Intentionally exceed 45ms test timeout without applying so replay is verified
      return;
    }
    themeKind = msg.params.themeKind;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\n');
  } else if (msg.method === 'exthost.setWorkspaceFolders') {
    workspaceFolders = msg.params.workspaceFolders || [];
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\n');
  } else if (msg.method === 'exthost.openEngineSession') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        ok: true,
        webviewId: 'wv-1',
        extensionId: 'mock.ext',
        title: `${themeKind}:${workspaceFolders.length}`
      }
    }) + '\n');
  } else if (msg.method === 'exthost.shutdown') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\n');
    setTimeout(() => process.exit(0), 10);
  }
});
"#;
        std::fs::write(&script_path, mock_js).unwrap();

        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let (tx, _rx) = mpsc::unbounded_channel();
            let client = Arc::new(
                ExtHostClient::spawn_with_paths(rt.handle(), &node_bin, &script_path, tx).unwrap(),
            );

            // Concurrent workspace update while init is in flight
            let c_init = Arc::clone(&client);
            let store = tmp_dir.join("storage");
            let init_fut = tokio::spawn(async move {
                c_init.init(&[], &store, ThemeKind::Dark).await
            });
            tokio::time::sleep(Duration::from_millis(8)).await;
            client
                .set_workspace_folders(&[(
                    "/Users/djf/develop/CS/Aexus-Code".to_string(),
                    "Aexus-Code".to_string(),
                )])
                .await
                .unwrap();
            init_fut.await.unwrap().unwrap();

            // Force first `set_theme(Light)` to time out at 45ms, then restore normal timeout
            client.set_state_rpc_timeout_for_test(Some(Duration::from_millis(45)));
            assert!(client.set_theme(ThemeKind::Light).await.is_err());
            client.set_state_rpc_timeout_for_test(Some(Duration::from_millis(500)));

            // `open_engine_session` must deterministically replay Light + 1 workspace folder first!
            let opened = client
                .open_engine_session(
                    "s-1",
                    "tab-1",
                    EngineKind::Codex,
                    "/Users/djf/develop/CS/Aexus-Code",
                    None,
                    "Test",
                    false,
                    None,
                )
                .await
                .unwrap();
            assert!(opened.ok);
            assert_eq!(opened.title.as_deref(), Some("light:1"));

            client.shutdown().await;
        });

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
