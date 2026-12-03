//! Thread-safe `WebviewController` orchestrating `ExtHostClient` and the native
//! macOS `WKWebView` pool (`MacWebviewManager`) or non-macOS `StubWebviewManager`.

use std::collections::HashMap;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};

use aexus_contract::{EngineKind, SessionId, ThemeKind};
use aexus_design::ThemeTokens;
use serde_json::Value;
use tokio::sync::{broadcast, mpsc};
use tracing::{debug, warn};

use crate::exthost_client::{ExtHostClient, ExtHostInboundEvent};
use crate::stub::PlatformWebviewCallbacks;
use crate::types::{
    CapturedWebviewFrame, WebviewHostEvent, WebviewSessionStatus, WebviewViewportSync,
};

#[cfg(target_os = "macos")]
type PlatformManager = crate::mac::MacWebviewManager;
#[cfg(not(target_os = "macos"))]
type PlatformManager = crate::stub::StubWebviewManager;

#[derive(Clone, Debug)]
struct OpenSessionParams {
    engine: EngineKind,
    cwd: String,
    external_session_id: Option<String>,
    title: String,
    read_only: bool,
}

#[derive(Default)]
struct SessionRegistry {
    statuses: HashMap<SessionId, WebviewSessionStatus>,
    session_to_webview: HashMap<SessionId, String>,
    webview_to_session: HashMap<String, SessionId>,
    webview_states: HashMap<SessionId, String>,
    last_open_params: HashMap<SessionId, OpenSessionParams>,
    // Distinguish a newly opened tab from delayed events of an earlier lifetime.
    open_tokens: HashMap<SessionId, String>,
    next_open_token: u64,
    last_viewport: Option<WebviewViewportSync>,
    occluded: bool,
    delivered_visibility: HashMap<String, bool>,
    last_workspaces: Vec<(String, String)>,
    last_theme_kind: Option<ThemeKind>,
}

struct ControllerInner {
    tokio_rt: tokio::runtime::Handle,
    storage_root: PathBuf,
    platform: PlatformManager,
    exthost: tokio::sync::Mutex<Option<Arc<ExtHostClient>>>,
    visibility_sync: tokio::sync::Mutex<()>,
    registry: RwLock<SessionRegistry>,
    events_tx: broadcast::Sender<WebviewHostEvent>,
    /// Stored to allow callbacks to reference the shared inner after `Arc::new_cyclic`.
    shutdown_requested: Mutex<bool>,
}

struct ControllerCallbacks {
    inner: std::sync::Weak<ControllerInner>,
}

