//! macOS native `WKWebView` pool, frame/zoom sync, z-order occlusion, and snapshot host.

pub(crate) mod objc_classes;
pub(crate) mod snapshot;

use std::collections::HashMap;
use std::ffi::{c_int, c_void};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aexus_contract::{SessionId, ThemeKind};
use aexus_design::ThemeTokens;
use objc::runtime::{BOOL, Class, NO, Object, YES};
use objc::{class, msg_send, sel, sel_impl};

use crate::bootstrap_js::{
    build_apply_theme_js, build_bootstrap_script, build_deliver_message_js,
    build_insert_composer_text_js,
};
use crate::mac::objc_classes::{
    AutoreleasePoolGuard, MacRouter, NIL, ObjCPoint, ObjCRect, ObjCSize, RetainedObjC,
    attach_delegate_ivars, attach_router_ivar, ensure_objc_classes_registered, ns_string,
};
use crate::stub::PlatformWebviewCallbacks;
use crate::types::{
    CapturedWebviewFrame, WebviewViewportRect, WebviewViewportSync, gpui_rect_to_appkit_rect,
};

#[link(name = "WebKit", kind = "framework")]
unsafe extern "C" {}
#[link(name = "AppKit", kind = "framework")]
unsafe extern "C" {}
#[link(name = "Foundation", kind = "framework")]
unsafe extern "C" {}
#[link(name = "QuartzCore", kind = "framework")]
unsafe extern "C" {}
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {}

unsafe extern "C" {
    static _dispatch_main_q: c_void;
    fn dispatch_async_f(queue: *mut c_void, context: *mut c_void, work: extern "C" fn(*mut c_void));
    fn dispatch_sync_f(queue: *mut c_void, context: *mut c_void, work: extern "C" fn(*mut c_void));
    fn pthread_main_np() -> c_int;
}

const MAX_EARLY_MESSAGES_PER_SESSION: usize = 512;

#[inline]
pub(crate) fn is_main_thread() -> bool {
    unsafe { pthread_main_np() != 0 }
}

/// Always enqueues `f` onto the next turn of the macOS main GCD queue without running inline,
/// preventing re-entrant `WKNavigationDelegate` / WebKit C++ stack use-after-free during teardown.
pub(crate) fn dispatch_on_main_deferred<F: FnOnce() + Send + 'static>(f: F) {
    extern "C" fn trampoline<F: FnOnce()>(ctx: *mut c_void) {
        let boxed = unsafe { Box::from_raw(ctx as *mut F) };
        boxed();
    }
    let ctx = Box::into_raw(Box::new(f)) as *mut c_void;
    unsafe {
        let q = (&raw const _dispatch_main_q) as *mut c_void;
        dispatch_async_f(q, ctx, trampoline::<F>);
    }
}

/// Executes `f` immediately if on the main thread, or dispatches asynchronously onto
/// the macOS main GCD queue (never re-entering GPUI's `Window` borrow).
pub(crate) fn run_on_main_async<F: FnOnce() + Send + 'static>(f: F) {
    if is_main_thread() {
        f();
        return;
    }
    dispatch_on_main_deferred(f);
}

/// Executes `f` synchronously on the macOS main thread.
pub(crate) fn run_on_main_sync<R: Send + 'static, F: FnOnce() -> R + Send + 'static>(f: F) -> R {
    if is_main_thread() {
        return f();
    }
    struct SyncBox<R, F> {
        func: Option<F>,
        result: Option<R>,
    }
    extern "C" fn trampoline<R, F: FnOnce() -> R>(ctx: *mut c_void) {
        let state = unsafe { &mut *(ctx as *mut SyncBox<R, F>) };
        if let Some(func) = state.func.take() {
            state.result = Some(func());
        }
    }
    let mut state = SyncBox {
        func: Some(f),
        result: None,
    };
    unsafe {
        let q = (&raw const _dispatch_main_q) as *mut c_void;
        dispatch_sync_f(q, (&mut state as *mut SyncBox<R, F>) as *mut c_void, trampoline::<R, F>);
    }
    state.result.expect("dispatch_sync_f did not execute")
}

struct WebviewEntry {
    webview: RetainedObjC,
    _script_handler: RetainedObjC,
    _nav_delegate: RetainedObjC,
    last_rect: Option<WebviewViewportRect>,
    last_zoom: f32,
    visible: bool,
    loaded: bool,
    pending_messages: Vec<String>,
    pending_url: Option<String>,
}

struct MacState {
    isolated_data_store: bool,
    parent_view: Option<RetainedObjC>,
    process_pool: Option<RetainedObjC>,
    data_store: Option<RetainedObjC>,
    entries: HashMap<SessionId, WebviewEntry>,
    early_messages: HashMap<SessionId, Vec<String>>,
    persisted_states: HashMap<SessionId, String>,
    pending_viewports: HashMap<SessionId, WebviewViewportSync>,
    active_session: Option<SessionId>,
    occluded: bool,
    theme_tokens: ThemeTokens,
    theme_kind: ThemeKind,
}

