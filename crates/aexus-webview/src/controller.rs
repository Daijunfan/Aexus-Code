//! Thread-safe `WebviewController` orchestrating `ExtHostClient` and the native
//! macOS `WKWebView` pool (`MacWebviewManager`) or non-macOS `StubWebviewManager`.

use std::collections::HashMap;
use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};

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

const EVENT_BROADCAST_CAPACITY: usize = 4096;
const LOG_BACKPRESSURE_WATERMARK: usize = 3072;
const MAX_PENDING_UNMAPPED_MESSAGES: usize = 128;
const MAX_PENDING_OUTBOUND_MESSAGES: usize = 256;
const MAX_UNMAPPED_WEBVIEW_KEYS: usize = 64;
const MAX_CACHED_NATIVE_SESSION_IDS: usize = 512;

#[derive(Clone, Debug)]
struct OpenSessionParams {
    engine: EngineKind,
    cwd: String,
    external_session_id: Option<String>,
    title: String,
    read_only: bool,
    remote_host: Option<crate::types::RemoteHostTransport>,
}

enum OutboundWebviewMsg {
    Deliver {
        session_id: SessionId,
        payload: Value,
    },
    FlushSession {
        session_id: SessionId,
    },
}

#[derive(Default)]
struct PendingWebviewBindings {
    native_id: Option<String>,
    title: Option<String>,
    html_url: Option<String>,
    inbound_messages: Vec<String>,
    has_pending_outbound: bool,
}

#[derive(Default)]
struct SessionRegistry {
    statuses: HashMap<SessionId, WebviewSessionStatus>,
    session_to_webview: HashMap<SessionId, String>,
    webview_to_session: HashMap<String, SessionId>,
    /// Cached persisted state per session: `Some(Some(json))` = active state, `Some(None)` = cleared.
    webview_states: HashMap<SessionId, Option<String>>,
    webview_state_seqs: HashMap<SessionId, u64>,
    next_state_seq: u64,
    last_open_params: HashMap<SessionId, OpenSessionParams>,
    /// Confirmed native session ID bound to each `SessionId` for replay & reload recovery.
    session_native_ids: HashMap<SessionId, String>,
    /// Early `webview.nativeSession` events keyed by `webview_id` before `webview_to_session` maps.
    pending_native_ids: HashMap<String, String>,
    /// Early `webview.setTitle` events keyed by `webview_id` before `webview_to_session` maps.
    pending_titles: HashMap<String, String>,
    /// Early `webview.setHtml` URLs keyed by `webview_id` before `webview_to_session` maps.
    pending_html_urls: HashMap<String, String>,
    /// Early `webview.postMessage` payloads keyed by `webview_id` before `webview_to_session` maps.
    pending_inbound_messages: HashMap<String, Vec<String>>,
    /// Early WebView -> ExtHost messages arriving while `session_id` is `Loading`.
    pending_outbound_messages: HashMap<SessionId, Vec<Value>>,
    // Distinguish a newly opened tab from delayed events of an earlier lifetime.
    open_tokens: HashMap<SessionId, String>,
    next_open_token: u64,
    active_exthost_epoch: u64,
    last_viewport: Option<WebviewViewportSync>,
    occluded: bool,
    delivered_visibility: HashMap<String, bool>,
    last_workspaces: Vec<(String, String)>,
    last_theme_kind: Option<ThemeKind>,
    has_explicit_theme_tokens: bool,
}

struct ControllerInner {
    tokio_rt: tokio::runtime::Handle,
    storage_root: PathBuf,
    platform: PlatformManager,
    exthost: tokio::sync::Mutex<Option<(u64, Arc<ExtHostClient>)>>,
    next_exthost_epoch: AtomicU64,
    visibility_sync: tokio::sync::Mutex<()>,
    state_persist_sync: tokio::sync::Mutex<()>,
    outbound_tx: mpsc::UnboundedSender<OutboundWebviewMsg>,
    registry: RwLock<SessionRegistry>,
    events_tx: broadcast::Sender<WebviewHostEvent>,
    /// Stored to allow callbacks to reference the shared inner after `Arc::new_cyclic`.
    shutdown_requested: Mutex<bool>,
}

struct ControllerCallbacks {
    inner: Weak<ControllerInner>,
}

