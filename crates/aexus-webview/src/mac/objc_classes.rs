//! Custom Objective-C subclasses for `AexusWKWebView`, `AexusScriptMessageHandler`,
//! and `AexusNavigationDelegate` using locked `objc 0.2`.

use std::cell::Cell;
use std::ffi::{CStr, c_char, c_void};
use std::ptr;
use std::sync::{Arc, Once, Weak};

use aexus_contract::SessionId;
use objc::declare::ClassDecl;
use objc::runtime::{BOOL, Class, NO, Object, Protocol, Sel, YES};
use objc::{Encode, Encoding, class, msg_send, sel, sel_impl};
use serde_json::Value;

use crate::shortcuts::is_reserved_workbench_shortcut;
use crate::stub::PlatformWebviewCallbacks;

pub(crate) const NIL: *mut Object = ptr::null_mut();

#[repr(C)]
#[derive(Copy, Clone, Debug)]
pub(crate) struct ObjCPoint {
    pub(crate) x: f64,
    pub(crate) y: f64,
}

unsafe impl Encode for ObjCPoint {
    fn encode() -> Encoding {
        unsafe { Encoding::from_str("{CGPoint=dd}") }
    }
}

#[repr(C)]
#[derive(Copy, Clone, Debug)]
pub(crate) struct ObjCSize {
    pub(crate) width: f64,
    pub(crate) height: f64,
}

unsafe impl Encode for ObjCSize {
    fn encode() -> Encoding {
        unsafe { Encoding::from_str("{CGSize=dd}") }
    }
}

#[repr(C)]
#[derive(Copy, Clone, Debug)]
pub(crate) struct ObjCRect {
    pub(crate) origin: ObjCPoint,
    pub(crate) size: ObjCSize,
}

unsafe impl Encode for ObjCRect {
    fn encode() -> Encoding {
        unsafe { Encoding::from_str("{CGRect={CGPoint=dd}{CGSize=dd}}") }
    }
}

/// RAII wrapper releasing an owned Objective-C object on drop.
pub(crate) struct RetainedObjC(*mut Object);

unsafe impl Send for RetainedObjC {}

impl RetainedObjC {
    pub(crate) unsafe fn adopt(ptr: *mut Object) -> Option<Self> {
        (!ptr.is_null()).then_some(Self(ptr))
    }

    pub(crate) unsafe fn retain(ptr: *mut Object) -> Option<Self> {
        if ptr.is_null() {
            return None;
        }
        unsafe {
            let retained: *mut Object = msg_send![ptr, retain];
            Self::adopt(retained)
        }
    }

    pub(crate) fn as_ptr(&self) -> *mut Object {
        self.0
    }
}

impl Drop for RetainedObjC {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _: () = msg_send![self.0, release];
            }
        }
    }
}

/// RAII wrapper for `NSAutoreleasePool`.
pub(crate) struct AutoreleasePoolGuard(*mut Object);

impl AutoreleasePoolGuard {
    pub(crate) unsafe fn new() -> Self {
        unsafe {
            let alloc: *mut Object = msg_send![class!(NSAutoreleasePool), alloc];
            let pool: *mut Object = msg_send![alloc, init];
            Self(pool)
        }
    }
}

impl Drop for AutoreleasePoolGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _: () = msg_send![self.0, drain];
            }
        }
    }
}

const NS_UTF8_STRING_ENCODING: usize = 4;

/// Allocates an owned `NSString` from a UTF-8 Rust `&str` (preserving embedded NULs without extra heap copies).
pub(crate) unsafe fn ns_string(text: &str) -> RetainedObjC {
    unsafe {
        if text.is_empty() {
            let empty: *mut Object = msg_send![class!(NSString), new];
            return RetainedObjC::adopt(empty).expect("NSString new returned nil");
        }
        let alloc: *mut Object = msg_send![class!(NSString), alloc];
        let obj: *mut Object = msg_send![
            alloc,
            initWithBytes: text.as_ptr() as *const c_void
            length: text.len()
            encoding: NS_UTF8_STRING_ENCODING
        ];
        if let Some(retained) = RetainedObjC::adopt(obj) {
            retained
        } else {
            let fallback: *mut Object = msg_send![class!(NSString), new];
            RetainedObjC::adopt(fallback).expect("NSString new returned nil")
        }
    }
}