/// Thread-safe macOS native `WKWebView` host manager.
pub struct MacWebviewManager {
    state: Arc<Mutex<MacState>>,
    router: Arc<MacRouter>,
}

impl MacWebviewManager {
    pub fn new(
        isolated_data_store: bool,
        callbacks: Arc<dyn PlatformWebviewCallbacks>,
    ) -> Self {
        let state = Arc::new(Mutex::new(MacState {
            isolated_data_store,
            parent_view: None,
            process_pool: None,
            data_store: None,
            entries: HashMap::new(),
            early_messages: HashMap::new(),
            persisted_states: HashMap::new(),
            pending_viewports: HashMap::new(),
            active_session: None,
            occluded: false,
            theme_tokens: ThemeTokens::dark(),
            theme_kind: ThemeKind::Dark,
        }));

        let flush_state = Arc::clone(&state);
        let on_did_finish: Arc<dyn Fn(SessionId) + Send + Sync> = Arc::new(move |session_id| {
            let (pending, should_focus) = flush_state
                .lock()
                .ok()
                .and_then(|mut g| {
                    let occluded = g.occluded;
                    let is_active = g.active_session.as_ref() == Some(&session_id);
                    let e = g.entries.get_mut(&session_id)?;
                    e.loaded = true;
                    let focus = e.visible && !occluded && is_active;
                    Some((std::mem::take(&mut e.pending_messages), focus))
                })
                .unwrap_or_else(|| (Vec::new(), false));
            if pending.is_empty() && !should_focus {
                return;
            }
            let st = Arc::clone(&flush_state);
            run_on_main_async(move || {
                let Ok(guard) = st.lock() else { return };
                let Some(entry) = guard.entries.get(&session_id) else { return };
                let allow_focus = should_focus
                    && entry.visible
                    && !guard.occluded
                    && guard.active_session.as_ref() == Some(&session_id);
                unsafe {
                    let _pool = AutoreleasePoolGuard::new();
                    if allow_focus {
                        focus_webview_if_attached(entry.webview.as_ptr());
                    }
                    for payload in pending {
                        let js_ns = ns_string(&build_deliver_message_js(&payload));
                        let _: () = msg_send![entry.webview.as_ptr(), evaluateJavaScript: js_ns.as_ptr() completionHandler: NIL];
                    }
                }
            });
        });

        let fail_state = Arc::clone(&state);
        let fail_callbacks = Arc::clone(&callbacks);
        let on_did_fail: Arc<dyn Fn(SessionId, String) + Send + Sync> =
            Arc::new(move |session_id, desc| {
                if let Ok(mut g) = fail_state.lock()
                    && let Some(e) = g.entries.get_mut(&session_id)
                {
                    e.loaded = false;
                    e.pending_url = None;
                }
                fail_callbacks.on_navigation_failed(session_id, desc);
            });

        let router = Arc::new(MacRouter {
            callbacks,
            on_did_finish,
            on_did_fail,
        });

        Self { state, router }
    }

    /// Attaches GPUI's `GPUIView` (`NSView*`) as the host superview for all pooled WebViews.
    pub fn attach_parent_ns_view(&self, ns_view: *mut c_void) {
        let addr = ns_view as usize;
        let state = Arc::clone(&self.state);
        run_on_main_async(move || {
            let ptr = addr as *mut Object;
            if ptr.is_null() {
                return;
            }
            let Ok(mut guard) = state.lock() else {
                return;
            };
            unsafe {
                let _pool = AutoreleasePoolGuard::new();
                guard.parent_view = RetainedObjC::retain(ptr);
                let occluded = guard.occluded;
                let pending_vps = guard.pending_viewports.clone();
                // Mount any already-created webviews into the newly attached parent and replay their viewport
                for (sid, entry) in guard.entries.iter_mut() {
                    let superview: *mut Object = msg_send![entry.webview.as_ptr(), superview];
                    if superview.is_null() {
                        let _: () = msg_send![ptr, addSubview: entry.webview.as_ptr()];
                    }
                    if let Some(vp) = pending_vps.get(sid) {
                        apply_viewport_to_entry(entry, vp, ptr, occluded);
                    }
                }
            }
        });
    }