impl PlatformWebviewCallbacks for ControllerCallbacks {
    fn on_webview_message(&self, session_id: SessionId, payload_json: String) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let webview_id = inner
            .registry
            .read()
            .ok()
            .and_then(|r| r.session_to_webview.get(&session_id).cloned());
        let Some(webview_id) = webview_id else {
            return;
        };
        let msg_val: Value = serde_json::from_str(&payload_json).unwrap_or(Value::Null);
        let rt = inner.tokio_rt.clone();
        rt.spawn(async move {
            let client = inner.exthost.lock().await.clone();
            if let Some(client) = client {
                let _ = client.did_receive_message(&webview_id, msg_val).await;
            }
        });
    }

    fn on_webview_state(&self, session_id: SessionId, state_json: String) {
        debug!(
            target: "aexus_webview::controller",
            session_id = %session_id.as_str(),
            bytes = state_json.len(),
            "persisted webview state updated"
        );
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let trimmed = state_json.trim();
        let normalized = if trimmed.is_empty() || trimmed == "undefined" {
            None
        } else if serde_json::from_str::<Value>(trimmed).is_ok() {
            Some(trimmed.to_string())
        } else {
            return;
        };

        let webview_id = if let Ok(mut reg) = inner.registry.write() {
            match &normalized {
                Some(s) => {
                    reg.webview_states.insert(session_id.clone(), s.clone());
                }
                None => {
                    reg.webview_states.remove(&session_id);
                }
            }
            reg.session_to_webview.get(&session_id).cloned()
        } else {
            None
        };

        inner
            .platform
            .set_persisted_state(&session_id, normalized.clone());

        let state_path = webview_state_file_path(&inner.storage_root, &session_id);
        let rt = inner.tokio_rt.clone();
        rt.spawn(async move {
            if let Some(ref json_str) = normalized {
                if let Some(parent) = state_path.parent() {
                    let _ = tokio::fs::create_dir_all(parent).await;
                }
                let tmp_path = state_path.with_extension("json.tmp");
                if tokio::fs::write(&tmp_path, json_str.as_bytes()).await.is_ok() {
                    let _ = tokio::fs::rename(&tmp_path, &state_path).await;
                }
            } else {
                let _ = tokio::fs::remove_file(&state_path).await;
            }
            if let Some(wv_id) = webview_id
                && let Some(client) = inner.exthost.lock().await.clone()
            {
                let _ = client.did_update_state(&wv_id, normalized.as_deref()).await;
            }
        });
    }

    fn on_open_external(&self, uri: String) {
        if let Some(inner) = self.inner.upgrade() {
            let _ = inner.events_tx.send(WebviewHostEvent::OpenExternal { uri });
        }
    }

    fn on_shortcut_forward(&self, key: String, cmd: bool, shift: bool, alt: bool, ctrl: bool) {
        if let Some(inner) = self.inner.upgrade() {
            let _ = inner.events_tx.send(WebviewHostEvent::ShortcutForward {
                key,
                cmd,
                shift,
                alt,
                ctrl,
            });
        }
    }

    fn on_navigation_failed(&self, session_id: SessionId, error: String) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let status = WebviewSessionStatus::Error(format!("WebView navigation failed: {error}"));
        let (should_emit, webview_id) = if let Ok(mut reg) = inner.registry.write() {
            if !reg.statuses.contains_key(&session_id) {
                return;
            }
            reg.open_tokens.remove(&session_id);
            reg.statuses.insert(session_id.clone(), status.clone());
            let id = reg.session_to_webview.remove(&session_id);
            if let Some(ref id) = id {
                reg.webview_to_session.remove(id);
                reg.delivered_visibility.remove(id);
            }
            inner.platform.close_session(&session_id);
            (true, id)
        } else {
            (false, None)
        };

        if should_emit {
            let _ = inner.events_tx.send(WebviewHostEvent::StatusChanged {
                session_id,
                status,
            });
        }
        if let Some(wv_id) = webview_id {
            let inner_clone = Arc::clone(&inner);
            inner.tokio_rt.clone().spawn(async move {
                if let Some(client) = inner_clone.exthost.lock().await.clone() {
                    let _ = client.dispose_webview(&wv_id).await;
                }
            });
        }
    }
}

/// High-level, cloneable controller bridging GPUI tabs, macOS `WKWebView`s, and `aexus-exthost`.
#[derive(Clone)]
pub struct WebviewController {
    inner: Arc<ControllerInner>,
}

impl WebviewController {
    /// Creates a new `WebviewController` backed by `tokio_rt`.
    pub fn new(
        tokio_rt: tokio::runtime::Handle,
        storage_root: PathBuf,
        isolated_data_store: bool,
    ) -> Self {
        let (events_tx, _) = broadcast::channel(256);
        let inner = Arc::new_cyclic(|weak| {
            let callbacks: Arc<dyn PlatformWebviewCallbacks> = Arc::new(ControllerCallbacks {
                inner: weak.clone(),
            });
            ControllerInner {
                tokio_rt,
                storage_root,
                platform: PlatformManager::new(isolated_data_store, callbacks),
                exthost: tokio::sync::Mutex::new(None),
                visibility_sync: tokio::sync::Mutex::new(()),
                registry: RwLock::new(SessionRegistry::default()),
                events_tx,
                shutdown_requested: Mutex::new(false),
            }
        });
        Self { inner }
    }

    /// Attaches GPUI's `NSView*` (`GPUIView`) as the parent container for pooled WebViews.
    pub fn attach_parent_ns_view(&self, ns_view: *mut c_void) {
        self.inner.platform.attach_parent_ns_view(ns_view);
    }

    /// Spawns and initializes `aexus-exthost` asynchronously with initial workspace folders and theme.
    pub fn init_exthost(&self, workspaces: Vec<(String, String)>, theme_kind: ThemeKind) {
        if let Ok(mut reg) = self.inner.registry.write() {
            reg.last_workspaces = workspaces.clone();
            reg.last_theme_kind = Some(theme_kind);
        }
        let inner = Arc::clone(&self.inner);
        self.inner.tokio_rt.spawn(async move {
            if let Err(err) = ensure_exthost_ready(&inner, Some((workspaces, theme_kind))).await {
                warn!(target: "aexus_webview::controller", "exthost init failed: {err}");
            }
        });
    }