/// Copies an `NSString` into a Rust `String` (empty if nil or non-`NSString`).
pub(crate) unsafe fn ns_string_to_rust(ns_str: *mut Object) -> String {
    if ns_str.is_null() {
        return String::new();
    }
    unsafe {
        let is_str: BOOL = msg_send![ns_str, isKindOfClass: class!(NSString)];
        if is_str != YES {
            return String::new();
        }
        let utf8: *const c_char = msg_send![ns_str, UTF8String];
        if utf8.is_null() {
            return String::new();
        }
        CStr::from_ptr(utf8).to_string_lossy().into_owned()
    }
}

/// Weakly-referenced callback router shared by ObjC delegates to avoid retain cycles.
pub(crate) struct MacRouter {
    pub(crate) callbacks: Arc<dyn PlatformWebviewCallbacks>,
    pub(crate) on_did_finish: Arc<dyn Fn(SessionId, usize) + Send + Sync>,
    pub(crate) on_did_fail: Arc<dyn Fn(SessionId, usize, String) + Send + Sync>,
}

/// Minimal ObjC block header ABI to invoke Apple-provided completion/decision blocks.
#[repr(C)]
struct ObjCBlockLiteral {
    _isa: *const c_void,
    _flags: i32,
    _reserved: i32,
    invoke: extern "C" fn(*mut c_void, isize),
}

static REGISTER_ONCE: Once = Once::new();

/// Registers `AexusWKWebView`, `AexusScriptMessageHandler`, and `AexusNavigationDelegate`.
pub(crate) fn ensure_objc_classes_registered() {
    REGISTER_ONCE.call_once(|| unsafe {
        register_aexus_wkwebview();
        register_script_message_handler();
        register_navigation_delegate();
    });
}

unsafe fn register_aexus_wkwebview() {
    if Class::get("AexusWKWebView").is_some() {
        return;
    }
    let superclass = Class::get("WKWebView").expect("WKWebView class must be linked");
    let mut decl =
        ClassDecl::new("AexusWKWebView", superclass).expect("declare AexusWKWebView");
    decl.add_ivar::<*mut c_void>("_aexus_router");

    unsafe {
        decl.add_method(
            sel!(performKeyEquivalent:),
            webview_perform_key_equivalent as extern "C" fn(&Object, Sel, *mut Object) -> BOOL,
        );
        decl.add_method(
            sel!(scrollWheel:),
            webview_scroll_wheel as extern "C" fn(&Object, Sel, *mut Object),
        );
        decl.add_method(
            sel!(dealloc),
            webview_dealloc as extern "C" fn(&mut Object, Sel),
        );
    }
    decl.register();
}

unsafe fn register_script_message_handler() {
    if Class::get("AexusScriptMessageHandler").is_some() {
        return;
    }
    let superclass = Class::get("NSObject").expect("NSObject class");
    let mut decl = ClassDecl::new("AexusScriptMessageHandler", superclass)
        .expect("declare AexusScriptMessageHandler");
    if let Some(proto) = Protocol::get("WKScriptMessageHandler") {
        decl.add_protocol(proto);
    }
    decl.add_ivar::<*mut c_void>("_aexus_router");
    decl.add_ivar::<*mut c_void>("_aexus_session_id");

    unsafe {
        decl.add_method(
            sel!(userContentController:didReceiveScriptMessage:),
            script_handler_did_receive
                as extern "C" fn(&Object, Sel, *mut Object, *mut Object),
        );
        decl.add_method(
            sel!(dealloc),
            delegate_dealloc as extern "C" fn(&mut Object, Sel),
        );
    }
    decl.register();
}

unsafe fn register_navigation_delegate() {
    if Class::get("AexusNavigationDelegate").is_some() {
        return;
    }
    let superclass = Class::get("NSObject").expect("NSObject class");
    let mut decl = ClassDecl::new("AexusNavigationDelegate", superclass)
        .expect("declare AexusNavigationDelegate");
    if let Some(proto) = Protocol::get("WKNavigationDelegate") {
        decl.add_protocol(proto);
    }
    decl.add_ivar::<*mut c_void>("_aexus_router");
    decl.add_ivar::<*mut c_void>("_aexus_session_id");

    unsafe {
        decl.add_method(
            sel!(webView:decidePolicyForNavigationAction:decisionHandler:),
            nav_decide_policy
                as extern "C" fn(&Object, Sel, *mut Object, *mut Object, *mut c_void),
        );
        decl.add_method(
            sel!(webView:didFinishNavigation:),
            nav_did_finish as extern "C" fn(&Object, Sel, *mut Object, *mut Object),
        );
        decl.add_method(
            sel!(webView:didFailProvisionalNavigation:withError:),
            nav_did_fail as extern "C" fn(&Object, Sel, *mut Object, *mut Object, *mut Object),
        );
        decl.add_method(
            sel!(webView:didFailNavigation:withError:),
            nav_did_fail as extern "C" fn(&Object, Sel, *mut Object, *mut Object, *mut Object),
        );
        decl.add_method(
            sel!(webViewWebContentProcessDidTerminate:),
            nav_web_content_terminated as extern "C" fn(&Object, Sel, *mut Object),
        );
        decl.add_method(
            sel!(dealloc),
            delegate_dealloc as extern "C" fn(&mut Object, Sel),
        );
    }
    decl.register();
}

