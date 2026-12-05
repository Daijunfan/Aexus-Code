//! Pure-Rust [`WebviewHostBridge`] trait decoupling `aexus-ui` from macOS WebKit (`aexus-webview`).
//!
//! Implemented by `aexus-app` over `aexus_webview::WebviewController` and attached to
//! [`super::WorkbenchContext`] via `set_webview_bridge(...)`.

use aexus_contract::{EngineKind, SessionId, ThemeKind};
use aexus_design::ThemeTokens;

/// Live lifecycle status of an embedded official VS Code extension Webview tab.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebviewTabStatus {
    Idle,
    Loading,
    Ready {
        webview_id: String,
        extension_id: String,
    },
    Error(String),
}

/// Logical-pixel viewport rectangle & visibility payload synced from GPUI layout to the native host.
#[derive(Debug, Clone, PartialEq)]
pub struct WebviewViewportPayload {
    pub session_id: SessionId,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub zoom: f32,
    pub visible: bool,
}

/// Remote SSH transport details passed to the WebView host when opening a cloud session GUI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteWebviewHost {
    pub host_id: String,
    pub alias: String,
    pub hostname: String,
    pub user: Option<String>,
    pub port: u16,
    pub identity_file: Option<String>,
    pub proxy_jump: Option<String>,
    pub os: String,
    pub source_path: Option<String>,
}

/// Platform-agnostic bridge driving native `WKWebView` extension tabs from `aexus-ui`.
pub trait WebviewHostBridge: Send + Sync {
    fn open_session(
        &self,
        session_id: SessionId,
        engine: EngineKind,
        cwd: String,
        external_session_id: Option<String>,
        title: String,
        read_only: bool,
        remote_host: Option<RemoteWebviewHost>,
    );
    fn sync_viewport(&self, payload: WebviewViewportPayload);
    fn set_occluded(&self, occluded: bool);
    fn set_theme(&self, tokens: ThemeTokens, kind: ThemeKind);
    fn set_workspace_folders(&self, folders: Vec<(String, String)>);
    fn reload_session(&self, session_id: &SessionId);
    fn close_session(&self, session_id: &SessionId);
    fn session_status(&self, session_id: &SessionId) -> WebviewTabStatus;
    fn active_webview_session_ids(&self) -> Vec<SessionId>;
    /// Request non-submitting composer insertion. Hosts without this capability
    /// return false; callers must preserve the original context on failure.
    fn insert_composer_text(&self, _session_id: &SessionId, _text: &str) -> bool {
        false
    }
}
