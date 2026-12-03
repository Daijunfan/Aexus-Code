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
    build_insert_composer_text_js, theme_class_and_kind, theme_css_vars,
};
use crate::mac::objc_classes::{
    AutoreleasePoolGuard, MacRouter, NIL, ObjCPoint, ObjCRect, ObjCSize, RetainedObjC,
    attach_delegate_ivars, attach_router_ivar, ensure_objc_classes_registered, ns_string,
};
use crate::stub::PlatformWebviewCallbacks;
use crate::types::{
    CapturedWebviewFrame, WebviewViewportRect, WebviewViewportSync,
    gpui_rect_to_appkit_rect_scaled, snap_viewport_rect_to_backing,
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
    last_backing_scale: f64,
    last_zoom: f32,
    visible: bool,
    loaded: bool,
    pending_messages: Vec<String>,
    pending_url: Option<String>,
    expected_nav: usize,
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
    had_focus_before_occlude: bool,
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
            had_focus_before_occlude: false,
            theme_tokens: ThemeTokens::dark(),
            theme_kind: ThemeKind::Dark,
        }));

        let flush_state = Arc::clone(&state);
        let on_did_finish: Arc<dyn Fn(SessionId, usize) + Send + Sync> =
            Arc::new(move |session_id, nav_addr| {
                let Some(pending) = flush_state.lock().ok().and_then(|mut g| {
                    let e = g.entries.get_mut(&session_id)?;
                    if nav_addr != 0 && e.expected_nav != 0 && e.expected_nav != nav_addr {
                        return None;
                    }
                    e.loaded = true;
                    e.expected_nav = 0;
                    Some(std::mem::take(&mut e.pending_messages))
                }) else {
                    return;
                };
                let st = Arc::clone(&flush_state);
                run_on_main_async(move || {
                    let Ok(mut guard) = st.lock() else { return };
                    let occluded = guard.occluded;
                    let parent_ptr = guard
                        .parent_view
                        .as_ref()
                        .map(RetainedObjC::as_ptr)
                        .unwrap_or(NIL);
                    let pending_vp = guard.pending_viewports.get(&session_id).cloned();
                    if pending_vp.as_ref().is_some_and(|vp| vp.visible)
                        && guard.active_session.is_none()
                    {
                        guard.active_session = Some(session_id.clone());
                    }
                    let is_active = guard.active_session.as_ref() == Some(&session_id);
                    let Some(entry) = guard.entries.get_mut(&session_id) else {
                        return;
                    };
                    if !entry.loaded {
                        return;
                    }
                    unsafe {
                        let _pool = AutoreleasePoolGuard::new();
                        if let Some(mut vp) = pending_vp {
                            if !is_active {
                                vp.visible = false;
                            }
                            apply_viewport_to_entry(entry, &vp, parent_ptr, occluded, true);
                        } else if entry.visible && !occluded && is_active {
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
        let on_did_fail: Arc<dyn Fn(SessionId, usize, String) + Send + Sync> =
            Arc::new(move |session_id, nav_addr, desc| {
                let matches_current = if let Ok(mut g) = fail_state.lock() {
                    if let Some(e) = g.entries.get_mut(&session_id) {
                        if nav_addr != 0 && e.expected_nav != 0 && e.expected_nav != nav_addr {
                            false
                        } else {
                            e.loaded = false;
                            e.pending_url = None;
                            e.expected_nav = 0;
                            true
                        }
                    } else {
                        nav_addr == 0
                    }
                } else {
                    true
                };
                if matches_current {
                    fail_callbacks.on_navigation_failed(session_id, desc);
                }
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
                        let _: () =
                            msg_send![entry.webview.as_ptr(), viewDidChangeBackingProperties];
                    }
                    if let Some(vp) = pending_vps.get(sid) {
                        apply_viewport_to_entry(entry, vp, ptr, occluded, true);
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

                let can_claim_active = pending_vp.as_ref().is_some_and(|vp| vp.visible)
                    && guard
                        .active_session
                        .as_ref()
                        .is_none_or(|cur| cur == &sid);
                if can_claim_active {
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
                let is_active_session = guard.active_session.as_ref() == Some(&sid);

                let tokens = guard.theme_tokens;
                let kind = guard.theme_kind;
                let persisted = guard.persisted_states.get(&sid).cloned();

                let mut invalid_url_err: Option<String> = None;
                if let Some(entry) = guard.entries.get_mut(&sid) {
                    // Skip redundant navigation when the exact same URL is already in-flight or loaded,
                    // while always navigating when an extension replaces a splash panel or updates HTML (?v=N).
                    if !newly_created && entry.pending_url.as_deref() == Some(url.as_str()) {
                        if let Some(mut vp) = pending_vp {
                            if !is_active_session {
                                vp.visible = false;
                            }
                            apply_viewport_to_entry(entry, &vp, parent_ptr, occluded, true);
                        }
                        return;
                    }
                    if !newly_created {
                        apply_webview_appearance(entry.webview.as_ptr(), kind);
                        refresh_user_scripts(
                            entry.webview.as_ptr(),
                            &tokens,
                            kind,
                            persisted.as_deref(),
                        );
                    }
                    entry.loaded = false;
                    if entry.visible {
                        yield_first_responder_to_parent(entry.webview.as_ptr(), parent_ptr);
                        let _: () = msg_send![entry.webview.as_ptr(), setHidden: YES];
                        entry.visible = false;
                    }
                    if let Some(mut vp) = pending_vp {
                        if !is_active_session {
                            vp.visible = false;
                        }
                        apply_viewport_to_entry(entry, &vp, parent_ptr, occluded, false);
                    }
                    entry.pending_url = Some(url.clone());
                    match load_url_into_webview(entry.webview.as_ptr(), &url) {
                        Some(nav_addr) => {
                            entry.expected_nav = nav_addr;
                        }
                        None => {
                            entry.pending_url = None;
                            entry.expected_nav = 0;
                            invalid_url_err = Some(format!("invalid WebView URL: {url}"));
                        }
                    }
                }
                drop(guard);
                if let Some(err_msg) = invalid_url_err {
                    (router.on_did_fail)(sid, 0, err_msg);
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
            // Switching to a Loading/Idle/Error center tab emits visible == false with a valid
            // center viewport rect, whereas background tab close emits a 0x0 rect.
            let is_center_switch = sync.visible || sync.rect.is_valid();
            if is_center_switch {
                for (other_sid, other_vp) in guard.pending_viewports.iter_mut() {
                    if other_sid != &sync.session_id {
                        other_vp.visible = false;
                    }
                }
            }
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

                // Hide previously active webview when switching center tabs (even if the new tab
                // is still Loading/Error with visible == false) or hiding the active session itself,
                // while never disturbing active_session when closing an inactive background tab (0x0 rect).
                let should_hide_prev = prev_active.as_ref().is_some_and(|prev_id| {
                    (is_center_switch && prev_id != &sync.session_id)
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
                    if guard.active_session.as_ref() != Some(&sync.session_id) {
                        guard.had_focus_before_occlude = false;
                    }
                    guard.active_session = Some(sync.session_id.clone());
                } else if guard.active_session.as_ref() == Some(&sync.session_id)
                    || (sync.rect.is_valid()
                        && prev_active.as_ref().is_some_and(|p| p != &sync.session_id))
                {
                    guard.active_session = None;
                    guard.had_focus_before_occlude = false;
                }

                let Some(entry) = guard.entries.get_mut(&sync.session_id) else {
                    return;
                };

                apply_viewport_to_entry(entry, &sync, parent_ptr, occluded, true);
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
            let restore_focus = if occluded {
                false
            } else {
                std::mem::replace(&mut guard.had_focus_before_occlude, false)
            };
            let active = guard.active_session.clone();
            let parent_ptr = guard
                .parent_view
                .as_ref()
                .map(RetainedObjC::as_ptr)
                .unwrap_or(NIL);
            if let Some(sid) = active {
                let pending_vp = guard.pending_viewports.get(&sid).cloned();
                let mut captured_focus = false;
                if let Some(entry) = guard.entries.get_mut(&sid) {
                    unsafe {
                        let _pool = AutoreleasePoolGuard::new();
                        if occluded {
                            captured_focus =
                                webview_owns_first_responder(entry.webview.as_ptr()).1;
                        }
                        if !occluded && let Some(ref vp) = pending_vp {
                            apply_viewport_to_entry(entry, vp, parent_ptr, false, restore_focus);
                        } else {
                            let should_show = entry.loaded
                                && !occluded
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
                            if should_show && restore_focus {
                                focus_webview_if_attached(entry.webview.as_ptr());
                            }
                        }
                    }
                }
                if occluded {
                    guard.had_focus_before_occlude = captured_focus;
                }
            } else if occluded {
                guard.had_focus_before_occlude = false;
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
            let js = build_live_theme_sync_js(&tokens, kind);
            unsafe {
                let _pool = AutoreleasePoolGuard::new();
                let js_ns = ns_string(&js);
                for (sid, entry) in guard.entries.iter() {
                    apply_webview_appearance(entry.webview.as_ptr(), kind);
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
            let parent_ptr = guard
                .parent_view
                .as_ref()
                .map(RetainedObjC::as_ptr)
                .unwrap_or(NIL);
            if let Some(entry) = guard.entries.get_mut(&sid) {
                entry.loaded = false;
                unsafe {
                    let _pool = AutoreleasePoolGuard::new();
                    if entry.visible {
                        yield_first_responder_to_parent(entry.webview.as_ptr(), parent_ptr);
                        let _: () = msg_send![entry.webview.as_ptr(), setHidden: YES];
                        entry.visible = false;
                    }
                    apply_webview_appearance(entry.webview.as_ptr(), kind);
                    refresh_user_scripts(
                        entry.webview.as_ptr(),
                        &tokens,
                        kind,
                        persisted.as_deref(),
                    );
                    let nav: *mut Object = msg_send![entry.webview.as_ptr(), reload];
                    entry.expected_nav = nav as usize;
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
                guard.had_focus_before_occlude = false;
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
            if is_main_thread() {
                unsafe {
                    let _: () = msg_send![entry.webview.as_ptr(), setHidden: YES];
                }
            }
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
        let budget_ms = timeout_ms.max(50);
        let attempt = |force_immediate: bool, wait_ms: u64| -> Option<CapturedWebviewFrame> {
            let state = Arc::clone(&self.state);
            let rx = run_on_main_sync(move || {
                let guard = state.lock().ok()?;
                if guard.occluded {
                    return None;
                }
                let entry = guard.entries.get(guard.active_session.as_ref()?)?;
                let rect = entry.last_rect.filter(|r| entry.visible && r.is_valid())?;
                unsafe {
                    Some(snapshot::start_snapshot_on_main(
                        entry.webview.as_ptr(),
                        rect,
                        force_immediate,
                    ))
                }
            })?;
            if is_main_thread() {
                unsafe { snapshot::wait_snapshot_on_main_runloop(rx, wait_ms) }
            } else {
                rx.recv_timeout(Duration::from_millis(wait_ms.max(50)))
                    .ok()
                    .flatten()
            }
        };

        if budget_ms >= 200 {
            let primary_ms = (budget_ms * 3 / 5).max(80);
            if let Some(frame) = attempt(false, primary_ms) {
                return Some(frame);
            }
            attempt(true, budget_ms.saturating_sub(primary_ms).max(60))
        } else {
            attempt(true, budget_ms)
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
        if window.is_null() || already_focused {
            return;
        }
        // Never steal responder or IME state when the host window is inactive or offscreen.
        let is_key: BOOL = msg_send![window, isKeyWindow];
        if is_key != YES {
            return;
        }
        let ns_app: *mut Object = msg_send![class!(NSApplication), sharedApplication];
        if !ns_app.is_null() {
            let app_active: BOOL = msg_send![ns_app, isActive];
            if app_active != YES {
                return;
            }
        }
        let _: BOOL = msg_send![window, makeFirstResponder: wv];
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

const SUBFRAME_THEME_SYNC_LISTENER_JS: &str = r#"(() => {
  if (window === window.top || window.__aexusSubframeThemeListener) return;
  window.__aexusSubframeThemeListener = true;
  window.addEventListener("message", (ev) => {
    const d = ev && ev.data;
    if (d && d.__aexusSubframeThemeSync === true) {
      ev.stopImmediatePropagation();
      if (typeof window.__aexusApplyTheme === "function") {
        window.__aexusApplyTheme(d.themeKind, d.cssVars);
      }
    }
  }, true);
})();"#;

fn build_live_theme_sync_js(tokens: &ThemeTokens, kind: ThemeKind) -> String {
    let main_js = build_apply_theme_js(tokens, kind);
    let (_, theme_kind_str) = theme_class_and_kind(kind);
    let css_vars = theme_css_vars(tokens, kind);
    let css_vars_json = serde_json::to_string(&css_vars).unwrap_or_else(|_| "{}".to_string());
    let kind_lit =
        serde_json::to_string(theme_kind_str).unwrap_or_else(|_| "\"vscode-dark\"".to_string());
    format!(
        r#"{main_js}(() => {{
  const msg = {{ __aexusSubframeThemeSync: true, themeKind: {kind_lit}, cssVars: {css_vars_json} }};
  const walk = (root) => {{
    if (!root || !root.querySelectorAll) return;
    for (const el of root.querySelectorAll("*")) {{
      if (el.tagName === "IFRAME") {{
        try {{
          if (el.contentWindow) el.contentWindow.postMessage(msg, "*");
        }} catch (_) {{}}
      }}
      if (el.shadowRoot) walk(el.shadowRoot);
    }}
  }};
  walk(document);
}})();"#
    )
}

unsafe fn add_document_start_script(ucc: *mut Object, source: &str, main_frame_only: BOOL) {
    if ucc.is_null() {
        return;
    }
    unsafe {
        let source_ns = ns_string(source);
        let alloc: *mut Object = msg_send![class!(WKUserScript), alloc];
        // WKUserScriptInjectionTimeAtDocumentStart = 0
        let raw: *mut Object = msg_send![
            alloc,
            initWithSource: source_ns.as_ptr()
            injectionTime: 0isize
            forMainFrameOnly: main_frame_only
        ];
        if let Some(script) = RetainedObjC::adopt(raw) {
            let _: () = msg_send![ucc, addUserScript: script.as_ptr()];
        }
    }
}

/// Installs DocumentStart `WKUserScript`s on `ucc`:
/// 1. Main-frame script (`forMainFrameOnly: YES`) with `initial_state_json` so top-level
///    `persistedState` and `acquireVsCodeApi()` hydrate cleanly.
/// 2. All-frames script (`forMainFrameOnly: NO`) with `initial_state_json = None`: instant no-op
///    on the already-bootstrapped main frame, while injecting full `--vscode-*` CSS variables and
///    base theme classes into nested/cross-port `<iframe>` subframes (`#jetski-frame`, `#dsh-frame`)
///    without ever leaking or overwriting top-level `persistedState`.
/// 3. Subframe capture-phase `postMessage` listener (`forMainFrameOnly: NO`) for zero-reload live
///    Dark/Light theme updates across cross-port localhost subframes.
fn build_subframe_style_only_js(tokens: &ThemeTokens, kind: ThemeKind) -> String {
    let (_, theme_kind_str) = theme_class_and_kind(kind);
    let css_vars = theme_css_vars(tokens, kind);
    let css_vars_json = serde_json::to_string(&css_vars).unwrap_or_else(|_| "{}".to_string());
    let kind_lit =
        serde_json::to_string(theme_kind_str).unwrap_or_else(|_| r#""vscode-dark""#.to_string());
    format!(
        r#"(() => {{
  try {{ if (window === window.top) return; }} catch (_) {{}}
  const applySubframeTheme = (themeKind, vars) => {{
    const isLight = themeKind === "vscode-light";
    const cls = isLight ? "vscode-light" : "vscode-dark";
    const root = document.documentElement;
    if (root && vars) {{
      root.style.colorScheme = isLight ? "light" : "dark";
      root.style.removeProperty("--vscode-contrastBorder");
      root.style.removeProperty("--vscode-contrastActiveBorder");
      for (const [k, v] of Object.entries(vars)) {{
        root.style.setProperty(k, v);
      }}
    }}
    const host = document.head || root;
    if (host && !document.getElementById("aexus-subframe-base")) {{
      const st = document.createElement("style");
      st.id = "aexus-subframe-base";
      st.textContent = "@layer vscode-default {{ :where(html){{-webkit-font-smoothing:antialiased;}} :where(a,a:visited){{color:var(--vscode-textLink-foreground);}} :where(a:hover,a:active){{color:var(--vscode-textLink-activeForeground,var(--vscode-textLink-foreground));}} :where(:not(pre)>code){{color:var(--vscode-textPreformat-foreground);background-color:var(--vscode-textPreformat-background);padding:1px 3px;border-radius:4px;}} }}";
      if (host.firstChild) host.insertBefore(st, host.firstChild);
      else host.appendChild(st);
    }}
    const onBody = () => {{
      if (!document.body) return;
      document.body.classList.remove("vscode-dark", "vscode-light", "vscode-high-contrast", "vscode-high-contrast-light");
      document.body.classList.add(cls);
      document.body.dataset.vscodeThemeKind = cls;
    }};
    if (document.body) onBody();
    else document.addEventListener("DOMContentLoaded", onBody, {{ once: true }});
  }};
  window.__aexusApplyTheme = applySubframeTheme;
  applySubframeTheme({kind_lit}, {css_vars_json});
}})();"#
    )
}

unsafe fn install_user_scripts(
    ucc: *mut Object,
    tokens: &ThemeTokens,
    kind: ThemeKind,
    initial_state_json: Option<&str>,
) {
    if ucc.is_null() {
        return;
    }
    unsafe {
        let _: () = msg_send![ucc, removeAllUserScripts];
        let main_bootstrap = build_bootstrap_script(tokens, kind, initial_state_json);
        add_document_start_script(ucc, &main_bootstrap, YES);

        let subframe_style = build_subframe_style_only_js(tokens, kind);
        add_document_start_script(ucc, &subframe_style, NO);
        add_document_start_script(ucc, SUBFRAME_THEME_SYNC_LISTENER_JS, NO);
    }
}

unsafe fn apply_webview_appearance(wv: *mut Object, kind: ThemeKind) {
    if wv.is_null() {
        return;
    }
    unsafe {
        let appearance_name = if matches!(kind, ThemeKind::Light) {
            "NSAppearanceNameAqua"
        } else {
            "NSAppearanceNameDarkAqua"
        };
        let name_ns = ns_string(appearance_name);
        let appearance: *mut Object =
            msg_send![class!(NSAppearance), appearanceNamed: name_ns.as_ptr()];
        if !appearance.is_null() {
            let _: () = msg_send![wv, setAppearance: appearance];
        }
    }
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
        install_user_scripts(ucc, tokens, kind, initial_state_json);
    }
}

unsafe fn resolve_webview_backing_scale(wv: *mut Object, parent_ptr: *mut Object) -> f64 {
    unsafe {
        if !wv.is_null() {
            let win: *mut Object = msg_send![wv, window];
            if !win.is_null() {
                let s: f64 = msg_send![win, backingScaleFactor];
                if s.is_finite() && s >= 1.0 {
                    return s;
                }
            }
        }
        if !parent_ptr.is_null() {
            let win: *mut Object = msg_send![parent_ptr, window];
            if !win.is_null() {
                let s: f64 = msg_send![win, backingScaleFactor];
                if s.is_finite() && s >= 1.0 {
                    return s;
                }
            }
        }
        2.0
    }
}

unsafe fn apply_viewport_to_entry(
    entry: &mut WebviewEntry,
    sync: &WebviewViewportSync,
    parent_ptr: *mut Object,
    occluded: bool,
    focus_on_show: bool,
) {
    let should_show = entry.loaded
        && sync.visible
        && !occluded
        && !parent_ptr.is_null()
        && sync.rect.is_valid();
    let zoom = sync.zoom.clamp(0.5, 3.0);
    let backing_scale = unsafe { resolve_webview_backing_scale(entry.webview.as_ptr(), parent_ptr) };
    let snapped_rect = if sync.rect.is_valid() {
        snap_viewport_rect_to_backing(sync.rect, backing_scale)
    } else {
        sync.rect
    };
    let scale_changed = (entry.last_backing_scale - backing_scale).abs() >= 0.01;
    let pixel_threshold = (0.5 / backing_scale).min(0.25) as f32;
    let bounds_changed = scale_changed
        || entry
            .last_rect
            .map(|prev| snapped_rect.differs_from(&prev, pixel_threshold))
            .unwrap_or(true);
    let zoom_changed = (entry.last_zoom - zoom).abs() >= 0.005;
    let actual_hidden: BOOL = unsafe { msg_send![entry.webview.as_ptr(), isHidden] };
    let visibility_changed = entry.visible != should_show || (actual_hidden == NO) != should_show;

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
            let (x, y, w, h) = gpui_rect_to_appkit_rect_scaled(
                parent_bounds.size.height,
                flipped == YES,
                sync.rect,
                backing_scale,
            );
            let ns_rect = ObjCRect {
                origin: ObjCPoint { x, y },
                size: ObjCSize {
                    width: w,
                    height: h,
                },
            };
            let _: () = msg_send![entry.webview.as_ptr(), setFrame: ns_rect];
            entry.last_rect = Some(snapped_rect);
            entry.last_backing_scale = backing_scale;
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

        if visibility_changed && should_show && focus_on_show {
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
        install_user_scripts(ucc, &guard.theme_tokens, guard.theme_kind, initial_state);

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

        // Synchronize native AppKit NSAppearance so WebKit evaluates @media (prefers-color-scheme)
        // against Aexus Code's active Dark/Light Modern theme rather than macOS global appearance.
        apply_webview_appearance(webview.as_ptr(), guard.theme_kind);

        // Transparent background to prevent white flash during initial paint
        let draws_bg_key = ns_string("drawsBackground");
        let ns_no: *mut Object = msg_send![class!(NSNumber), numberWithBool: NO];
        let _: () = msg_send![webview.as_ptr(), setValue: ns_no forKey: draws_bg_key.as_ptr()];
        let _: () = msg_send![webview.as_ptr(), setAutoresizingMask: 0usize];
        let _: () = msg_send![webview.as_ptr(), setHidden: YES];
        let _: () = msg_send![webview.as_ptr(), setNavigationDelegate: nav_delegate.as_ptr()];

        if let Some(parent) = guard.parent_view.as_ref() {
            let _: () = msg_send![parent.as_ptr(), addSubview: webview.as_ptr()];
            let _: () = msg_send![webview.as_ptr(), viewDidChangeBackingProperties];
        }

        let buffered_early = guard.early_messages.remove(session_id).unwrap_or_default();

        Some(WebviewEntry {
            webview,
            _script_handler: script_handler,
            _nav_delegate: nav_delegate,
            last_rect: None,
            last_backing_scale: 0.0,
            last_zoom: 1.0,
            visible: false,
            loaded: false,
            pending_messages: buffered_early,
            pending_url: None,
            expected_nav: 0,
        })
    }
}

unsafe fn load_url_into_webview(wv: *mut Object, url: &str) -> Option<usize> {
    unsafe {
        let url_ns = ns_string(url);
        let ns_url: *mut Object = msg_send![class!(NSURL), URLWithString: url_ns.as_ptr()];
        if ns_url.is_null() {
            return None;
        }
        let req: *mut Object = msg_send![class!(NSURLRequest), requestWithURL: ns_url];
        if req.is_null() {
            return None;
        }
        let nav: *mut Object = msg_send![wv, loadRequest: req];
        Some(nav as usize)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_theme_sync_js_includes_main_and_subframe_broadcast() {
        let dark_js = build_live_theme_sync_js(&ThemeTokens::dark(), ThemeKind::Dark);
        assert!(dark_js.contains("window.__aexusApplyTheme"));
        assert!(dark_js.contains("__aexusSubframeThemeSync: true"));
        assert!(dark_js.contains("\"vscode-dark\""));
        assert!(dark_js.contains("contentWindow.postMessage"));

        let light_js = build_live_theme_sync_js(&ThemeTokens::light(), ThemeKind::Light);
        assert!(light_js.contains("\"vscode-light\""));
        assert!(SUBFRAME_THEME_SYNC_LISTENER_JS.contains("window === window.top"));
        assert!(SUBFRAME_THEME_SYNC_LISTENER_JS.contains("stopImmediatePropagation"));
    }
}