    /// Updates persisted `vscode.getState()` JSON for `session_id` and refreshes `WKUserScript`
    /// if a pooled `WKWebView` already exists.
    pub fn set_persisted_state(&self, session_id: &SessionId, state_json: Option<String>) {
        let has_live_entry = if let Ok(mut guard) = self.state.lock() {
            match state_json {
                Some(s) => {
                    guard.persisted_states.insert(session_id.clone(), s);
                }
                None => {
                    guard.persisted_states.remove(session_id);
                }
            }
            guard.entries.contains_key(session_id)
        } else {
            false
        };
        if !has_live_entry {
            return;
        }
        let sid = session_id.clone();
        let state = Arc::clone(&self.state);
        run_on_main_async(move || {
            let Ok(guard) = state.lock() else { return };
            let Some(entry) = guard.entries.get(&sid) else { return };
            let persisted = guard.persisted_states.get(&sid).map(String::as_str);
            unsafe {
                let _pool = AutoreleasePoolGuard::new();
                refresh_user_scripts(
                    entry.webview.as_ptr(),
                    &guard.theme_tokens,
                    guard.theme_kind,
                    persisted,
                );
            }
        });
    }

    /// Creates (or reuses) a pooled `WKWebView` for `session_id` and navigates it to `html_url`.
    pub fn ensure_and_load(&self, session_id: &SessionId, html_url: &str) {
        let sid = session_id.clone();
        let url = html_url.to_string();
        let state = Arc::clone(&self.state);
        let router = Arc::clone(&self.router);
        run_on_main_async(move || {
            let Ok(mut guard) = state.lock() else {
                return;
            };
            unsafe {
                let _pool = AutoreleasePoolGuard::new();
                ensure_objc_classes_registered();

                let mut newly_created = false;
                if !guard.entries.contains_key(&sid) {
                    let entry = create_webview_entry(&mut guard, &sid, &router);
                    if let Some(entry) = entry {
                        guard.entries.insert(sid.clone(), entry);
                        newly_created = true;
                    } else {
                        return;
                    }
                }

                let pending_vp = guard.pending_viewports.get(&sid).cloned();
                let occluded = guard.occluded;
                let parent_ptr = guard
                    .parent_view
                    .as_ref()
                    .map(RetainedObjC::as_ptr)
                    .unwrap_or(NIL);

                if newly_created
                    && let Some(ref vp) = pending_vp
                    && vp.visible
                {
                    let prev_active = guard.active_session.clone();
                    if let Some(prev_id) = prev_active.as_ref()
                        && prev_id != &sid
                        && let Some(prev_entry) = guard.entries.get_mut(prev_id)
                        && prev_entry.visible
                    {
                        yield_first_responder_to_parent(prev_entry.webview.as_ptr(), parent_ptr);
                        let _: () = msg_send![prev_entry.webview.as_ptr(), setHidden: YES];
                        prev_entry.visible = false;
                    }
                    guard.active_session = Some(sid.clone());
                }

                let tokens = guard.theme_tokens;
                let kind = guard.theme_kind;
                let persisted = guard.persisted_states.get(&sid).cloned();

                if let Some(entry) = guard.entries.get_mut(&sid) {
                    if newly_created && let Some(ref vp) = pending_vp {
                        apply_viewport_to_entry(entry, vp, parent_ptr, occluded);
                    }
                    // Skip redundant navigation when the exact same URL is already in-flight or loaded,
                    // while always navigating when an extension replaces a splash panel or updates HTML (?v=N).
                    if !newly_created && entry.pending_url.as_deref() == Some(url.as_str()) {
                        return;
                    }
                    if !newly_created {
                        refresh_user_scripts(
                            entry.webview.as_ptr(),
                            &tokens,
                            kind,
                            persisted.as_deref(),
                        );
                    }
                    entry.loaded = false;
                    entry.pending_url = Some(url.clone());
                    load_url_into_webview(entry.webview.as_ptr(), &url);
                }
            }
        });
    }

    /// Evaluates `window.__aexusDeliverHostMessage(...)` on the session's `WKWebView`
    /// (buffering in FIFO order if the WebView entry or navigation is not yet ready).
    pub fn post_message_to_webview(&self, session_id: &SessionId, payload_json: &str) {
        let sid = session_id.clone();
        let payload = payload_json.to_string();
        let state = Arc::clone(&self.state);
        run_on_main_async(move || {
            let Ok(mut guard) = state.lock() else {
                return;
            };
            let Some(entry) = guard.entries.get_mut(&sid) else {
                let queue = guard.early_messages.entry(sid).or_default();
                if queue.len() < MAX_EARLY_MESSAGES_PER_SESSION {
                    queue.push(payload);
                }
                return;
            };
            if !entry.loaded {
                entry.pending_messages.push(payload);
                return;
            }
            unsafe {
                let _pool = AutoreleasePoolGuard::new();
                let js = build_deliver_message_js(&payload);
                let js_ns = ns_string(&js);
                let _: () = msg_send![
                    entry.webview.as_ptr(),
                    evaluateJavaScript: js_ns.as_ptr()
                    completionHandler: NIL
                ];
            }
        });
    }