    /// Opens (or resumes) an official VS Code extension WebView session for `session_id`.
    pub fn open_session(
        &self,
        session_id: SessionId,
        engine: EngineKind,
        cwd: String,
        external_session_id: Option<String>,
        title: String,
        read_only: bool,
    ) {
        let token = {
            let Ok(mut reg) = self.inner.registry.write() else { return };
            // Claim a new lifetime and publish Loading atomically. A duplicate open
            // must not replace the parameters of an already active webview.
            if matches!(
                reg.statuses.get(&session_id),
                Some(WebviewSessionStatus::Loading | WebviewSessionStatus::Ready { .. })
            ) {
                return;
            }
            reg.next_open_token = reg.next_open_token.wrapping_add(1);
            let token = format!("aexus-open-{}", reg.next_open_token);
            reg.open_tokens.insert(session_id.clone(), token.clone());
            reg.last_open_params.insert(
                session_id.clone(),
                OpenSessionParams {
                    engine,
                    cwd: cwd.clone(),
                    external_session_id: external_session_id.clone(),
                    title: title.clone(),
                    read_only,
                },
            );
            reg.statuses
                .insert(session_id.clone(), WebviewSessionStatus::Loading);
            token
        };
        let _ = self.inner.events_tx.send(WebviewHostEvent::StatusChanged {
            session_id: session_id.clone(),
            status: WebviewSessionStatus::Loading,
        });

        let inner = Arc::clone(&self.inner);
        self.inner.tokio_rt.spawn(async move {
            let persisted_state = hydrate_persisted_state(&inner, &session_id).await;
            inner
                .platform
                .set_persisted_state(&session_id, persisted_state.clone());

            let client = match ensure_exthost_ready(&inner, None).await {
                Ok(c) => c,
                Err(err) => {
                    fail_open(&inner, &session_id, &token, err.to_string());
                    return;
                }
            };

            if !is_current_open(&inner, &session_id, &token) {
                return;
            }
            match client
                .open_engine_session(
                    session_id.as_str(),
                    &token,
                    engine,
                    &cwd,
                    external_session_id.as_deref(),
                    &title,
                    read_only,
                )
                .await
            {
                Ok(res) if res.ok => {
                    let webview_id = res
                        .webview_id
                        .unwrap_or_else(|| format!("wv-{}", session_id.as_str()));
                    let extension_id = res
                        .extension_id
                        .unwrap_or_else(|| engine.as_str().to_string());
                    let status = WebviewSessionStatus::Ready {
                        webview_id: webview_id.clone(),
                        extension_id,
                    };
                    let accepted = inner.registry.write().is_ok_and(|mut reg| {
                        if reg.open_tokens.get(&session_id) != Some(&token) {
                            return false;
                        }
                        if let Some(previous) = reg
                            .session_to_webview
                            .insert(session_id.clone(), webview_id.clone())
                            && previous != webview_id
                        {
                            reg.webview_to_session.remove(&previous);
                            reg.delivered_visibility.remove(&previous);
                        }
                        reg.webview_to_session
                            .insert(webview_id.clone(), session_id.clone());
                        reg.statuses.insert(session_id.clone(), status.clone());
                        true
                    });
                    if !accepted {
                        // A close/reload occurred while the extension was creating its panel.
                        // Dispose only the obsolete instance, not a currently mapped webview.
                        let mapped = inner
                            .registry
                            .read()
                            .is_ok_and(|reg| reg.webview_to_session.contains_key(&webview_id));
                        if !mapped {
                            let _ = client.dispose_webview(&webview_id).await;
                        }
                        return;
                    }
                    if let Some(ref st) = persisted_state {
                        let _ = client.did_update_state(&webview_id, Some(st)).await;
                    }
                    let _ = inner.events_tx.send(WebviewHostEvent::StatusChanged {
                        session_id: session_id.clone(),
                        status,
                    });
                    queue_visibility_sync(&inner);
                    if let Some(new_title) = res.title
                        && !new_title.is_empty()
                    {
                        let _ = inner.events_tx.send(WebviewHostEvent::TitleChanged {
                            session_id: session_id.clone(),
                            title: new_title,
                        });
                    }
                    if let Some(html_url) = res.html_url {
                        // `ensure_and_load` skips identical in-flight URLs while navigating
                        // whenever a splash panel was replaced by a final panel or updated HTML.
                        inner.platform.ensure_and_load(&session_id, &html_url);
                        let cached_vp = inner
                            .registry
                            .read()
                            .ok()
                            .and_then(|r| r.last_viewport.clone());
                        if let Some(vp) = cached_vp
                            && vp.session_id == session_id
                        {
                            inner.platform.sync_viewport(&vp);
                        }
                    }
                }
                Ok(res) => {
                    let msg = res.error.unwrap_or_else(|| {
                        format!("failed to open {} extension webview", engine.display_name())
                    });
                    fail_open(&inner, &session_id, &token, msg);
                }
                Err(err) => {
                    fail_open(&inner, &session_id, &token, err.to_string());
                }
            }
        });
    }

