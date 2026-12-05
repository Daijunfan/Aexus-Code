//! Native macOS `WKWebView` host + `aexus-exthost` NDJSON JSON-RPC 2.0 client
//! for embedding official VS Code extension GUIs inside Aexus Code.
//!
//! Zero GPUI dependency — communicates with `aexus-ui` / `aexus-app` through clean
//! pure-Rust viewport, status, event, and offscreen RGBA8 snapshot types.

pub mod bootstrap_js;
pub mod controller;
pub mod exthost_client;
pub mod shortcuts;
pub mod stub;
pub mod types;

#[cfg(target_os = "macos")]
pub mod mac;

pub const CRATE_NAME: &str = "aexus-webview";

pub use bootstrap_js::{
    build_apply_theme_js, build_bootstrap_script, build_deliver_message_js,
    build_insert_composer_text_js, escape_js_string_literal, theme_class_and_kind, theme_css_vars,
};
pub use controller::WebviewController;
pub use exthost_client::{
    ExtHostClient, ExtHostInboundEvent, OpenEngineSessionResult, RpcFrame, build_augmented_path,
    decode_rpc_line, encode_rpc_notification, encode_rpc_request, encode_rpc_response,
    file_uri_to_path, path_to_file_uri, resolve_exthost_entry, resolve_node_binary,
};
pub use shortcuts::{KeyChord, is_reserved_workbench_shortcut};
pub use stub::PlatformWebviewCallbacks;
pub use types::{
    CapturedWebviewFrame, OverlayOcclusion, OverlaySlot, RemoteHostTransport, WebviewHostEvent,
    WebviewSessionStatus, WebviewViewportRect, WebviewViewportSync, gpui_rect_to_appkit_rect,
};
