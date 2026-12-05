//! Bridges `aexus_webview::WebviewController` to `aexus_ui::state::WebviewHostBridge`,
//! forwards `WebviewHostEvent` notifications into `WorkbenchContext`, and attaches GPUI's
//! macOS `NSView*` cleanly outside any GPUI `update_window` borrow (`C-6`).

use std::ffi::c_void;
use std::path::Path;

use aexus_contract::{EngineKind, SessionId, ThemeKind};
use aexus_design::ThemeTokens;
use aexus_ui::components::platform_open;
use aexus_ui::state::{
    RemoteWebviewHost, WebviewHostBridge, WebviewTabStatus, WebviewViewportPayload,
};
use aexus_ui::{UiRefreshEvent, WorkbenchContext};
use aexus_webview::{
    RemoteHostTransport, WebviewController, WebviewHostEvent, WebviewSessionStatus,
    WebviewViewportRect, WebviewViewportSync,
};
use gpui::{AnyWindowHandle, App, AppContext, Window};
use tokio::sync::broadcast;

/// Concrete `WebviewHostBridge` implementation backed by [`WebviewController`].
#[derive(Clone)]
pub struct AppWebviewBridge {
    controller: WebviewController,
}

impl AppWebviewBridge {
    pub fn new(controller: WebviewController) -> Self {
        Self { controller }
    }
}

fn map_status(status: WebviewSessionStatus) -> WebviewTabStatus {
    match status {
        WebviewSessionStatus::Idle => WebviewTabStatus::Idle,
        WebviewSessionStatus::Loading => WebviewTabStatus::Loading,
        WebviewSessionStatus::Ready {
            webview_id,
            extension_id,
        } => WebviewTabStatus::Ready {
            webview_id,
            extension_id,
        },
        WebviewSessionStatus::Error(err) => WebviewTabStatus::Error(err),
    }
}

impl WebviewHostBridge for AppWebviewBridge {
    fn open_session(
        &self,
        session_id: SessionId,
        engine: EngineKind,
        cwd: String,
        external_session_id: Option<String>,
        title: String,
        read_only: bool,
        remote_host: Option<RemoteWebviewHost>,
    ) {
        let transport = remote_host.map(|h| RemoteHostTransport {
            host_id: h.host_id,
            alias: h.alias,
            hostname: h.hostname,
            user: h.user,
            port: h.port,
            identity_file: h.identity_file,
            proxy_jump: h.proxy_jump,
            os: h.os,
            source_path: h.source_path,
        });
        self.controller.open_session(
            session_id,
            engine,
            cwd,
            external_session_id,
            title,
            read_only,
            transport,
        );
    }

    fn sync_viewport(&self, payload: WebviewViewportPayload) {
        self.controller.sync_viewport(WebviewViewportSync {
            session_id: payload.session_id,
            rect: WebviewViewportRect::new(payload.x, payload.y, payload.width, payload.height),
            zoom: payload.zoom,
            visible: payload.visible,
        });
    }

    fn set_occluded(&self, occluded: bool) {
        self.controller.set_occluded(occluded);
    }

    fn set_theme(&self, tokens: ThemeTokens, kind: ThemeKind) {
        self.controller.set_theme(tokens, kind);
    }

    fn set_workspace_folders(&self, folders: Vec<(String, String)>) {
        self.controller.set_workspace_folders(folders);
    }

    fn reload_session(&self, session_id: &SessionId) {
        self.controller.reload_session(session_id);
    }

    fn close_session(&self, session_id: &SessionId) {
        self.controller.close_session(session_id);
    }

    fn session_status(&self, session_id: &SessionId) -> WebviewTabStatus {
        map_status(self.controller.session_status(session_id))
    }

    fn active_webview_session_ids(&self) -> Vec<SessionId> {
        self.controller.active_webview_session_ids()
    }

    /// True means insertion was queued to the validated visible composer, not
    /// that the asynchronous DOM operation completed. Callers retain context.
    fn insert_composer_text(&self, session_id: &SessionId, text: &str) -> bool {
        self.controller.insert_composer_text(session_id, text)
    }
}