    /// Synchronizes active tab bounds, zoom, and visibility to the native WebView pool.
    pub fn sync_viewport(&self, sync: WebviewViewportSync) {
        let changed = if let Ok(mut reg) = self.inner.registry.write() {
            let affects_active = sync.visible
                || reg
                    .last_viewport
                    .as_ref()
                    .is_none_or(|p| p.session_id == sync.session_id);
            if affects_active {
                let changed = reg
                    .last_viewport
                    .as_ref()
                    .map(|p| p.session_id != sync.session_id || p.visible != sync.visible)
                    .unwrap_or(true);
                reg.last_viewport = Some(sync.clone());
                changed
            } else {
                false
            }
        } else {
            false
        };

        self.inner.platform.sync_viewport(&sync);
        if changed {
            queue_visibility_sync(&self.inner);
        }
    }

    /// Immediately hides or restores the active `WKWebView` when a GPUI overlay opens/closes.
    pub fn set_occluded(&self, occluded: bool) {
        let changed = if let Ok(mut reg) = self.inner.registry.write() {
            let diff = reg.occluded != occluded;
            reg.occluded = occluded;
            diff
        } else {
            false
        };
        self.inner.platform.set_occluded(occluded);
        if changed {
            queue_visibility_sync(&self.inner);
        }
    }

    /// Pushes live theme tokens to all pooled `WKWebView`s and notifies `aexus-exthost`.
    pub fn set_theme(&self, tokens: ThemeTokens, kind: ThemeKind) {
        if let Ok(mut reg) = self.inner.registry.write() {
            reg.last_theme_kind = Some(kind);
        }
        self.inner.platform.apply_theme(tokens, kind);

        let inner = Arc::clone(&self.inner);
        self.inner.tokio_rt.spawn(async move {
            let client = inner.exthost.lock().await.clone();
            if let Some(client) = client {
                let _ = client.set_theme(kind).await;
            }
        });
    }

    /// Updates workspace folders in `aexus-exthost`.
    pub fn set_workspace_folders(&self, folders: Vec<(String, String)>) {
        if let Ok(mut reg) = self.inner.registry.write() {
            reg.last_workspaces = folders.clone();
        }
        let inner = Arc::clone(&self.inner);
        self.inner.tokio_rt.spawn(async move {
            let client = inner.exthost.lock().await.clone();
            if let Some(client) = client {
                let _ = client.set_workspace_folders(&folders).await;
            }
        });
    }