pub(crate) unsafe fn attach_router_ivar(obj: *mut Object, router: Weak<MacRouter>) {
    let boxed = Box::into_raw(Box::new(router)) as *mut c_void;
    unsafe {
        (*obj).set_ivar::<*mut c_void>("_aexus_router", boxed);
    }
}

pub(crate) unsafe fn attach_delegate_ivars(
    obj: *mut Object,
    router: Weak<MacRouter>,
    session_id: SessionId,
) {
    let router_ptr = Box::into_raw(Box::new(router)) as *mut c_void;
    let sid_ptr = Box::into_raw(Box::new(session_id)) as *mut c_void;
    unsafe {
        (*obj).set_ivar::<*mut c_void>("_aexus_router", router_ptr);
        (*obj).set_ivar::<*mut c_void>("_aexus_session_id", sid_ptr);
    }
}

unsafe fn read_router(obj: &Object) -> Option<Arc<MacRouter>> {
    let ptr = unsafe { *obj.get_ivar::<*mut c_void>("_aexus_router") };
    if ptr.is_null() {
        return None;
    }
    let weak = unsafe { &*(ptr as *const Weak<MacRouter>) };
    weak.upgrade()
}

unsafe fn read_session_id(obj: &Object) -> Option<SessionId> {
    let ptr = unsafe { *obj.get_ivar::<*mut c_void>("_aexus_session_id") };
    if ptr.is_null() {
        return None;
    }
    Some(unsafe { (*(ptr as *const SessionId)).clone() })
}

extern "C" fn webview_dealloc(this: &mut Object, _sel: Sel) {
    unsafe {
        let ptr = *this.get_ivar::<*mut c_void>("_aexus_router");
        if !ptr.is_null() {
            this.set_ivar::<*mut c_void>("_aexus_router", ptr::null_mut());
            drop(Box::from_raw(ptr as *mut Weak<MacRouter>));
        }
        let superclass = Class::get("WKWebView").expect("WKWebView class");
        let _: () = msg_send![super(this, superclass), dealloc];
    }
}

extern "C" fn delegate_dealloc(this: &mut Object, _sel: Sel) {
    unsafe {
        let r_ptr = *this.get_ivar::<*mut c_void>("_aexus_router");
        if !r_ptr.is_null() {
            this.set_ivar::<*mut c_void>("_aexus_router", ptr::null_mut());
            drop(Box::from_raw(r_ptr as *mut Weak<MacRouter>));
        }
        let s_ptr = *this.get_ivar::<*mut c_void>("_aexus_session_id");
        if !s_ptr.is_null() {
            this.set_ivar::<*mut c_void>("_aexus_session_id", ptr::null_mut());
            drop(Box::from_raw(s_ptr as *mut SessionId));
        }
        let superclass = Class::get("NSObject").expect("NSObject class");
        let _: () = msg_send![super(this, superclass), dealloc];
    }
}

thread_local! {
    static IN_KEY_EQUIV_FORWARD: Cell<bool> = const { Cell::new(false) };
}

struct KeyEquivReentrancyGuard;

impl Drop for KeyEquivReentrancyGuard {
    fn drop(&mut self) {
        IN_KEY_EQUIV_FORWARD.with(|f| f.set(false));
    }
}

unsafe fn webview_is_first_responder(this: &Object) -> bool {
    unsafe {
        let wv_ptr = this as *const Object as *mut Object;
        let window: *mut Object = msg_send![this, window];
        if window.is_null() {
            return false;
        }
        let resp: *mut Object = msg_send![window, firstResponder];
        if resp.is_null() {
            return false;
        }
        if resp == wv_ptr {
            return true;
        }
        let is_view: BOOL = msg_send![resp, isKindOfClass: class!(NSView)];
        if is_view == YES {
            let is_desc: BOOL = msg_send![resp, isDescendantOf: wv_ptr];
            return is_desc == YES;
        }
        false
    }
}