    /// Synchronizes active tab visibility, frame, and page zoom from GPUI prepaint bounds.
    pub fn sync_viewport(&self, sync: &WebviewViewportSync) {
        let sync = sync.clone();
        let state = Arc::clone(&self.state);
        run_on_main_async(move || {
            let Ok(mut guard) = state.lock() else {
                return;
            };
            // Always persist the latest viewport per session so `ensure_and_load` and
            // `attach_parent_ns_view` apply exact frame/zoom/visibility immediately with zero race.
            guard
                .pending_viewports
                .insert(sync.session_id.clone(), sync.clone());

            let prev_active = guard.active_session.clone();
            let occluded = guard.occluded;
            let parent_ptr = guard
                .parent_view
                .as_ref()
                .map(RetainedObjC::as_ptr)
                .unwrap_or(NIL);

            unsafe {
                let _pool = AutoreleasePoolGuard::new();

                // Hide previously active webview only when switching to another visible session
                // or explicitly hiding the currently active session itself (never when closing
                // an inactive background tab).
                let should_hide_prev = prev_active.as_ref().is_some_and(|prev_id| {
                    (sync.visible && prev_id != &sync.session_id)
                        || (!sync.visible && prev_id == &sync.session_id)
                });
                if should_hide_prev
                    && let Some(prev_id) = prev_active.as_ref()
                    && let Some(prev_entry) = guard.entries.get_mut(prev_id)
                    && prev_entry.visible
                {
                    yield_first_responder_to_parent(prev_entry.webview.as_ptr(), parent_ptr);
                    let _: () = msg_send![prev_entry.webview.as_ptr(), setHidden: YES];
                    prev_entry.visible = false;
                }

                if sync.visible {
                    guard.active_session = Some(sync.session_id.clone());
                } else if guard.active_session.as_ref() == Some(&sync.session_id) {
                    guard.active_session = None;
                }

                let Some(entry) = guard.entries.get_mut(&sync.session_id) else {
                    return;
                };

                apply_viewport_to_entry(entry, &sync, parent_ptr, occluded);
            }
        });
    }

    /// Immediately hides or shows the active `WKWebView` when a GPUI overlay opens/closes.
    pub fn set_occluded(&self, occluded: bool) {
        let state = Arc::clone(&self.state);
        run_on_main_async(move || {
            let Ok(mut guard) = state.lock() else {
                return;
            };
            if guard.occluded == occluded {
                return;
            }
            guard.occluded = occluded;
            let active = guard.active_session.clone();
            let parent_ptr = guard
                .parent_view
                .as_ref()
                .map(RetainedObjC::as_ptr)
                .unwrap_or(NIL);
            if let Some(sid) = active {
                let pending_vp = guard.pending_viewports.get(&sid).cloned();
                if let Some(entry) = guard.entries.get_mut(&sid) {
                    unsafe {
                        let _pool = AutoreleasePoolGuard::new();
                        if !occluded && let Some(ref vp) = pending_vp {
                            apply_viewport_to_entry(entry, vp, parent_ptr, false);
                        } else {
                            let should_show = !occluded
                                && entry
                                    .last_rect
                                    .map(|r| r.is_valid())
                                    .unwrap_or(false);
                            if !should_show && entry.visible {
                                yield_first_responder_to_parent(
                                    entry.webview.as_ptr(),
                                    parent_ptr,
                                );
                            }
                            let hidden: BOOL = if should_show { NO } else { YES };
                            let _: () = msg_send![entry.webview.as_ptr(), setHidden: hidden];
                            entry.visible = should_show;
                            if should_show {
                                focus_webview_if_attached(entry.webview.as_ptr());
                            }
                        }
                    }
                }
            }
        });
    }

    /// Live-updates `--vscode-*` CSS variables and `vscode-dark`/`vscode-light` body classes
    /// on all pooled `WKWebView`s without reloading them, and updates their `WKUserScript`s.
    pub fn apply_theme(&self, tokens: ThemeTokens, kind: ThemeKind) {
        let state = Arc::clone(&self.state);
        run_on_main_async(move || {
            let Ok(mut guard) = state.lock() else {
                return;
            };
            guard.theme_tokens = tokens;
            guard.theme_kind = kind;
            let persisted_snapshot = guard.persisted_states.clone();
            let js = build_apply_theme_js(&tokens, kind);
            unsafe {
                let _pool = AutoreleasePoolGuard::new();
                let js_ns = ns_string(&js);
                for (sid, entry) in guard.entries.iter() {
                    refresh_user_scripts(
                        entry.webview.as_ptr(),
                        &tokens,
                        kind,
                        persisted_snapshot.get(sid).map(String::as_str),
                    );
                    let _: () = msg_send![
                        entry.webview.as_ptr(),
                        evaluateJavaScript: js_ns.as_ptr()
                        completionHandler: NIL
                    ];
                }
            }
        });
    }