    /// Reloads the native WebView for `session_id`, or re-invokes `open_session`
    /// when no live WebView exists (e.g. retrying after an `Error` state).
    pub fn reload_session(&self, session_id: &SessionId) {
        if self.inner.platform.has_webview(session_id) && self.session_status(session_id).is_ready()
        {
            self.inner.platform.reload_session(session_id);
            let cached_vp = self
                .inner
                .registry
                .read()
                .ok()
                .and_then(|r| r.last_viewport.clone());
            if let Some(vp) = cached_vp
                && &vp.session_id == session_id
            {
                self.inner.platform.sync_viewport(&vp);
            }
            return;
        }

        let (retry_params, stale_wv_id) = if let Ok(mut reg) = self.inner.registry.write() {
            reg.statuses.remove(session_id);
            reg.open_tokens.remove(session_id);
            let wv_id = reg.session_to_webview.remove(session_id);
            if let Some(ref id) = wv_id {
                reg.webview_to_session.remove(id);
                reg.delivered_visibility.remove(id);
            }
            (reg.last_open_params.get(session_id).cloned(), wv_id)
        } else {
            (None, None)
        };

        if let Some(webview_id) = stale_wv_id {
            let inner = Arc::clone(&self.inner);
            self.inner.tokio_rt.spawn(async move {
                let client = inner.exthost.lock().await.clone();
                if let Some(client) = client {
                    let _ = client.did_dispose(&webview_id).await;
                    let _ = client.dispose_webview(&webview_id).await;
                }
            });
        }

        if let Some(params) = retry_params {
            self.inner.platform.close_session(session_id);
            self.open_session(
                session_id.clone(),
                params.engine,
                params.cwd,
                params.external_session_id,
                params.title,
                params.read_only,
            );
        }
    }

    /// Disposes both the native `WKWebView` and the `aexus-exthost` webview for `session_id`.
    pub fn close_session(&self, session_id: &SessionId) {
        let webview_id = if let Ok(mut reg) = self.inner.registry.write() {
            reg.statuses.remove(session_id);
            reg.open_tokens.remove(session_id);
            reg.last_open_params.remove(session_id);
            if reg
                .last_viewport
                .as_ref()
                .is_some_and(|vp| &vp.session_id == session_id)
            {
                reg.last_viewport = None;
            }
            let wv_id = reg.session_to_webview.remove(session_id);
            if let Some(ref id) = wv_id {
                reg.webview_to_session.remove(id);
                reg.delivered_visibility.remove(id);
            }
            wv_id
        } else {
            None
        };

        self.inner.platform.close_session(session_id);

        if let Some(webview_id) = webview_id {
            let inner = Arc::clone(&self.inner);
            self.inner.tokio_rt.spawn(async move {
                let client = inner.exthost.lock().await.clone();
                if let Some(client) = client {
                    let _ = client.did_dispose(&webview_id).await;
                    let _ = client.dispose_webview(&webview_id).await;
                }
            });
        }
    }

    /// Returns the current `WebviewSessionStatus` for `session_id`.
    pub fn session_status(&self, session_id: &SessionId) -> WebviewSessionStatus {
        self.inner
            .registry
            .read()
            .ok()
            .and_then(|r| r.statuses.get(session_id).cloned())
            .unwrap_or(WebviewSessionStatus::Idle)
    }

    /// Inserts non-submitting composer text into the active visible loaded WebView for `session_id`.
    /// Returns `true` only when `session_id` is `Ready`, non-read-only, unoccluded, actively visible,
    /// and its native `WKWebView` has finished initial load and accepted the queued DOM insertion.
    pub fn insert_composer_text(&self, session_id: &SessionId, text: &str) -> bool {
        if text.trim().is_empty() {
            return false;
        }
        let allowed = self
            .inner
            .registry
            .read()
            .map(|reg| {
                matches!(
                    reg.statuses.get(session_id),
                    Some(WebviewSessionStatus::Ready { .. })
                ) && reg
                    .last_open_params
                    .get(session_id)
                    .is_some_and(|p| !p.read_only)
                    && !reg.occluded
                    && reg.last_viewport.as_ref().is_some_and(|vp| {
                        &vp.session_id == session_id && vp.visible && vp.rect.is_valid()
                    })
            })
            .unwrap_or(false);
        if !allowed {
            return false;
        }
        self.inner.platform.insert_composer_text(session_id, text)
    }

    /// Returns `true` if `session_id` has an active Ready webview in the pool.
    pub fn has_active_webview(&self, session_id: &SessionId) -> bool {
        self.session_status(session_id).is_ready() && self.inner.platform.has_webview(session_id)
    }