extern "C" fn webview_perform_key_equivalent(
    this: &Object,
    _sel: Sel,
    event: *mut Object,
) -> BOOL {
    if IN_KEY_EQUIV_FORWARD.with(Cell::get) {
        return NO;
    }
    unsafe {
        let is_hidden: BOOL = msg_send![this, isHidden];
        if is_hidden == YES {
            return NO;
        }
    }
    if !event.is_null() {
        unsafe {
            let flags: u64 = msg_send![event, modifierFlags];
            let shift = (flags & (1 << 17)) != 0;
            let ctrl = (flags & (1 << 18)) != 0;
            let alt = (flags & (1 << 19)) != 0;
            let cmd = (flags & (1 << 20)) != 0;

            let chars_obj: *mut Object = msg_send![event, charactersIgnoringModifiers];
            let raw_key = ns_string_to_rust(chars_obj);
            let normalized_key = normalize_macos_key(&raw_key);

            if is_reserved_workbench_shortcut(&normalized_key, cmd, shift, alt, ctrl) {
                if let Some(router) = read_router(this) {
                    router
                        .callbacks
                        .on_shortcut_forward(normalized_key, cmd, shift, alt, ctrl);
                }
                let superview: *mut Object = msg_send![this, superview];
                if !superview.is_null() {
                    IN_KEY_EQUIV_FORWARD.with(|f| f.set(true));
                    let _guard = KeyEquivReentrancyGuard;
                    let handled: BOOL = msg_send![superview, performKeyEquivalent: event];
                    if handled == YES {
                        return YES;
                    }
                }
                // Return NO without forwarding reserved workbench chords into WKWebView so
                // NSApplication's mainMenu key equivalents (⌘W, ⌘P, ⌘B, ⌘+, etc.) handle them.
                return NO;
            }

            // Guarantee standard editing chords (⌘C / ⌘V / ⌘X / ⌘A / ⌘Z / ⇧⌘Z) dispatch
            // directly to WebKit's responder chain whenever this visible WebView owns focus.
            if cmd && !ctrl && !alt && webview_is_first_responder(this) {
                let lower = normalized_key.to_ascii_lowercase();
                let edit_sel = match (lower.as_str(), shift) {
                    ("c", false) => Some(sel!(copy:)),
                    ("v", false) => Some(sel!(paste:)),
                    ("x", false) => Some(sel!(cut:)),
                    ("a", false) => Some(sel!(selectAll:)),
                    ("z", false) => Some(sel!(undo:)),
                    ("z", true) => Some(sel!(redo:)),
                    _ => None,
                };
                if let Some(action_sel) = edit_sel {
                    let ns_app: *mut Object = msg_send![class!(NSApplication), sharedApplication];
                    if !ns_app.is_null() {
                        let sender = this as *const Object as *mut Object;
                        let sent: BOOL =
                            msg_send![ns_app, sendAction: action_sel to: NIL from: sender];
                        if sent == YES {
                            return YES;
                        }
                    }
                }
            }
        }
    }
    unsafe {
        let superclass = Class::get("WKWebView").expect("WKWebView class");
        msg_send![super(this, superclass), performKeyEquivalent: event]
    }
}

extern "C" fn webview_scroll_wheel(this: &Object, _sel: Sel, event: *mut Object) {
    unsafe {
        let is_hidden: BOOL = msg_send![this, isHidden];
        if is_hidden == YES {
            let superview: *mut Object = msg_send![this, superview];
            if !superview.is_null() && !event.is_null() {
                let _: () = msg_send![superview, scrollWheel: event];
            }
            return;
        }
        if !event.is_null() {
            let flags: u64 = msg_send![event, modifierFlags];
            let ctrl = (flags & (1 << 18)) != 0;
            let cmd = (flags & (1 << 20)) != 0;
            if cmd || ctrl {
                let dy: f64 = msg_send![event, scrollingDeltaY];
                if dy.abs() >= 0.1 {
                    let precise: BOOL = msg_send![event, hasPreciseScrollingDeltas];
                    let cur_zoom: f64 = msg_send![this, pageZoom];
                    let step = if precise == YES {
                        (dy * 0.0025).clamp(-0.15, 0.15)
                    } else if dy > 0.0 {
                        0.1
                    } else {
                        -0.1
                    };
                    let next_zoom = (cur_zoom + step).clamp(0.5, 3.0);
                    if (next_zoom - cur_zoom).abs() >= 0.001 {
                        let _: () = msg_send![this, setPageZoom: next_zoom];
                    }
                }
                return;
            }
        }
        let superclass = Class::get("WKWebView").expect("WKWebView class");
        let _: () = msg_send![super(this, superclass), scrollWheel: event];
    }
}