    /// Reloads the pooled `WKWebView` for `session_id`.
    pub fn reload_session(&self, session_id: &SessionId) {
        let (sid, state) = (session_id.clone(), Arc::clone(&self.state));
        run_on_main_async(move || {
            let Ok(mut guard) = state.lock() else { return };
            let tokens = guard.theme_tokens;
            let kind = guard.theme_kind;
            let persisted = guard.persisted_states.get(&sid).cloned();
            if let Some(entry) = guard.entries.get_mut(&sid) {
                entry.loaded = false;
                unsafe {
                    let _pool = AutoreleasePoolGuard::new();
                    refresh_user_scripts(
                        entry.webview.as_ptr(),
                        &tokens,
                        kind,
                        persisted.as_deref(),
                    );
                    let _: *mut Object = msg_send![entry.webview.as_ptr(), reload];
                }
            }
        });
    }

    /// Queues non-submitting composer text insertion on the active visible loaded `WKWebView`.
    pub fn insert_composer_text(&self, session_id: &SessionId, text: &str) -> bool {
        if text.trim().is_empty() {
            return false;
        }
        let eligible = self
            .state
            .lock()
            .map(|guard| {
                !guard.occluded
                    && guard.active_session.as_ref() == Some(session_id)
                    && guard.entries.get(session_id).is_some_and(|e| {
                        e.loaded && e.visible && e.last_rect.is_some_and(|r| r.is_valid())
                    })
            })
            .unwrap_or(false);
        if !eligible {
            return false;
        }
        let sid = session_id.clone();
        let owned_text = text.to_owned();
        let state = Arc::clone(&self.state);
        dispatch_on_main_deferred(move || {
            let Ok(guard) = state.lock() else { return };
            if guard.occluded || guard.active_session.as_ref() != Some(&sid) {
                return;
            }
            let Some(entry) = guard.entries.get(&sid) else { return };
            if !entry.loaded || !entry.visible {
                return;
            }
            unsafe {
                let _pool = AutoreleasePoolGuard::new();
                focus_webview_now_if_attached(entry.webview.as_ptr());
                let js = build_insert_composer_text_js(&owned_text);
                let js_ns = ns_string(&js);
                let _: () = msg_send![
                    entry.webview.as_ptr(),
                    evaluateJavaScript: js_ns.as_ptr()
                    completionHandler: NIL
                ];
            }
        });
        true
    }

    /// Permanently tears down the pooled `WKWebView` for `session_id` with zero retain cycles.
    /// Removes the entry synchronously from the registry and defers Objective-C teardown onto
    /// the next main-queue turn so delegate callbacks never drop `self` while on the stack.
    pub fn close_session(&self, session_id: &SessionId) {
        let removed = if let Ok(mut guard) = self.state.lock() {
            guard.pending_viewports.remove(session_id);
            guard.early_messages.remove(session_id);
            if guard.active_session.as_ref() == Some(session_id) {
                guard.active_session = None;
            }
            let parent_ref = guard
                .parent_view
                .as_ref()
                .and_then(|p| unsafe { RetainedObjC::retain(p.as_ptr()) });
            guard
                .entries
                .remove(session_id)
                .map(|entry| (entry, parent_ref))
        } else {
            None
        };
        if let Some((entry, parent_ref)) = removed {
            dispatch_on_main_deferred(move || unsafe {
                let _pool = AutoreleasePoolGuard::new();
                let parent_ptr = parent_ref
                    .as_ref()
                    .map(RetainedObjC::as_ptr)
                    .unwrap_or(NIL);
                yield_first_responder_to_parent_now(entry.webview.as_ptr(), parent_ptr);
                teardown_webview_entry(entry);
            });
        }
    }

    /// Returns `true` if a live `WKWebView` exists in the pool for `session_id`.
    pub fn has_webview(&self, session_id: &SessionId) -> bool {
        self.state
            .lock()
            .map(|g| g.entries.contains_key(session_id))
            .unwrap_or(false)
    }

    /// Captures the currently visible `WKWebView` offscreen into an RGBA8 pixel buffer.
    pub fn capture_visible_webview_rgba(&self, timeout_ms: u64) -> Option<CapturedWebviewFrame> {
        let state = Arc::clone(&self.state);
        let rx = run_on_main_sync(move || {
            let guard = state.lock().ok()?;
            if guard.occluded {
                return None;
            }
            let entry = guard.entries.get(guard.active_session.as_ref()?)?;
            let rect = entry.last_rect.filter(|r| entry.visible && r.is_valid())?;
            unsafe { Some(snapshot::start_snapshot_on_main(entry.webview.as_ptr(), rect)) }
        })?;
        if is_main_thread() {
            unsafe { snapshot::wait_snapshot_on_main_runloop(rx, timeout_ms) }
        } else {
            rx.recv_timeout(Duration::from_millis(timeout_ms.max(50))).ok().flatten()
        }
    }