impl PlatformWebviewCallbacks for ControllerCallbacks {
    fn on_webview_message(&self, session_id: SessionId, payload_json: String) {
        let Some(inner) = self.inner.upgrade() else {
            return;
        };
        let raw_val: Value = serde_json::from_str(&payload_json).unwrap_or(Value::Null);
        let payload = unwrap_webview_fifo_envelope(raw_val);
        let _ = inner
            .outbound_tx
            .send(OutboundWebviewMsg::Deliver { session_id, payload });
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
        let normalized = if trimmed.is_empty() || trimmed == "undefined" || trimmed == "null" {
            None
        } else if serde_json::from_str::<Value>(trimmed).is_ok() {
            Some(trimmed.to_string())
        } else {
            return;
        };

        let seq = if let Ok(mut reg) = inner.registry.write() {
            reg.next_state_seq = reg.next_state_seq.wrapping_add(1);
            let seq = reg.next_state_seq;
            reg.webview_state_seqs.insert(session_id.clone(), seq);
            reg.webview_states
                .insert(session_id.clone(), normalized.clone());
            seq
        } else {
            return;
        };

        inner
            .platform
            .set_persisted_state(&session_id, normalized);

        let state_path = webview_state_file_path(&inner.storage_root, &session_id);
        let rt = inner.tokio_rt.clone();
        rt.spawn(async move {
            let _serial = inner.state_persist_sync.lock().await;
            let current = inner.registry.read().ok().and_then(|reg| {
                let latest_seq = reg.webview_state_seqs.get(&session_id).copied()?;
                if latest_seq != seq {
                    return None;
                }
                let latest_state = reg.webview_states.get(&session_id).cloned().flatten();
                let wv_id = reg.session_to_webview.get(&session_id).cloned();
                Some((latest_state, wv_id))
            });
            let Some((latest_state, webview_id)) = current else {
                return;
            };

            if let Some(ref json_str) = latest_state {
                if let Some(parent) = state_path.parent() {
                    let _ = tokio::fs::create_dir_all(parent).await;
                }
                let tmp_path = state_path.with_extension(format!("json.{seq}.tmp"));
                if tokio::fs::write(&tmp_path, json_str.as_bytes()).await.is_ok() {
                    let _ = tokio::fs::rename(&tmp_path, &state_path).await;
                } else {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                }
            } else {
                let _ = tokio::fs::remove_file(&state_path).await;
            }
            if let Some(wv_id) = webview_id
                && let Some(client) = active_exthost_client(&inner).await
            {
                let _ = client.did_update_state(&wv_id, latest_state.as_deref()).await;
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
            reg.pending_outbound_messages.remove(&session_id);
            reg.statuses.insert(session_id.clone(), status.clone());
            let id = reg.session_to_webview.remove(&session_id);
            if let Some(ref id) = id {
                cleanup_webview_mappings(&mut reg, id);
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
                if let Some(client) = active_exthost_client(&inner_clone).await {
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
        let (events_tx, _) = broadcast::channel(EVENT_BROADCAST_CAPACITY);
        let (outbound_tx, outbound_rx) = mpsc::unbounded_channel();
        let pump_rt = tokio_rt.clone();
        let inner = Arc::new_cyclic(|weak| {
            let callbacks: Arc<dyn PlatformWebviewCallbacks> = Arc::new(ControllerCallbacks {
                inner: weak.clone(),
            });
            ControllerInner {
                tokio_rt,
                storage_root,
                platform: PlatformManager::new(isolated_data_store, callbacks),
                exthost: tokio::sync::Mutex::new(None),
                next_exthost_epoch: AtomicU64::new(1),
                visibility_sync: tokio::sync::Mutex::new(()),
                state_persist_sync: tokio::sync::Mutex::new(()),
                outbound_tx,
                registry: RwLock::new(SessionRegistry::default()),
                events_tx,
                shutdown_requested: Mutex::new(false),
            }
        });
        spawn_outbound_message_pump(&pump_rt, Arc::downgrade(&inner), outbound_rx);
        Self { inner }
    }

    /// Attaches GPUI's `NSView*` (`GPUIView`) as the parent container for pooled WebViews.
    pub fn attach_parent_ns_view(&self, ns_view: *mut c_void) {
        self.inner.platform.attach_parent_ns_view(ns_view);
    }

    /// Spawns and initializes `aexus-exthost` asynchronously with initial workspace folders and theme.
    pub fn init_exthost(&self, workspaces: Vec<(String, String)>, theme_kind: ThemeKind) {
        let apply_initial_theme = if let Ok(mut reg) = self.inner.registry.write() {
            reg.last_workspaces = workspaces;
            reg.last_theme_kind = Some(theme_kind);
            !reg.has_explicit_theme_tokens
        } else {
            false
        };
        if apply_initial_theme {
            let initial_tokens = match theme_kind {
                ThemeKind::Dark => ThemeTokens::dark(),
                ThemeKind::Light => ThemeTokens::light(),
            };
            self.inner.platform.apply_theme(initial_tokens, theme_kind);
        }
        let inner = Arc::clone(&self.inner);
        self.inner.tokio_rt.spawn(async move {
            if let Err(err) = ensure_exthost_ready(&inner).await {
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
        remote_host: Option<crate::types::RemoteHostTransport>,
    ) {
        let (token, effective_external_id) = {
            let Ok(mut reg) = self.inner.registry.write() else { return };
            // Claim a new lifetime and publish Loading atomically. A duplicate open
            // must not replace the parameters of an already active webview.
            if matches!(
                reg.statuses.get(&session_id),
                Some(WebviewSessionStatus::Loading | WebviewSessionStatus::Ready { .. })
            ) {
                return;
            }
            let effective_ext = external_session_id
                .filter(|s| !s.trim().is_empty())
                .or_else(|| reg.session_native_ids.get(&session_id).cloned());
            if let Some(ref ext_id) = effective_ext {
                reg.session_native_ids
                    .insert(session_id.clone(), ext_id.clone());
            }
            reg.next_open_token = reg.next_open_token.wrapping_add(1);
            let token = format!("aexus-open-{}", reg.next_open_token);
            reg.open_tokens.insert(session_id.clone(), token.clone());
            reg.pending_outbound_messages.remove(&session_id);
            reg.last_open_params.insert(
                session_id.clone(),
                OpenSessionParams {
                    engine,
                    cwd: cwd.clone(),
                    external_session_id: effective_ext.clone(),
                    title: title.clone(),
                    read_only,
                    remote_host: remote_host.clone(),
                },
            );
            reg.statuses
                .insert(session_id.clone(), WebviewSessionStatus::Loading);
            (token, effective_ext)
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
                .set_persisted_state(&session_id, persisted_state);

            let client = match ensure_exthost_ready(&inner).await {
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
                    effective_external_id.as_deref(),
                    &title,
                    read_only,
                    remote_host.as_ref(),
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
                    let outcome = inner.registry.write().ok().and_then(|mut reg| {
                        if reg.open_tokens.get(&session_id) != Some(&token) {
                            return None;
                        }
                        let bindings =
                            bind_webview_in_registry(&mut reg, &session_id, &webview_id);
                        if let Some(ref new_title) = res.title
                            && !new_title.is_empty()
                            && let Some(params) = reg.last_open_params.get_mut(&session_id)
                        {
                            params.title = new_title.clone();
                        }
                        reg.statuses.insert(session_id.clone(), status.clone());
                        let latest_state =
                            reg.webview_states.get(&session_id).cloned().flatten();
                        let cached_vp = reg.last_viewport.clone();
                        Some((bindings, latest_state, cached_vp))
                    });
                    let Some((bindings, latest_state, cached_vp)) = outcome else {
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
                    };

                    if let Some(ref st) = latest_state {
                        let _ = client.did_update_state(&webview_id, Some(st)).await;
                    }

                    if let Some(html_url) = res.html_url.or(bindings.html_url) {
                        if let Some(ref vp) = cached_vp
                            && vp.session_id != session_id
                        {
                            // User switched tabs while this session was still opening;
                            // force hidden before loading so it never flashes over the active tab.
                            inner.platform.sync_viewport(&WebviewViewportSync {
                                session_id: session_id.clone(),
                                rect: crate::types::WebviewViewportRect::default(),
                                zoom: vp.zoom,
                                visible: false,
                            });
                        }
                        // `ensure_and_load` skips identical in-flight URLs while navigating
                        // whenever a splash panel was replaced by a final panel or updated HTML.
                        inner.platform.ensure_and_load(&session_id, &html_url);
                        if let Some(vp) = cached_vp
                            && vp.session_id == session_id
                        {
                            inner.platform.sync_viewport(&vp);
                        }
                    }

                    for msg_json in bindings.inbound_messages {
                        inner.platform.post_message_to_webview(&session_id, &msg_json);
                    }

                    let _ = inner.events_tx.send(WebviewHostEvent::StatusChanged {
                        session_id: session_id.clone(),
                        status,
                    });
                    queue_visibility_sync(&inner);

                    let resolved_title = res
                        .title
                        .filter(|t| !t.is_empty())
                        .or(bindings.title.filter(|t| !t.is_empty()));
                    if let Some(new_title) = resolved_title {
                        let _ = inner.events_tx.send(WebviewHostEvent::TitleChanged {
                            session_id: session_id.clone(),
                            title: new_title,
                        });
                    }
                    if let Some(native_id) = bindings.native_id {
                        let _ = inner.events_tx.send(WebviewHostEvent::NativeSession {
                            session_id: session_id.clone(),
                            native_id,
                        });
                    }
                    if bindings.has_pending_outbound {
                        let _ = inner.outbound_tx.send(OutboundWebviewMsg::FlushSession {
                            session_id,
                        });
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
                || sync.rect.is_valid()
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
            reg.has_explicit_theme_tokens = true;
        }
        self.inner.platform.apply_theme(tokens, kind);

        let inner = Arc::clone(&self.inner);
        self.inner.tokio_rt.spawn(async move {
            if let Some(client) = active_exthost_client(&inner).await {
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
            if let Some(client) = active_exthost_client(&inner).await {
                let _ = client.set_workspace_folders(&folders).await;
            }
        });
    }

    /// Reloads the native WebView for `session_id`, or re-invokes `open_session`
    /// when no live WebView exists (e.g. retrying after an `Error` or `aexus-exthost` crash).
    pub fn reload_session(&self, session_id: &SessionId) {
        let exthost_alive = self
            .inner
            .exthost
            .try_lock()
            .map(|g| g.as_ref().is_some_and(|(_, c)| c.is_alive()))
            .unwrap_or(true);

        if exthost_alive
            && self.inner.platform.has_webview(session_id)
            && self.session_status(session_id).is_ready()
        {
            self.inner.platform.reload_session(session_id);
            let (cached_vp, native_id) = self
                .inner
                .registry
                .read()
                .ok()
                .map(|r| {
                    (
                        r.last_viewport.clone(),
                        r.session_native_ids.get(session_id).cloned(),
                    )
                })
                .unwrap_or((None, None));
            if let Some(vp) = cached_vp
                && &vp.session_id == session_id
            {
                self.inner.platform.sync_viewport(&vp);
            }
            if let Some(native_id) = native_id {
                let _ = self.inner.events_tx.send(WebviewHostEvent::NativeSession {
                    session_id: session_id.clone(),
                    native_id,
                });
            }
            return;
        }

        let (retry_params, stale_wv_id) = if let Ok(mut reg) = self.inner.registry.write() {
            reg.statuses.remove(session_id);
            reg.open_tokens.remove(session_id);
            reg.pending_outbound_messages.remove(session_id);
            let wv_id = reg.session_to_webview.remove(session_id);
            if let Some(ref id) = wv_id {
                cleanup_webview_mappings(&mut reg, id);
            }
            let mut params = reg.last_open_params.get(session_id).cloned();
            if let Some(ref mut p) = params
                && p.external_session_id.is_none()
                && let Some(bound_id) = reg.session_native_ids.get(session_id)
            {
                p.external_session_id = Some(bound_id.clone());
            }
            (params, wv_id)
        } else {
            (None, None)
        };

        if let Some(webview_id) = stale_wv_id {
            let inner = Arc::clone(&self.inner);
            self.inner.tokio_rt.spawn(async move {
                if let Some(client) = active_exthost_client(&inner).await {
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
                params.remote_host,
            );
        }
    }

    /// Disposes both the native `WKWebView` and the `aexus-exthost` webview for `session_id`.
    pub fn close_session(&self, session_id: &SessionId) {
        let webview_id = if let Ok(mut reg) = self.inner.registry.write() {
            reg.statuses.remove(session_id);
            reg.open_tokens.remove(session_id);
            reg.last_open_params.remove(session_id);
            reg.pending_outbound_messages.remove(session_id);
            if reg
                .last_viewport
                .as_ref()
                .is_some_and(|vp| &vp.session_id == session_id)
            {
                reg.last_viewport = None;
            }
            let wv_id = reg.session_to_webview.remove(session_id);
            if let Some(ref id) = wv_id {
                cleanup_webview_mappings(&mut reg, id);
            }
            wv_id
        } else {
            None
        };

        self.inner.platform.close_session(session_id);

        if let Some(webview_id) = webview_id {
            let inner = Arc::clone(&self.inner);
            self.inner.tokio_rt.spawn(async move {
                if let Some(client) = active_exthost_client(&inner).await {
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

    /// Returns the last confirmed native engine session ID bound to `session_id`, if any.
    #[allow(dead_code)]
    pub fn session_native_id(&self, session_id: &SessionId) -> Option<String> {
        self.inner
            .registry
            .read()
            .ok()
            .and_then(|r| r.session_native_ids.get(session_id).cloned())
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
            let client = inner.exthost.lock().await.take().map(|(_, c)| c);
            if let Some(client) = client {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(1500),
                    client.shutdown(),
                )
                .await;
            }
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                tokio::task::block_in_place(|| self.inner.tokio_rt.block_on(fut));
            } else {
                self.inner.tokio_rt.spawn(fut);
            }
        } else {
            self.inner.tokio_rt.block_on(fut);
        }
    }
}

fn unwrap_webview_fifo_envelope(val: Value) -> Value {
    if let Value::Object(mut map) = val {
        if map.get("__aexusFifoSeq").is_some_and(Value::is_number)
            && map.contains_key("__aexusPayload")
        {
            return map.remove("__aexusPayload").unwrap_or(Value::Null);
        }
        Value::Object(map)
    } else {
        val
    }
}

fn cleanup_webview_mappings(reg: &mut SessionRegistry, webview_id: &str) {
    reg.webview_to_session.remove(webview_id);
    reg.delivered_visibility.remove(webview_id);
    reg.pending_native_ids.remove(webview_id);
    reg.pending_titles.remove(webview_id);
    reg.pending_html_urls.remove(webview_id);
    reg.pending_inbound_messages.remove(webview_id);
}

fn record_native_id_in_registry(reg: &mut SessionRegistry, session_id: &SessionId, native_id: &str) {
    let trimmed = native_id.trim();
    if trimmed.is_empty() {
        return;
    }
    if !reg.session_native_ids.contains_key(session_id)
        && reg.session_native_ids.len() >= MAX_CACHED_NATIVE_SESSION_IDS
        && let Some(evict_key) = reg
            .session_native_ids
            .keys()
            .find(|k| !reg.statuses.contains_key(*k))
            .cloned()
    {
        reg.session_native_ids.remove(&evict_key);
    }
    reg.session_native_ids
        .insert(session_id.clone(), trimmed.to_owned());
    if let Some(params) = reg.last_open_params.get_mut(session_id) {
        params.external_session_id = Some(trimmed.to_owned());
    }
}

fn bind_webview_in_registry(
    reg: &mut SessionRegistry,
    session_id: &SessionId,
    webview_id: &str,
) -> PendingWebviewBindings {
    if let Some(previous) = reg
        .session_to_webview
        .insert(session_id.clone(), webview_id.to_owned())
        && previous != webview_id
    {
        cleanup_webview_mappings(reg, &previous);
    }
    reg.webview_to_session
        .insert(webview_id.to_owned(), session_id.clone());

    let native_id = reg
        .pending_native_ids
        .remove(webview_id)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    if let Some(ref nid) = native_id {
        record_native_id_in_registry(reg, session_id, nid);
    }

    let title = reg
        .pending_titles
        .remove(webview_id)
        .filter(|t| !t.is_empty());
    if let Some(ref t) = title
        && let Some(params) = reg.last_open_params.get_mut(session_id)
    {
        params.title = t.clone();
    }

    let html_url = reg.pending_html_urls.remove(webview_id);
    let inbound_messages = reg
        .pending_inbound_messages
        .remove(webview_id)
        .unwrap_or_default();
    let has_pending_outbound = reg
        .pending_outbound_messages
        .get(session_id)
        .is_some_and(|q| !q.is_empty());

    PendingWebviewBindings {
        native_id,
        title,
        html_url,
        inbound_messages,
        has_pending_outbound,
    }
}

fn spawn_outbound_message_pump(
    rt: &tokio::runtime::Handle,
    weak_inner: Weak<ControllerInner>,
    mut rx: mpsc::UnboundedReceiver<OutboundWebviewMsg>,
) {
    rt.spawn(async move {
        while let Some(cmd) = rx.recv().await {
            let Some(inner) = weak_inner.upgrade() else {
                break;
            };
            let to_send: Option<(String, Vec<Value>)> = match cmd {
                OutboundWebviewMsg::Deliver {
                    session_id,
                    payload,
                } => {
                    if let Ok(mut reg) = inner.registry.write() {
                        if let Some(wv_id) = reg.session_to_webview.get(&session_id).cloned() {
                            let mut batch = reg
                                .pending_outbound_messages
                                .remove(&session_id)
                                .unwrap_or_default();
                            batch.push(payload);
                            Some((wv_id, batch))
                        } else if matches!(
                            reg.statuses.get(&session_id),
                            Some(WebviewSessionStatus::Loading)
                        ) {
                            let queue = reg
                                .pending_outbound_messages
                                .entry(session_id)
                                .or_default();
                            if queue.len() < MAX_PENDING_OUTBOUND_MESSAGES {
                                queue.push(payload);
                            }
                            None
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                }
                OutboundWebviewMsg::FlushSession { session_id } => {
                    if let Ok(mut reg) = inner.registry.write() {
                        if let Some(wv_id) = reg.session_to_webview.get(&session_id).cloned() {
                            let batch = reg
                                .pending_outbound_messages
                                .remove(&session_id)
                                .unwrap_or_default();
                            (!batch.is_empty()).then_some((wv_id, batch))
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                }
            };

            if let Some((webview_id, messages)) = to_send
                && let Some(client) = active_exthost_client(&inner).await
            {
                for msg in messages {
                    if client.did_receive_message(&webview_id, msg).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
}

async fn active_exthost_client(inner: &ControllerInner) -> Option<Arc<ExtHostClient>> {
    inner
        .exthost
        .lock()
        .await
        .as_ref()
        .and_then(|(_, client)| client.is_alive().then(|| Arc::clone(client)))
}

fn is_shutdown_requested(inner: &ControllerInner) -> bool {
    inner
        .shutdown_requested
        .lock()
        .map(|g| *g)
        .unwrap_or(false)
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
        return cached.clone();
    }
    let path = webview_state_file_path(&inner.storage_root, session_id);
    let text = tokio::fs::read_to_string(&path).await.ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() || serde_json::from_str::<Value>(trimmed).is_err() {
        return None;
    }
    let owned = trimmed.to_string();
    if let Ok(mut reg) = inner.registry.write() {
        if let Some(existing) = reg.webview_states.get(session_id) {
            return existing.clone();
        }
        reg.webview_states
            .insert(session_id.clone(), Some(owned.clone()));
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
        reg.pending_outbound_messages.remove(sid);
        reg.statuses.insert(sid.clone(), status.clone());
        let id = reg.session_to_webview.remove(sid);
        if let Some(ref id) = id {
            cleanup_webview_mappings(&mut reg, id);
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
            if let Some(client) = active_exthost_client(&inner).await {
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
        let Some(client) = active_exthost_client(&inner).await else { return };
        let (changes, visible_native_bindings) = inner
            .registry
            .read()
            .map(|reg| {
                let occluded = reg.occluded;
                let mut vis_changes = Vec::new();
                let mut bindings = Vec::new();
                for (sid, id) in &reg.session_to_webview {
                    let visible = !occluded
                        && reg
                            .last_viewport
                            .as_ref()
                            .is_some_and(|vp| vp.visible && &vp.session_id == sid);
                    if reg.delivered_visibility.get(id) != Some(&visible) {
                        vis_changes.push((id.clone(), visible));
                        if visible
                            && let Some(nid) = reg.session_native_ids.get(sid)
                        {
                            bindings.push((sid.clone(), nid.clone()));
                        }
                    }
                }
                (vis_changes, bindings)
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
        for (session_id, native_id) in visible_native_bindings {
            let _ = inner
                .events_tx
                .send(WebviewHostEvent::NativeSession { session_id, native_id });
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

async fn ensure_exthost_ready(inner: &Arc<ControllerInner>) -> anyhow::Result<Arc<ExtHostClient>> {
    if is_shutdown_requested(inner) {
        anyhow::bail!("webview controller is shutting down");
    }
    let mut guard = inner.exthost.lock().await;
    if is_shutdown_requested(inner) {
        anyhow::bail!("webview controller is shutting down");
    }
    if let Some((_, existing)) = guard.as_ref()
        && existing.is_alive()
    {
        return Ok(Arc::clone(existing));
    }
    *guard = None;

    let epoch = inner.next_exthost_epoch.fetch_add(1, Ordering::AcqRel);
    let (workspaces, theme_kind) = if let Ok(mut reg) = inner.registry.write() {
        reg.active_exthost_epoch = epoch;
        (
            reg.last_workspaces.clone(),
            reg.last_theme_kind.unwrap_or(ThemeKind::Dark),
        )
    } else {
        (Vec::new(), ThemeKind::Dark)
    };

    let (tx, rx) = mpsc::unbounded_channel();
    let client = Arc::new(ExtHostClient::spawn(&inner.tokio_rt, tx)?);
    spawn_inbound_event_pump(&inner.tokio_rt, Arc::downgrade(inner), epoch, rx);

    if let Err(err) = client
        .init(&workspaces, &inner.storage_root, theme_kind)
        .await
    {
        client.shutdown().await;
        return Err(err);
    }

    if is_shutdown_requested(inner) {
        client.shutdown().await;
        anyhow::bail!("webview controller is shutting down");
    }

    // Reconcile any workspace or theme updates that arrived while `init` was awaiting.
    let post_init_state = inner.registry.read().ok().map(|r| {
        (
            r.last_workspaces.clone(),
            r.last_theme_kind.unwrap_or(ThemeKind::Dark),
        )
    });
    if let Some((latest_workspaces, latest_theme)) = post_init_state {
        if latest_workspaces != workspaces {
            let _ = client.set_workspace_folders(&latest_workspaces).await;
        }
        if latest_theme != theme_kind {
            let _ = client.set_theme(latest_theme).await;
        }
    }

    *guard = Some((epoch, Arc::clone(&client)));
    Ok(client)
}

fn spawn_inbound_event_pump(
    rt: &tokio::runtime::Handle,
    weak_inner: Weak<ControllerInner>,
    epoch: u64,
    mut rx: mpsc::UnboundedReceiver<ExtHostInboundEvent>,
) {
    rt.spawn(async move {
        while let Some(ev) = rx.recv().await {
            let Some(inner) = weak_inner.upgrade() else {
                break;
            };
            handle_inbound_event(&inner, epoch, ev);
        }
    });
}

fn handle_inbound_event(inner: &Arc<ControllerInner>, epoch: u64, event: ExtHostInboundEvent) {
    let current_epoch = inner
        .registry
        .read()
        .map(|r| r.active_exthost_epoch)
        .unwrap_or(epoch);
    if current_epoch != epoch {
        return;
    }

    match event {
        ExtHostInboundEvent::WebviewCreate {
            webview_id,
            extension_id,
            title,
            tab_id,
        } => {
            if let Some(tab_id) = tab_id {
                let bound = inner.registry.write().ok().and_then(|mut reg| {
                    if reg.active_exthost_epoch != epoch {
                        return None;
                    }
                    let sid = reg
                        .open_tokens
                        .iter()
                        .find_map(|(sid, token)| (token == &tab_id).then(|| sid.clone()))?;
                    let bindings = bind_webview_in_registry(&mut reg, &sid, &webview_id);
                    if !title.is_empty()
                        && let Some(params) = reg.last_open_params.get_mut(&sid)
                    {
                        params.title = title.clone();
                    }
                    Some((sid, bindings))
                });
                // Creation alone is not readiness: HTML and the open result may arrive later.
                let _ = extension_id;
                if let Some((sid, bindings)) = bound {
                    if let Some(html_url) = bindings.html_url {
                        inner.platform.ensure_and_load(&sid, &html_url);
                    }
                    for msg_json in bindings.inbound_messages {
                        inner.platform.post_message_to_webview(&sid, &msg_json);
                    }
                    let effective_title = bindings.title.unwrap_or(title);
                    if !effective_title.is_empty() {
                        let _ = inner.events_tx.send(WebviewHostEvent::TitleChanged {
                            session_id: sid.clone(),
                            title: effective_title,
                        });
                    }
                    if let Some(native_id) = bindings.native_id {
                        let _ = inner.events_tx.send(WebviewHostEvent::NativeSession {
                            session_id: sid.clone(),
                            native_id,
                        });
                    }
                    if bindings.has_pending_outbound {
                        let _ = inner.outbound_tx.send(OutboundWebviewMsg::FlushSession {
                            session_id: sid,
                        });
                    }
                }
            }
        }
        ExtHostInboundEvent::WebviewSetHtml {
            webview_id,
            html_url,
        } => {
            let sid = if let Ok(mut reg) = inner.registry.write() {
                if reg.active_exthost_epoch != epoch {
                    return;
                }
                if let Some(sid) = reg.webview_to_session.get(&webview_id).cloned() {
                    Some(sid)
                } else {
                    if reg.pending_html_urls.contains_key(&webview_id)
                        || reg.pending_html_urls.len() < MAX_UNMAPPED_WEBVIEW_KEYS
                    {
                        reg.pending_html_urls.insert(webview_id, html_url.clone());
                    }
                    None
                }
            } else {
                None
            };
            if let Some(sid) = sid {
                inner.platform.ensure_and_load(&sid, &html_url);
            }
        }
        ExtHostInboundEvent::WebviewSetTitle { webview_id, title } => {
            let sid = if let Ok(mut reg) = inner.registry.write() {
                if reg.active_exthost_epoch != epoch {
                    return;
                }
                if let Some(sid) = reg.webview_to_session.get(&webview_id).cloned() {
                    if !title.is_empty()
                        && let Some(params) = reg.last_open_params.get_mut(&sid)
                    {
                        params.title = title.clone();
                    }
                    Some(sid)
                } else {
                    if !title.is_empty()
                        && (reg.pending_titles.contains_key(&webview_id)
                            || reg.pending_titles.len() < MAX_UNMAPPED_WEBVIEW_KEYS)
                    {
                        reg.pending_titles.insert(webview_id, title.clone());
                    }
                    None
                }
            } else {
                None
            };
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
            let Ok(payload_json) = serde_json::to_string(&message) else {
                return;
            };
            let sid = if let Ok(mut reg) = inner.registry.write() {
                if reg.active_exthost_epoch != epoch {
                    return;
                }
                if let Some(sid) = reg.webview_to_session.get(&webview_id).cloned() {
                    Some(sid)
                } else {
                    if reg.pending_inbound_messages.contains_key(&webview_id)
                        || reg.pending_inbound_messages.len() < MAX_UNMAPPED_WEBVIEW_KEYS
                    {
                        let queue = reg
                            .pending_inbound_messages
                            .entry(webview_id)
                            .or_default();
                        if queue.len() < MAX_PENDING_UNMAPPED_MESSAGES {
                            queue.push(payload_json.clone());
                        }
                    }
                    None
                }
            } else {
                None
            };
            if let Some(sid) = sid {
                inner.platform.post_message_to_webview(&sid, &payload_json);
            }
        }
        ExtHostInboundEvent::WebviewNativeSession {
            webview_id,
            native_id,
        } => {
            let trimmed = native_id.trim();
            if trimmed.is_empty() {
                return;
            };
            let normalized_id = trimmed.to_owned();
            let session_id = if let Ok(mut reg) = inner.registry.write() {
                if reg.active_exthost_epoch != epoch {
                    return;
                }
                if let Some(sid) = reg.webview_to_session.get(&webview_id).cloned() {
                    record_native_id_in_registry(&mut reg, &sid, &normalized_id);
                    Some(sid)
                } else {
                    if reg.pending_native_ids.contains_key(&webview_id)
                        || reg.pending_native_ids.len() < MAX_UNMAPPED_WEBVIEW_KEYS
                    {
                        reg.pending_native_ids
                            .insert(webview_id, normalized_id.clone());
                    }
                    None
                }
            } else {
                None
            };
            if let Some(session_id) = session_id {
                let _ = inner.events_tx.send(WebviewHostEvent::NativeSession {
                    session_id,
                    native_id: normalized_id,
                });
            }
        }
        ExtHostInboundEvent::WebviewDispose { webview_id } => {
            let sid = inner
                .registry
                .write()
                .ok()
                .and_then(|mut r| {
                    if r.active_exthost_epoch != epoch {
                        return None;
                    }
                    let sid = r.webview_to_session.remove(&webview_id);
                    cleanup_webview_mappings(&mut r, &webview_id);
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
                        r.pending_outbound_messages.remove(s);
                        if r.last_viewport
                            .as_ref()
                            .is_some_and(|vp| &vp.session_id == s)
                        {
                            r.last_viewport = None;
                        }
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
            let is_important =
                level.eq_ignore_ascii_case("error") || level.eq_ignore_ascii_case("warn");
            if !is_important && inner.events_tx.len() >= LOG_BACKPRESSURE_WATERMARK {
                debug!(
                    target: "aexus_exthost",
                    channel = %channel,
                    level = %level,
                    "{text}"
                );
                return;
            }
            let _ = inner.events_tx.send(WebviewHostEvent::LogOutput {
                channel,
                level,
                text,
            });
        }
        ExtHostInboundEvent::Exited { reason } => {
            if is_shutdown_requested(inner) {
                return;
            }
            let err_status = WebviewSessionStatus::Error(reason.clone());
            let affected: Vec<SessionId> = if let Ok(mut reg) = inner.registry.write() {
                if reg.active_exthost_epoch != epoch {
                    return;
                }
                reg.open_tokens.clear();
                reg.session_to_webview.clear();
                reg.webview_to_session.clear();
                reg.delivered_visibility.clear();
                reg.pending_native_ids.clear();
                reg.pending_titles.clear();
                reg.pending_html_urls.clear();
                reg.pending_inbound_messages.clear();
                reg.pending_outbound_messages.clear();
                let ids: Vec<SessionId> = reg
                    .statuses
                    .iter()
                    .filter(|(_, st)| {
                        matches!(
                            st,
                            WebviewSessionStatus::Loading | WebviewSessionStatus::Ready { .. }
                        )
                    })
                    .map(|(sid, _)| sid.clone())
                    .collect();
                for sid in &ids {
                    reg.statuses.insert(sid.clone(), err_status.clone());
                }
                ids
            } else {
                Vec::new()
            };

            let inner_clear = Arc::clone(inner);
            inner.tokio_rt.clone().spawn(async move {
                let mut guard = inner_clear.exthost.lock().await;
                if guard.as_ref().is_some_and(|(ep, _)| *ep == epoch) {
                    *guard = None;
                }
            });

            for sid in affected {
                inner.platform.close_session(&sid);
                let _ = inner.events_tx.send(WebviewHostEvent::StatusChanged {
                    session_id: sid,
                    status: err_status.clone(),
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn fifo_envelope_unwraps_payload_cleanly() {
        let wrapped = json!({
            "__aexusFifoSeq": 3,
            "__aexusPayload": { "type": "ready", "route": "/chat" }
        });
        assert_eq!(
            unwrap_webview_fifo_envelope(wrapped),
            json!({ "type": "ready", "route": "/chat" })
        );

        let plain = json!({ "type": "ready" });
        assert_eq!(
            unwrap_webview_fifo_envelope(plain.clone()),
            plain
        );
    }

    #[test]
    fn early_native_session_flushes_on_webview_bind_and_survives_exthost_crash() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let ctrl = WebviewController::new(
            rt.handle().clone(),
            std::env::temp_dir().join("aexus-webview-ctrl-test"),
            true,
        );
        let mut events_rx = ctrl.subscribe_events();
        let sid = SessionId::from("sess-local-1");

        {
            let mut reg = ctrl.inner.registry.write().unwrap();
            reg.active_exthost_epoch = 1;
            reg.open_tokens
                .insert(sid.clone(), "aexus-open-1".to_string());
            reg.statuses
                .insert(sid.clone(), WebviewSessionStatus::Loading);
            reg.last_open_params.insert(
                sid.clone(),
                OpenSessionParams {
                    engine: EngineKind::Codex,
                    cwd: "/tmp".to_string(),
                    external_session_id: None,
                    title: "New Chat".to_string(),
                    read_only: false,
                },
            );
        }

        // NativeSession arrives BEFORE WebviewCreate binds `wv-1` -> `sid`
        handle_inbound_event(
            &ctrl.inner,
            1,
            ExtHostInboundEvent::WebviewNativeSession {
                webview_id: "wv-1".to_string(),
                native_id: "thread_abc123".to_string(),
            },
        );
        assert!(events_rx.try_recv().is_err());

        // WebviewCreate binds `wv-1` -> `sid` and flushes buffered NativeSession + TitleChanged
        handle_inbound_event(
            &ctrl.inner,
            1,
            ExtHostInboundEvent::WebviewCreate {
                webview_id: "wv-1".to_string(),
                extension_id: "openai.chatgpt".to_string(),
                title: "Active Codex Turn".to_string(),
                tab_id: Some("aexus-open-1".to_string()),
            },
        );

        assert_eq!(
            events_rx.try_recv().unwrap(),
            WebviewHostEvent::TitleChanged {
                session_id: sid.clone(),
                title: "Active Codex Turn".to_string(),
            }
        );
        assert_eq!(
            events_rx.try_recv().unwrap(),
            WebviewHostEvent::NativeSession {
                session_id: sid.clone(),
                native_id: "thread_abc123".to_string(),
            }
        );
        assert_eq!(
            ctrl.session_native_id(&sid).as_deref(),
            Some("thread_abc123")
        );

        // Stale epoch Exited must be ignored
        {
            let mut reg = ctrl.inner.registry.write().unwrap();
            reg.active_exthost_epoch = 2;
            reg.statuses.insert(
                sid.clone(),
                WebviewSessionStatus::Ready {
                    webview_id: "wv-1".to_string(),
                    extension_id: "openai.chatgpt".to_string(),
                },
            );
        }
        handle_inbound_event(
            &ctrl.inner,
            1,
            ExtHostInboundEvent::Exited {
                reason: "stale epoch".to_string(),
            },
        );
        assert!(ctrl.session_status(&sid).is_ready());

        // Current epoch Exited transitions Ready -> Error while preserving bound external_session_id for reload
        handle_inbound_event(
            &ctrl.inner,
            2,
            ExtHostInboundEvent::Exited {
                reason: "crash".to_string(),
            },
        );
        assert_eq!(
            ctrl.session_status(&sid),
            WebviewSessionStatus::Error("crash".to_string())
        );
        let saved_ext_id = ctrl
            .inner
            .registry
            .read()
            .unwrap()
            .last_open_params
            .get(&sid)
            .and_then(|p| p.external_session_id.clone());
        assert_eq!(saved_ext_id.as_deref(), Some("thread_abc123"));

        // Explicit close_session still preserves confirmed native_id for subsequent re-open recovery
        ctrl.close_session(&sid);
        assert_eq!(ctrl.session_status(&sid), WebviewSessionStatus::Idle);
        assert_eq!(
            ctrl.session_native_id(&sid).as_deref(),
            Some("thread_abc123")
        );
    }
}