    /// Lists all session IDs currently backed by a Loading or Ready extension WebView.
    pub fn active_webview_session_ids(&self) -> Vec<SessionId> {
        self.inner
            .registry
            .read()
            .map(|r| {
                r.statuses
                    .iter()
                    .filter(|(_, s)| {
                        matches!(
                            s,
                            WebviewSessionStatus::Loading | WebviewSessionStatus::Ready { .. }
                        )
                    })
                    .map(|(id, _)| id.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Subscribes to host events (status/title changes, file/diff/external opens, shortcuts, logs).
    pub fn subscribe_events(&self) -> broadcast::Receiver<WebviewHostEvent> {
        self.inner.events_tx.subscribe()
    }

    /// Captures the currently visible native `WKWebView` offscreen into RGBA8 pixels.
    pub fn capture_visible_webview_rgba(&self, timeout_ms: u64) -> Option<CapturedWebviewFrame> {
        self.inner.platform.capture_visible_webview_rgba(timeout_ms)
    }

    /// Cleanly tears down all pooled WebViews and terminates the `aexus-exthost` child process.
    pub fn shutdown(&self) {
        if let Ok(mut flag) = self.inner.shutdown_requested.lock() {
            *flag = true;
        }
        self.inner.platform.shutdown();
        let inner = Arc::clone(&self.inner);
        let fut = async move {
            let client = inner.exthost.lock().await.take();
            if let Some(client) = client {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(1500),
                    client.shutdown(),
                )
                .await;
            }
        };
        if tokio::runtime::Handle::try_current().is_ok() {
            self.inner.tokio_rt.spawn(fut);
        } else {
            self.inner.tokio_rt.block_on(fut);
        }
    }
}

fn webview_state_file_path(storage_root: &Path, session_id: &SessionId) -> PathBuf {
    let raw = session_id.as_str();
    let mut fnv: u64 = 0xcbf2_9ce4_8422_2325;
    for b in raw.as_bytes() {
        fnv ^= u64::from(*b);
        fnv = fnv.wrapping_mul(0x0100_0000_01b3);
    }
    let prefix: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(36)
        .collect();
    let stem = if prefix.is_empty() {
        format!("s_{fnv:016x}")
    } else {
        format!("{prefix}_{fnv:016x}")
    };
    storage_root.join("webview-state").join(format!("{stem}.json"))
}

async fn hydrate_persisted_state(inner: &ControllerInner, session_id: &SessionId) -> Option<String> {
    if let Ok(reg) = inner.registry.read()
        && let Some(cached) = reg.webview_states.get(session_id)
    {
        return Some(cached.clone());
    }
    let path = webview_state_file_path(&inner.storage_root, session_id);
    let text = tokio::fs::read_to_string(&path).await.ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() || serde_json::from_str::<Value>(trimmed).is_err() {
        return None;
    }
    let owned = trimmed.to_string();
    if let Ok(mut reg) = inner.registry.write() {
        reg.webview_states.insert(session_id.clone(), owned.clone());
    }
    Some(owned)
}

fn is_current_open(inner: &ControllerInner, sid: &SessionId, token: &str) -> bool {
    inner
        .registry
        .read()
        .is_ok_and(|reg| reg.open_tokens.get(sid).is_some_and(|current| current == token))
}

fn fail_open(inner: &Arc<ControllerInner>, sid: &SessionId, token: &str, message: String) {
    let status = WebviewSessionStatus::Error(message);
    let webview_id = {
        let Ok(mut reg) = inner.registry.write() else { return };
        if !reg.open_tokens.get(sid).is_some_and(|current| current == token) {
            return;
        }
        reg.open_tokens.remove(sid);
        reg.statuses.insert(sid.clone(), status.clone());
        let id = reg.session_to_webview.remove(sid);
        if let Some(ref id) = id {
            reg.webview_to_session.remove(id);
            reg.delivered_visibility.remove(id);
        }
        // Native dispatch is queued while the lifetime remains protected by the lock.
        inner.platform.close_session(sid);
        id
    };
    let _ = inner.events_tx.send(WebviewHostEvent::StatusChanged {
        session_id: sid.clone(),
        status,
    });
    if let Some(id) = webview_id {
        let inner = Arc::clone(inner);
        inner.tokio_rt.clone().spawn(async move {
            if let Some(client) = inner.exthost.lock().await.clone() {
                let _ = client.dispose_webview(&id).await;
            }
        });
    }
}

// Reconcile visibility for every mapped panel, serialized so rapid A→B→A switches
// cannot deliver older visibility notifications after newer ones.
fn queue_visibility_sync(inner: &Arc<ControllerInner>) {
    let inner = Arc::clone(inner);
    inner.tokio_rt.clone().spawn(async move {
        let _serial = inner.visibility_sync.lock().await;
        let Some(client) = inner.exthost.lock().await.clone() else { return };
        let changes = inner
            .registry
            .read()
            .map(|reg| {
                let occluded = reg.occluded;
                reg.session_to_webview
                    .iter()
                    .filter_map(|(sid, id)| {
                        let visible = !occluded
                            && reg
                                .last_viewport
                                .as_ref()
                                .is_some_and(|vp| vp.visible && &vp.session_id == sid);
                        (reg.delivered_visibility.get(id) != Some(&visible))
                            .then(|| (id.clone(), visible))
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for (id, visible) in changes {
            if client.did_change_visibility(&id, visible, visible).await.is_ok()
                && let Ok(mut reg) = inner.registry.write()
                && reg.webview_to_session.contains_key(&id)
            {
                reg.delivered_visibility.insert(id, visible);
            }
        }
    });
}

fn set_session_status(
    inner: &ControllerInner,
    session_id: &SessionId,
    status: WebviewSessionStatus,
) {
    if let Ok(mut reg) = inner.registry.write() {
        reg.statuses.insert(session_id.clone(), status.clone());
    }
    let _ = inner.events_tx.send(WebviewHostEvent::StatusChanged {
        session_id: session_id.clone(),
        status,
    });
}

async fn ensure_exthost_ready(
    inner: &Arc<ControllerInner>,
    explicit_init: Option<(Vec<(String, String)>, ThemeKind)>,
) -> anyhow::Result<Arc<ExtHostClient>> {
    let mut guard = inner.exthost.lock().await;
    if let Some(existing) = guard.as_ref()
        && existing.is_alive()
    {
        return Ok(Arc::clone(existing));
    }

    let (tx, rx) = mpsc::unbounded_channel();
    let client = Arc::new(ExtHostClient::spawn(&inner.tokio_rt, tx)?);
    let (workspaces, theme_kind) = match explicit_init {
        Some(pair) => pair,
        None => inner
            .registry
            .read()
            .map(|r| {
                (
                    r.last_workspaces.clone(),
                    r.last_theme_kind.unwrap_or(ThemeKind::Dark),
                )
            })
            .unwrap_or_else(|_| (Vec::new(), ThemeKind::Dark)),
    };

    client
        .init(&workspaces, &inner.storage_root, theme_kind)
        .await?;

    spawn_inbound_event_pump(Arc::clone(inner), rx);
    *guard = Some(Arc::clone(&client));
    Ok(client)
}

fn spawn_inbound_event_pump(
    inner: Arc<ControllerInner>,
    mut rx: mpsc::UnboundedReceiver<ExtHostInboundEvent>,
) {
    inner.tokio_rt.clone().spawn(async move {
        while let Some(ev) = rx.recv().await {
            handle_inbound_event(&inner, ev);
        }
    });
}

fn handle_inbound_event(inner: &ControllerInner, event: ExtHostInboundEvent) {
    match event {
        ExtHostInboundEvent::WebviewCreate {
            webview_id,
            extension_id,
            title,
            tab_id,
        } => {
            if let Some(tab_id) = tab_id {
                let sid = inner.registry.write().ok().and_then(|mut reg| {
                    let sid = reg
                        .open_tokens
                        .iter()
                        .find_map(|(sid, token)| (token == &tab_id).then(|| sid.clone()))?;
                    if let Some(previous) = reg
                        .session_to_webview
                        .insert(sid.clone(), webview_id.clone())
                        && previous != webview_id
                    {
                        reg.webview_to_session.remove(&previous);
                        reg.delivered_visibility.remove(&previous);
                    }
                    reg.webview_to_session.insert(webview_id, sid.clone());
                    Some(sid)
                });
                // Creation alone is not readiness: HTML and the open result may arrive later.
                let _ = extension_id;
                if let Some(sid) = sid
                    && !title.is_empty()
                {
                    let _ = inner.events_tx.send(WebviewHostEvent::TitleChanged {
                        session_id: sid,
                        title,
                    });
                }
            }
        }
        ExtHostInboundEvent::WebviewSetHtml {
            webview_id,
            html_url,
        } => {
            let sid = inner
                .registry
                .read()
                .ok()
                .and_then(|r| r.webview_to_session.get(&webview_id).cloned());
            if let Some(sid) = sid {
                inner.platform.ensure_and_load(&sid, &html_url);
            }
        }
        ExtHostInboundEvent::WebviewSetTitle { webview_id, title } => {
            let sid = inner
                .registry
                .read()
                .ok()
                .and_then(|r| r.webview_to_session.get(&webview_id).cloned());
            if let Some(sid) = sid {
                let _ = inner.events_tx.send(WebviewHostEvent::TitleChanged {
                    session_id: sid,
                    title,
                });
            }
        }
        ExtHostInboundEvent::WebviewReveal { .. } => {}
        ExtHostInboundEvent::WebviewPostMessage {
            webview_id,
            message,
        } => {
            let sid = inner
                .registry
                .read()
                .ok()
                .and_then(|r| r.webview_to_session.get(&webview_id).cloned());
            if let Some(sid) = sid
                && let Ok(payload_json) = serde_json::to_string(&message)
            {
                inner.platform.post_message_to_webview(&sid, &payload_json);
            }
        }
        ExtHostInboundEvent::WebviewNativeSession {
            webview_id,
            native_id,
        } => {
            let session_id = inner
                .registry
                .read()
                .ok()
                .and_then(|r| r.webview_to_session.get(&webview_id).cloned());
            if let Some(session_id) = session_id {
                let _ = inner
                    .events_tx
                    .send(WebviewHostEvent::NativeSession { session_id, native_id });
            }
        }
        ExtHostInboundEvent::WebviewDispose { webview_id } => {
            let sid = inner
                .registry
                .write()
                .ok()
                .and_then(|mut r| {
                    let sid = r.webview_to_session.remove(&webview_id);
                    r.delivered_visibility.remove(&webview_id);
                    if let Some(ref s) = sid {
                        if r.session_to_webview.get(s) != Some(&webview_id) {
                            return None;
                        }
                        r.session_to_webview.remove(s);
                        // If a session open is still in-flight (Loading), keep its open_token
                        // alive so an extension replacing a transient splash panel does not
                        // abort the active open_session request.
                        if matches!(r.statuses.get(s), Some(WebviewSessionStatus::Loading)) {
                            return None;
                        }
                        r.open_tokens.remove(s);
                    }
                    sid
                });
            if let Some(sid) = sid {
                inner.platform.close_session(&sid);
                set_session_status(inner, &sid, WebviewSessionStatus::Idle);
            }
        }
        ExtHostInboundEvent::EditorOpenFile { path, line, column } => {
            let _ = inner
                .events_tx
                .send(WebviewHostEvent::OpenFile { path, line, column });
        }
        ExtHostInboundEvent::EditorOpenDiff {
            left_path,
            right_path,
            title,
        } => {
            let _ = inner.events_tx.send(WebviewHostEvent::OpenDiff {
                left_path,
                right_path,
                title,
            });
        }
        ExtHostInboundEvent::EnvOpenExternal { uri } => {
            let _ = inner.events_tx.send(WebviewHostEvent::OpenExternal { uri });
        }
        ExtHostInboundEvent::LogOutput {
            channel,
            level,
            text,
        } => {
            let _ = inner.events_tx.send(WebviewHostEvent::LogOutput {
                channel,
                level,
                text,
            });
        }
        ExtHostInboundEvent::Exited { reason } => {
            let shutting_down = inner
                .shutdown_requested
                .lock()
                .map(|g| *g)
                .unwrap_or(false);
            if shutting_down {
                return;
            }
            let affected: Vec<SessionId> = if let Ok(mut reg) = inner.registry.write() {
                reg.open_tokens.clear();
                reg.session_to_webview.clear();
                reg.webview_to_session.clear();
                reg.delivered_visibility.clear();
                reg.statuses
                    .iter()
                    .filter(|(_, st)| !matches!(st, WebviewSessionStatus::Idle))
                    .map(|(sid, _)| sid.clone())
                    .collect()
            } else {
                Vec::new()
            };
            for sid in affected {
                inner.platform.close_session(&sid);
                set_session_status(
                    inner,
                    &sid,
                    WebviewSessionStatus::Error(reason.clone()),
                );
            }
        }
    }
}