    /// Evicts all pooled `WKWebView`s cleanly on shutdown.
    pub fn shutdown(&self) {
        let drained = if let Ok(mut guard) = self.state.lock() {
            guard.active_session = None;
            guard.pending_viewports.clear();
            guard.early_messages.clear();
            guard.persisted_states.clear();
            let parent_ref = guard
                .parent_view
                .as_ref()
                .and_then(|p| unsafe { RetainedObjC::retain(p.as_ptr()) });
            let entries: Vec<WebviewEntry> = guard.entries.drain().map(|(_, v)| v).collect();
            Some((entries, parent_ref))
        } else {
            None
        };
        if let Some((entries, parent_ref)) = drained
            && !entries.is_empty()
        {
            dispatch_on_main_deferred(move || unsafe {
                let _pool = AutoreleasePoolGuard::new();
                let parent_ptr = parent_ref
                    .as_ref()
                    .map(RetainedObjC::as_ptr)
                    .unwrap_or(NIL);
                for entry in entries {
                    yield_first_responder_to_parent_now(entry.webview.as_ptr(), parent_ptr);
                    teardown_webview_entry(entry);
                }
            });
        }
    }
}

unsafe fn webview_owns_first_responder(wv: *mut Object) -> (*mut Object, bool) {
    if wv.is_null() {
        return (NIL, false);
    }
    unsafe {
        let window: *mut Object = msg_send![wv, window];
        if window.is_null() {
            return (NIL, false);
        }
        let resp: *mut Object = msg_send![window, firstResponder];
        if resp.is_null() {
            return (window, false);
        }
        if resp == wv {
            return (window, true);
        }
        let ns_view_cls = class!(NSView);
        let is_view: BOOL = msg_send![resp, isKindOfClass: ns_view_cls];
        if is_view == YES {
            let is_desc: BOOL = msg_send![resp, isDescendantOf: wv];
            return (window, is_desc == YES);
        }
        (window, false)
    }
}

unsafe fn focus_webview_now_if_attached(wv: *mut Object) {
    unsafe {
        let is_hidden: BOOL = msg_send![wv, isHidden];
        if is_hidden == YES {
            return;
        }
        let (window, already_focused) = webview_owns_first_responder(wv);
        if !window.is_null() && !already_focused {
            let _: BOOL = msg_send![window, makeFirstResponder: wv];
        }
    }
}

unsafe fn focus_webview_if_attached(wv: *mut Object) {
    let Some(wv_ref) = (unsafe { RetainedObjC::retain(wv) }) else {
        return;
    };
    dispatch_on_main_deferred(move || unsafe {
        let _pool = AutoreleasePoolGuard::new();
        focus_webview_now_if_attached(wv_ref.as_ptr());
    });
}

unsafe fn yield_first_responder_to_parent_now(wv: *mut Object, parent_ptr: *mut Object) {
    unsafe {
        let (window, owns_focus) = webview_owns_first_responder(wv);
        if !window.is_null() && owns_focus {
            let target = if !parent_ptr.is_null() { parent_ptr } else { window };
            let _: BOOL = msg_send![window, makeFirstResponder: target];
        }
    }
}

unsafe fn yield_first_responder_to_parent(wv: *mut Object, parent_ptr: *mut Object) {
    let (window, owns_focus) = unsafe { webview_owns_first_responder(wv) };
    if window.is_null() || !owns_focus {
        return;
    }
    let Some(wv_ref) = (unsafe { RetainedObjC::retain(wv) }) else {
        return;
    };
    let parent_ref = unsafe { RetainedObjC::retain(parent_ptr) };
    dispatch_on_main_deferred(move || unsafe {
        let _pool = AutoreleasePoolGuard::new();
        let ptr = wv_ref.as_ptr();
        let is_hidden: BOOL = msg_send![ptr, isHidden];
        if is_hidden != YES {
            return;
        }
        let win: *mut Object = msg_send![ptr, window];
        if win.is_null() {
            return;
        }
        let resp: *mut Object = msg_send![win, firstResponder];
        let still_wv_or_window = resp.is_null()
            || resp == win
            || resp == ptr
            || ({
                let is_view: BOOL = msg_send![resp, isKindOfClass: class!(NSView)];
                is_view == YES && {
                    let is_desc: BOOL = msg_send![resp, isDescendantOf: ptr];
                    is_desc == YES
                }
            });
        if still_wv_or_window {
            let p = parent_ref.as_ref().map(RetainedObjC::as_ptr).unwrap_or(NIL);
            let target = if !p.is_null() { p } else { win };
            let _: BOOL = msg_send![win, makeFirstResponder: target];
        }
    });
}

