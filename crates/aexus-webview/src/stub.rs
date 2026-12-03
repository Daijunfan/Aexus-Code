//! Non-macOS stub platform backend for `aexus-webview`.
//!
//! Keeps `aexus-webview` compiling and testable on Linux/Windows without linking WebKit.

#![cfg_attr(target_os = "macos", allow(dead_code))]

use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::sync::{Arc, Mutex};

use aexus_contract::{SessionId, ThemeKind};
use aexus_design::ThemeTokens;

use crate::types::{CapturedWebviewFrame, WebviewViewportSync};

/// Callbacks from the platform WebView layer back into `WebviewController`.
pub trait PlatformWebviewCallbacks: Send + Sync {
    fn on_webview_message(&self, session_id: SessionId, payload_json: String);
    fn on_webview_state(&self, session_id: SessionId, state_json: String);
    fn on_open_external(&self, uri: String);
    fn on_shortcut_forward(&self, key: String, cmd: bool, shift: bool, alt: bool, ctrl: bool);
    fn on_navigation_failed(&self, session_id: SessionId, error: String) {
        let _ = (session_id, error);
    }
}

/// No-op platform WebView manager for non-macOS targets.
pub struct StubWebviewManager {
    sessions: Mutex<HashSet<SessionId>>,
    persisted_states: Mutex<HashMap<SessionId, String>>,
    _callbacks: Arc<dyn PlatformWebviewCallbacks>,
}

impl StubWebviewManager {
    pub fn new(
        _isolated_data_store: bool,
        callbacks: Arc<dyn PlatformWebviewCallbacks>,
    ) -> Self {
        Self {
            sessions: Mutex::new(HashSet::new()),
            persisted_states: Mutex::new(HashMap::new()),
            _callbacks: callbacks,
        }
    }

    pub fn attach_parent_ns_view(&self, _ns_view: *mut c_void) {}

    pub fn set_persisted_state(&self, session_id: &SessionId, state_json: Option<String>) {
        if let Ok(mut guard) = self.persisted_states.lock() {
            match state_json {
                Some(s) => {
                    guard.insert(session_id.clone(), s);
                }
                None => {
                    guard.remove(session_id);
                }
            }
        }
    }

    pub fn ensure_and_load(&self, session_id: &SessionId, _html_url: &str) {
        if let Ok(mut guard) = self.sessions.lock() {
            guard.insert(session_id.clone());
        }
    }

    pub fn post_message_to_webview(&self, _session_id: &SessionId, _payload_json: &str) {}

    pub fn insert_composer_text(&self, _session_id: &SessionId, _text: &str) -> bool {
        false
    }

    pub fn sync_viewport(&self, _sync: &WebviewViewportSync) {}

    pub fn set_occluded(&self, _occluded: bool) {}

    pub fn apply_theme(&self, _tokens: ThemeTokens, _kind: ThemeKind) {}

    pub fn reload_session(&self, _session_id: &SessionId) {}

    pub fn close_session(&self, session_id: &SessionId) {
        if let Ok(mut guard) = self.sessions.lock() {
            guard.remove(session_id);
        }
    }

    pub fn has_webview(&self, session_id: &SessionId) -> bool {
        self.sessions
            .lock()
            .map(|g| g.contains(session_id))
            .unwrap_or(false)
    }

    pub fn capture_visible_webview_rgba(&self, _timeout_ms: u64) -> Option<CapturedWebviewFrame> {
        None
    }

    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.sessions.lock() {
            guard.clear();
        }
        if let Ok(mut states) = self.persisted_states.lock() {
            states.clear();
        }
    }
}