/// Spawns a lightweight background task forwarding [`WebviewHostEvent`]s from `controller`
/// into `ctx` without blocking the GPUI UI thread.
pub fn spawn_webview_event_bridge(
    controller: WebviewController,
    ctx: WorkbenchContext,
    tokio_handle: &tokio::runtime::Handle,
    visual_harness: bool,
) {
    let mut rx = controller.subscribe_events();
    tokio_handle.spawn(async move {
        loop {
            match rx.recv().await {
                Ok(event) => handle_webview_event(&ctx, event, visual_harness).await,
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    tracing::debug!(
                        target: "aexus_app::webview_adapter",
                        skipped,
                        "webview event receiver lagged; forcing layout refresh"
                    );
                    ctx.refresh_cached_sessions_async().await;
                    ctx.notify_ui(UiRefreshEvent::SessionChanged);
                    ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
                    ctx.notify_ui(UiRefreshEvent::LayoutChanged);
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

async fn handle_webview_event(ctx: &WorkbenchContext, event: WebviewHostEvent, visual_harness: bool) {
    match event {
        WebviewHostEvent::NativeSession { session_id, native_id } => {
            let trimmed = native_id.trim().to_owned();
            let previous = ctx.session_manager.get(&session_id).await;
            if !trimmed.is_empty()
                && previous
                    .is_some_and(|s| s.external_session_id.as_deref() != Some(trimmed.as_str()))
            {
                match ctx.session_manager.bind_external_id(&session_id, trimmed).await {
                    Ok(identified) => {
                        if let Err(err) = ctx.store.upsert_session_async(&identified) {
                            tracing::warn!(target: "aexus_app::webview_adapter",
                                session_id = %session_id.as_str(),
                                "failed to persist native session binding: {err}");
                            ctx.set_status_notice("Unable to save the native session identifier; resume may be unavailable.", true);
                        }
                        ctx.refresh_cached_sessions_async().await;
                        ctx.notify_ui(UiRefreshEvent::SessionChanged);
                        ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
                        ctx.notify_ui(UiRefreshEvent::AgentPtyChanged(session_id));
                    }
                    Err(err) => {
                        tracing::warn!(target: "aexus_app::webview_adapter",
                            session_id = %session_id.as_str(),
                            "failed to bind native session identifier: {err}");
                    }
                }
            }
        }
        WebviewHostEvent::StatusChanged { session_id, status } => {
            tracing::debug!(
                target: "aexus_app::webview_adapter",
                session_id = %session_id.as_str(),
                ?status,
                "webview session status changed"
            );
            ctx.notify_ui(UiRefreshEvent::AgentPtyChanged(session_id));
            ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
            ctx.notify_ui(UiRefreshEvent::LayoutChanged);
        }
        WebviewHostEvent::TitleChanged { session_id, title } => {
            // Resolve custom-title precedence under the SessionManager lock,
            // not against a potentially stale UI catalog. Reported titles are
            // automatic metadata and must never become a user rename override.
            match ctx.session_manager.update_reported_title(&session_id, title).await {
                Ok(Some(summary)) => {
                    if let Err(err) = ctx.store.upsert_session_async(&summary) {
                        tracing::warn!(
                            target: "aexus_app::webview_adapter",
                            session_id = %session_id.as_str(),
                            "failed to persist extension session title: {err}"
                        );
                        ctx.set_status_notice("Unable to save the extension session title.", true);
                    }
                    ctx.refresh_cached_sessions_async().await;
                    ctx.notify_ui(UiRefreshEvent::SessionChanged);
                    ctx.notify_ui(UiRefreshEvent::AgentPtyChanged(session_id));
                    ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
                }
                Ok(None) => {}
                Err(err) => {
                    tracing::warn!(
                        target: "aexus_app::webview_adapter",
                        session_id = %session_id.as_str(),
                        "failed to update extension session title: {err}"
                    );
                }
            }
        }
        WebviewHostEvent::OpenFile { path, line, column } => {
            if path.trim().is_empty() {
                ctx.set_status_notice("Extension requested an empty file path.", true);
                return;
            }
            let line = line.filter(|&l| l > 0).map(|l| l as usize);
            let column = column.filter(|&c| c > 0).map(|c| c as usize);
            // A column is only meaningful together with a line. Replace stale
            // pending navigation state instead of leaking it into the next file.
            let line = line.or_else(|| column.map(|_| 1));
            if let Ok(mut ui) = ctx.ui_state.write() {
                ui.cursor_status.pending_jump_col = column;
                ui.cursor_status.pending_select_len = None;
            }
            if let Err(err) = ctx.open_file_at_line(Path::new(&path), line) {
                if let Ok(mut ui) = ctx.ui_state.write()
                    && ui.cursor_status.pending_jump_col == column
                {
                    ui.cursor_status.pending_jump_col = None;
                }
                ctx.set_status_notice(format!("Unable to open extension file: {err}"), true);
                tracing::warn!(
                    target: "aexus_app::webview_adapter",
                    path = %path,
                    "failed to open file requested by extension webview: {err}"
                );
            }
        }
        WebviewHostEvent::OpenDiff {
            left_path,
            right_path,
            title,
        } => {
            // The extension host materializes virtual documents into local
            // preview files. The dedicated comparison tab owns reading both
            // operands and reporting IO errors; do not modify Git review state.
            if left_path.trim().is_empty() || right_path.trim().is_empty() {
                ctx.set_status_notice("Extension requested a comparison without both file paths.", true);
                return;
            }
            tracing::debug!(
                target: "aexus_app::webview_adapter",
                left_path = %left_path,
                right_path = %right_path,
                title = ?title,
                "extension webview requested file comparison"
            );
            ctx.request_file_comparison(left_path, right_path, title);
        }
        WebviewHostEvent::OpenExternal { uri } => {
            if visual_harness {
                tracing::debug!(
                    target: "aexus_app::webview_adapter",
                    uri = %uri,
                    "suppressed external URL open in --visual-harness mode"
                );
            } else if !platform_open::open_url(&uri) {
                tracing::warn!(
                    target: "aexus_app::webview_adapter",
                    uri = %uri,
                    "rejected unsafe external URL from extension webview"
                );
            }
        }
        WebviewHostEvent::LogOutput {
            channel,
            level,
            text,
        } => {
            if level.eq_ignore_ascii_case("error") || level.eq_ignore_ascii_case("warn") {
                tracing::warn!(
                    target: "aexus_exthost",
                    channel = %channel,
                    level = %level,
                    "{text}"
                );
            } else {
                tracing::debug!(
                    target: "aexus_exthost",
                    channel = %channel,
                    level = %level,
                    "{text}"
                );
            }
        }
        WebviewHostEvent::ShortcutForward {
            key,
            cmd,
            shift,
            alt,
            ctrl,
        } => {
            // `AexusWKWebView::performKeyEquivalent` already forwards reserved shortcuts up the
            // AppKit responder chain to `GPUIView`; log only so we never double-fire commands.
            tracing::debug!(
                target: "aexus_app::webview_adapter",
                key = %key,
                cmd,
                shift,
                alt,
                ctrl,
                "observed forwarded workbench shortcut from webview"
            );
        }
    }
}

/// Extracts GPUI's underlying macOS `NSView*` raw pointer from a live [`Window`].
pub fn extract_ns_view_ptr(window: &Window) -> Option<*mut c_void> {
    #[cfg(target_os = "macos")]
    {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        match HasWindowHandle::window_handle(window).ok()?.as_raw() {
            RawWindowHandle::AppKit(handle) => Some(handle.ns_view.as_ptr()),
            _ => None,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        None
    }
}

/// Extracts the parent `NSView*` inside `update_window` and attaches it to `controller`
/// strictly AFTER `update_window` returns, upholding the `C-6` GPUI re-entrancy invariant.
pub fn attach_window_webview(
    cx: &mut App,
    window_handle: AnyWindowHandle,
    controller: &WebviewController,
) {
    let ns_view = cx
        .update_window(window_handle, |_, window, _| extract_ns_view_ptr(window))
        .ok()
        .flatten();
    if let Some(ptr) = ns_view {
        controller.attach_parent_ns_view(ptr);
    }
}