unsafe fn refresh_user_scripts(
    wv: *mut Object,
    tokens: &ThemeTokens,
    kind: ThemeKind,
    initial_state_json: Option<&str>,
) {
    if wv.is_null() {
        return;
    }
    unsafe {
        let cfg: *mut Object = msg_send![wv, configuration];
        if cfg.is_null() {
            return;
        }
        let ucc: *mut Object = msg_send![cfg, userContentController];
        if ucc.is_null() {
            return;
        }
        let _: () = msg_send![ucc, removeAllUserScripts];
        let bootstrap_source = build_bootstrap_script(tokens, kind, initial_state_json);
        let bootstrap_ns = ns_string(&bootstrap_source);
        let user_script_alloc: *mut Object = msg_send![class!(WKUserScript), alloc];
        let user_script_raw: *mut Object = msg_send![
            user_script_alloc,
            initWithSource: bootstrap_ns.as_ptr()
            injectionTime: 0isize
            forMainFrameOnly: YES
        ];
        if let Some(user_script) = RetainedObjC::adopt(user_script_raw) {
            let _: () = msg_send![ucc, addUserScript: user_script.as_ptr()];
        }
    }
}

unsafe fn apply_viewport_to_entry(
    entry: &mut WebviewEntry,
    sync: &WebviewViewportSync,
    parent_ptr: *mut Object,
    occluded: bool,
) {
    let should_show = sync.visible && !occluded && sync.rect.is_valid();
    let zoom = sync.zoom.clamp(0.5, 3.0);
    let bounds_changed = entry
        .last_rect
        .map(|prev| sync.rect.differs_from(&prev, 0.5))
        .unwrap_or(true);
    let zoom_changed = (entry.last_zoom - zoom).abs() >= 0.005;
    let visibility_changed = entry.visible != should_show;

    if !bounds_changed && !zoom_changed && !visibility_changed {
        return;
    }

    unsafe {
        let _: () = msg_send![class!(CATransaction), begin];
        let _: () = msg_send![class!(CATransaction), setDisableActions: YES];

        if (bounds_changed || visibility_changed)
            && !parent_ptr.is_null()
            && sync.rect.is_valid()
        {
            let parent_bounds: ObjCRect = msg_send![parent_ptr, bounds];
            let flipped: BOOL = msg_send![parent_ptr, isFlipped];
            let (x, y, w, h) = gpui_rect_to_appkit_rect(
                parent_bounds.size.height,
                flipped == YES,
                sync.rect,
            );
            let ns_rect = ObjCRect {
                origin: ObjCPoint { x, y },
                size: ObjCSize {
                    width: w,
                    height: h,
                },
            };
            let _: () = msg_send![entry.webview.as_ptr(), setFrame: ns_rect];
            entry.last_rect = Some(sync.rect);
        }

        if zoom_changed {
            let _: () = msg_send![entry.webview.as_ptr(), setPageZoom: f64::from(zoom)];
            entry.last_zoom = zoom;
        }

        if visibility_changed {
            if !should_show {
                yield_first_responder_to_parent(entry.webview.as_ptr(), parent_ptr);
            }
            let hidden: BOOL = if should_show { NO } else { YES };
            let _: () = msg_send![entry.webview.as_ptr(), setHidden: hidden];
            entry.visible = should_show;
        }

        let _: () = msg_send![class!(CATransaction), commit];

        if visibility_changed && should_show {
            focus_webview_if_attached(entry.webview.as_ptr());
        }
    }
}