fn normalize_macos_key(raw: &str) -> String {
    match raw {
        "\u{F700}" => "arrowup".to_string(),
        "\u{F701}" => "arrowdown".to_string(),
        "\u{F702}" => "arrowleft".to_string(),
        "\u{F703}" => "arrowright".to_string(),
        "\r" | "\n" => "enter".to_string(),
        "\u{1b}" => "escape".to_string(),
        "\t" => "tab".to_string(),
        other => other.to_string(),
    }
}

extern "C" fn script_handler_did_receive(
    this: &Object,
    _sel: Sel,
    _controller: *mut Object,
    message: *mut Object,
) {
    if message.is_null() {
        return;
    }
    unsafe {
        let _pool = AutoreleasePoolGuard::new();
        let Some(router) = read_router(this) else {
            return;
        };
        let Some(session_id) = read_session_id(this) else {
            return;
        };
        let frame_info: *mut Object = msg_send![message, frameInfo];
        let is_main_frame = if frame_info.is_null() {
            true
        } else {
            let flag: BOOL = msg_send![frame_info, isMainFrame];
            flag == YES
        };
        // Never allow nested `<iframe>` subframes to overwrite top-level `persistedState`
        // or collide with top-level `acquireVsCodeApi` FIFO message sequencing.
        if !is_main_frame {
            return;
        }
        let body: *mut Object = msg_send![message, body];
        let mut body_str = ns_string_to_rust(body);
        if body_str.is_empty() && !body.is_null() {
            let is_valid_json: BOOL =
                msg_send![class!(NSJSONSerialization), isValidJSONObject: body];
            if is_valid_json == YES {
                let data: *mut Object = msg_send![
                    class!(NSJSONSerialization),
                    dataWithJSONObject: body
                    options: 0usize
                    error: ptr::null_mut::<*mut Object>()
                ];
                if !data.is_null() {
                    let alloc: *mut Object = msg_send![class!(NSString), alloc];
                    let json_ns: *mut Object = msg_send![
                        alloc,
                        initWithData: data
                        encoding: NS_UTF8_STRING_ENCODING
                    ];
                    if let Some(retained) = RetainedObjC::adopt(json_ns) {
                        body_str = ns_string_to_rust(retained.as_ptr());
                    }
                }
            }
        }
        if body_str.is_empty() {
            return;
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(&body_str) {
            let msg_type = parsed
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("postMessage");
            let payload_val = parsed.get("payload").cloned().unwrap_or(Value::Null);
            let payload_json =
                serde_json::to_string(&payload_val).unwrap_or_else(|_| "null".to_string());
            match msg_type {
                "setState" => router.callbacks.on_webview_state(session_id, payload_json),
                _ => router.callbacks.on_webview_message(session_id, payload_json),
            }
        }
    }
}

fn has_loopback_http_origin(url: &str) -> bool {
    for prefix in ["http://127.0.0.1", "http://localhost", "http://[::1]"] {
        if let Some(rest) = url.strip_prefix(prefix)
            && (rest.is_empty() || rest.starts_with([':', '/', '?', '#']))
        {
            return true;
        }
    }
    false
}

/// Returns `true` if a top-level navigation URL is allowed inside the embedded WebView.
pub(crate) fn is_allowed_top_level_url(url: &str) -> bool {
    url.is_empty()
        || has_loopback_http_origin(url)
        || url.starts_with("about:blank")
        || url.starts_with("about:srcdoc")
        || url.starts_with("data:")
        || url.starts_with("blob:")
        || url.starts_with("aexus-vscode-resource:")
}

extern "C" fn nav_decide_policy(
    this: &Object,
    _sel: Sel,
    _web_view: *mut Object,
    navigation_action: *mut Object,
    decision_handler: *mut c_void,
) {
    if decision_handler.is_null() {
        return;
    }
    let mut allow: isize = 1; // WKNavigationActionPolicyAllow
    unsafe {
        if !navigation_action.is_null() {
            let target_frame: *mut Object = msg_send![navigation_action, targetFrame];
            let is_main_frame = if target_frame.is_null() {
                true
            } else {
                let flag: BOOL = msg_send![target_frame, isMainFrame];
                flag == YES
            };
            let request: *mut Object = msg_send![navigation_action, request];
            let url_obj: *mut Object = if request.is_null() {
                NIL
            } else {
                msg_send![request, URL]
            };
            let abs_str: *mut Object = if url_obj.is_null() {
                NIL
            } else {
                msg_send![url_obj, absoluteString]
            };
            let url = ns_string_to_rust(abs_str);
            let nav_type: isize = msg_send![navigation_action, navigationType];
            // WKNavigationTypeLinkActivated == 0: open user-clicked external URLs in the system
            // browser from both main frame and nested extension iframes (`#jetski-frame`, `#dsh-frame`).
            let is_external_subframe_link = !is_main_frame && nav_type == 0;
            if (is_main_frame || is_external_subframe_link) && !is_allowed_top_level_url(&url) {
                allow = 0; // WKNavigationActionPolicyCancel
                if let Some(router) = read_router(this) {
                    router.callbacks.on_open_external(url);
                }
            }
        }
        let block = &*(decision_handler as *const ObjCBlockLiteral);
        (block.invoke)(decision_handler, allow);
    }
}

extern "C" fn nav_did_finish(
    this: &Object,
    _sel: Sel,
    _web_view: *mut Object,
    navigation: *mut Object,
) {
    unsafe {
        if let (Some(router), Some(session_id)) = (read_router(this), read_session_id(this)) {
            (router.on_did_finish)(session_id, navigation as usize);
        }
    }
}

extern "C" fn nav_did_fail(
    this: &Object,
    _sel: Sel,
    _web_view: *mut Object,
    navigation: *mut Object,
    error: *mut Object,
) {
    unsafe {
        if !error.is_null() {
            let code: isize = msg_send![error, code];
            let ns_domain: *mut Object = msg_send![error, domain];
            let domain = ns_string_to_rust(ns_domain);
            // Ignore benign NSURLErrorCancelled (-999) during superseded setHtml/reload
            // and WebKit policy-interrupted loads (102, 204).
            if code == -999 || (domain == "WebKitErrorDomain" && (code == 102 || code == 204)) {
                return;
            }
        }
        let session_opt = read_session_id(this);
        let sid_log = session_opt
            .as_ref()
            .map(|s| s.as_str().to_owned())
            .unwrap_or_else(|| "unknown".to_owned());
        let desc = if error.is_null() {
            "unknown navigation error".to_owned()
        } else {
            let ns_desc: *mut Object = msg_send![error, localizedDescription];
            let s = ns_string_to_rust(ns_desc);
            if s.is_empty() {
                "navigation failed".to_owned()
            } else {
                s
            }
        };
        tracing::warn!(
            target: "aexus_webview::mac",
            session_id = %sid_log,
            error = %desc,
            "WKWebView navigation failed"
        );
        if let (Some(router), Some(session_id)) = (read_router(this), session_opt) {
            (router.on_did_fail)(session_id, navigation as usize, desc);
        }
    }
}

extern "C" fn nav_web_content_terminated(
    this: &Object,
    _sel: Sel,
    _web_view: *mut Object,
) {
    unsafe {
        if let (Some(router), Some(session_id)) = (read_router(this), read_session_id(this)) {
            tracing::warn!(
                target: "aexus_webview::mac",
                session_id = %session_id.as_str(),
                "WKWebView WebContent process terminated unexpectedly"
            );
            (router.on_did_fail)(
                session_id,
                0,
                "WebView content process terminated unexpectedly".to_owned(),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowed_top_level_url_enforces_loopback_host_boundary() {
        assert!(is_allowed_top_level_url(""));
        assert!(is_allowed_top_level_url("http://127.0.0.1:51234/webview/tok/wv-1/index.html"));
        assert!(is_allowed_top_level_url("http://localhost:8080/"));
        assert!(is_allowed_top_level_url("http://[::1]:8080/index.html"));
        assert!(is_allowed_top_level_url("about:blank"));
        assert!(is_allowed_top_level_url("about:srcdoc"));
        assert!(is_allowed_top_level_url("blob:http://127.0.0.1:51234/abc"));
        assert!(is_allowed_top_level_url("data:text/html,<h1>ok</h1>"));
        assert!(!is_allowed_top_level_url("http://localhost.example.com/"));
        assert!(!is_allowed_top_level_url("http://127.0.0.1.evil.example/"));
        assert!(!is_allowed_top_level_url("https://openai.com/"));
    }
}