unsafe fn create_webview_entry(
    guard: &mut MacState,
    session_id: &SessionId,
    router: &Arc<MacRouter>,
) -> Option<WebviewEntry> {
    unsafe {
        if guard.process_pool.is_none() {
            let pool: *mut Object = msg_send![class!(WKProcessPool), new];
            guard.process_pool = RetainedObjC::adopt(pool);
        }
        if guard.data_store.is_none() {
            let store_raw: *mut Object = if guard.isolated_data_store {
                msg_send![class!(WKWebsiteDataStore), nonPersistentDataStore]
            } else {
                msg_send![class!(WKWebsiteDataStore), defaultDataStore]
            };
            guard.data_store = RetainedObjC::retain(store_raw);
        }

        let cfg_raw: *mut Object = msg_send![class!(WKWebViewConfiguration), new];
        let cfg = RetainedObjC::adopt(cfg_raw)?;
        if let Some(pool) = guard.process_pool.as_ref() {
            let _: () = msg_send![cfg.as_ptr(), setProcessPool: pool.as_ptr()];
        }
        if let Some(store) = guard.data_store.as_ref() {
            let _: () = msg_send![cfg.as_ptr(), setWebsiteDataStore: store.as_ptr()];
        }

        let page_prefs: *mut Object = msg_send![cfg.as_ptr(), defaultWebpagePreferences];
        if !page_prefs.is_null() {
            let _: () = msg_send![page_prefs, setAllowsContentJavaScript: YES];
        }

        let ucc: *mut Object = msg_send![cfg.as_ptr(), userContentController];
        let initial_state = guard.persisted_states.get(session_id).map(String::as_str);
        let bootstrap_source =
            build_bootstrap_script(&guard.theme_tokens, guard.theme_kind, initial_state);
        let bootstrap_ns = ns_string(&bootstrap_source);
        let user_script_alloc: *mut Object = msg_send![class!(WKUserScript), alloc];
        // WKUserScriptInjectionTimeAtDocumentStart = 0
        let user_script_raw: *mut Object = msg_send![
            user_script_alloc,
            initWithSource: bootstrap_ns.as_ptr()
            injectionTime: 0isize
            forMainFrameOnly: YES
        ];
        if let Some(user_script) = RetainedObjC::adopt(user_script_raw) {
            let _: () = msg_send![ucc, addUserScript: user_script.as_ptr()];
        }

        // Script message handler (weak router -> zero retain cycle)
        let handler_cls = Class::get("AexusScriptMessageHandler")?;
        let handler_raw: *mut Object = msg_send![handler_cls, new];
        let script_handler = RetainedObjC::adopt(handler_raw)?;
        attach_delegate_ivars(
            script_handler.as_ptr(),
            Arc::downgrade(router),
            session_id.clone(),
        );
        let handler_name = ns_string("aexusVscode");
        let _: () = msg_send![
            ucc,
            addScriptMessageHandler: script_handler.as_ptr()
            name: handler_name.as_ptr()
        ];

        // Navigation delegate
        let nav_cls = Class::get("AexusNavigationDelegate")?;
        let nav_raw: *mut Object = msg_send![nav_cls, new];
        let nav_delegate = RetainedObjC::adopt(nav_raw)?;
        attach_delegate_ivars(
            nav_delegate.as_ptr(),
            Arc::downgrade(router),
            session_id.clone(),
        );

        // Instantiate AexusWKWebView
        let wv_cls = Class::get("AexusWKWebView")?;
        let wv_alloc: *mut Object = msg_send![wv_cls, alloc];
        let initial_rect = ObjCRect {
            origin: ObjCPoint { x: 0.0, y: 0.0 },
            size: ObjCSize {
                width: 1.0,
                height: 1.0,
            },
        };
        let wv_raw: *mut Object = msg_send![
            wv_alloc,
            initWithFrame: initial_rect
            configuration: cfg.as_ptr()
        ];
        let webview = RetainedObjC::adopt(wv_raw)?;
        attach_router_ivar(webview.as_ptr(), Arc::downgrade(router));

        // Transparent background to prevent white flash during initial paint
        let draws_bg_key = ns_string("drawsBackground");
        let ns_no: *mut Object = msg_send![class!(NSNumber), numberWithBool: NO];
        let _: () = msg_send![webview.as_ptr(), setValue: ns_no forKey: draws_bg_key.as_ptr()];
        let _: () = msg_send![webview.as_ptr(), setAutoresizingMask: 0usize];
        let _: () = msg_send![webview.as_ptr(), setHidden: YES];
        let _: () = msg_send![webview.as_ptr(), setNavigationDelegate: nav_delegate.as_ptr()];

        if let Some(parent) = guard.parent_view.as_ref() {
            let _: () = msg_send![parent.as_ptr(), addSubview: webview.as_ptr()];
        }

        let buffered_early = guard.early_messages.remove(session_id).unwrap_or_default();

        Some(WebviewEntry {
            webview,
            _script_handler: script_handler,
            _nav_delegate: nav_delegate,
            last_rect: None,
            last_zoom: 1.0,
            visible: false,
            loaded: false,
            pending_messages: buffered_early,
            pending_url: None,
        })
    }
}

unsafe fn load_url_into_webview(wv: *mut Object, url: &str) {
    unsafe {
        let url_ns = ns_string(url);
        let ns_url: *mut Object = msg_send![class!(NSURL), URLWithString: url_ns.as_ptr()];
        if ns_url.is_null() {
            return;
        }
        let req: *mut Object = msg_send![class!(NSURLRequest), requestWithURL: ns_url];
        if req.is_null() {
            return;
        }
        let _: *mut Object = msg_send![wv, loadRequest: req];
    }
}

unsafe fn teardown_webview_entry(entry: WebviewEntry) {
    unsafe {
        let wv = entry.webview.as_ptr();
        let _: () = msg_send![wv, setNavigationDelegate: NIL];
        let _: () = msg_send![wv, setUIDelegate: NIL];
        let _: () = msg_send![wv, stopLoading];
        let cfg: *mut Object = msg_send![wv, configuration];
        if !cfg.is_null() {
            let ucc: *mut Object = msg_send![cfg, userContentController];
            if !ucc.is_null() {
                let name = ns_string("aexusVscode");
                let _: () = msg_send![ucc, removeScriptMessageHandlerForName: name.as_ptr()];
                let _: () = msg_send![ucc, removeAllUserScripts];
            }
        }
        let _: () = msg_send![wv, removeFromSuperview];
    }
    drop(entry);
}
