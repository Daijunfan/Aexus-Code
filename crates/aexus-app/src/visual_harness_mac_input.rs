//! Native AppKit `NSEvent` mouse, keyboard, and `NSTextInputClient::insertText:` dispatch into
//! GPUI's `GPUIView` on macOS, plus complete ANSI US hardware `CGKeyCode` translation.

use std::ffi::c_void;
use std::ptr;
use std::sync::Once;
use std::sync::atomic::{AtomicPtr, Ordering};

use aexus_contract::{UiInputModifiers, UiMouseButton, UiMouseEventKind, UiMouseInput};
use objc::declare::ClassDecl;
use objc::runtime::{BOOL, Class, NO, Object, Sel, YES};
use objc::{Encode, Encoding, class, msg_send, sel, sel_impl};

use super::{AutoreleasePoolGuard, MacHarnessHandles, NIL, ObjCPoint, ObjCRect};
use crate::visual_harness::ParsedKeySpec;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGMainDisplayID() -> u32;
    fn CGDisplayBounds(display: u32) -> ObjCRect;
    fn CGEventCreateMouseEvent(
        source: *const c_void,
        mouse_type: u32,
        mouse_cursor_position: ObjCPoint,
        mouse_button: u32,
    ) -> *mut c_void;
    fn CGEventSetIntegerValueField(event: *mut c_void, field: u32, value: i64);
    fn CGEventSetFlags(event: *mut c_void, flags: u64);
    fn CFRelease(cf: *const c_void);
}

// CoreGraphics CGEventType values (CoreGraphics/CGEventTypes.h)
const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
const K_CG_EVENT_RIGHT_MOUSE_UP: u32 = 4;
const K_CG_EVENT_RIGHT_MOUSE_DRAGGED: u32 = 7;
const K_CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
const K_CG_EVENT_OTHER_MOUSE_UP: u32 = 26;
const K_CG_EVENT_OTHER_MOUSE_DRAGGED: u32 = 27;

// CoreGraphics CGMouseButton values
const K_CG_MOUSE_BUTTON_RIGHT: u32 = 1;
const K_CG_MOUSE_BUTTON_CENTER: u32 = 2;

// CoreGraphics CGEventField values
const K_CG_MOUSE_EVENT_CLICK_STATE: u32 = 1;
const K_CG_MOUSE_EVENT_BUTTON_NUMBER: u32 = 3;

const NS_NOT_FOUND: usize = isize::MAX as usize;

// NSEventType values (AppKit/NSEvent.h)
const NS_EVENT_LEFT_MOUSE_DOWN: usize = 1;
const NS_EVENT_LEFT_MOUSE_UP: usize = 2;
const NS_EVENT_RIGHT_MOUSE_DOWN: usize = 3;
const NS_EVENT_RIGHT_MOUSE_UP: usize = 4;
const NS_EVENT_MOUSE_MOVED: usize = 5;
const NS_EVENT_LEFT_MOUSE_DRAGGED: usize = 6;
const NS_EVENT_RIGHT_MOUSE_DRAGGED: usize = 7;
const NS_EVENT_KEY_DOWN: usize = 10;
const NS_EVENT_KEY_UP: usize = 11;
const NS_EVENT_SCROLL_WHEEL: usize = 22;
const NS_EVENT_OTHER_MOUSE_DOWN: usize = 25;
const NS_EVENT_OTHER_MOUSE_UP: usize = 26;
const NS_EVENT_OTHER_MOUSE_DRAGGED: usize = 27;

// NSEventPhaseChanged = 1 << 2 (maps to GPUI TouchPhase::Moved)
const NS_EVENT_PHASE_CHANGED: usize = 4;

static SCROLL_EVENT_CLASS_ONCE: Once = Once::new();
static SCROLL_EVENT_CLASS: AtomicPtr<Class> = AtomicPtr::new(std::ptr::null_mut());

extern "C" fn scroll_ev_type(_: &Object, _: Sel) -> usize {
    NS_EVENT_SCROLL_WHEEL
}
extern "C" fn scroll_ev_phase(_: &Object, _: Sel) -> usize {
    NS_EVENT_PHASE_CHANGED
}
extern "C" fn scroll_ev_has_precise(_: &Object, _: Sel) -> BOOL {
    YES
}
extern "C" fn scroll_ev_dx(this: &Object, _: Sel) -> f64 {
    unsafe { *this.get_ivar::<f64>("_dx") }
}
extern "C" fn scroll_ev_dy(this: &Object, _: Sel) -> f64 {
    unsafe { *this.get_ivar::<f64>("_dy") }
}
extern "C" fn scroll_ev_location(this: &Object, _: Sel) -> ObjCPoint {
    unsafe {
        ObjCPoint {
            x: *this.get_ivar::<f64>("_x"),
            y: *this.get_ivar::<f64>("_y"),
        }
    }
}
extern "C" fn scroll_ev_modifiers(this: &Object, _: Sel) -> usize {
    unsafe { *this.get_ivar::<usize>("_flags") }
}

fn scroll_event_class() -> *const Class {
    SCROLL_EVENT_CLASS_ONCE.call_once(|| unsafe {
        if let Some(existing) = Class::get("AexusSyntheticScrollEvent") {
            SCROLL_EVENT_CLASS.store(existing as *const Class as *mut Class, Ordering::Release);
            return;
        }
        if let Some(mut decl) = ClassDecl::new("AexusSyntheticScrollEvent", class!(NSObject)) {
            decl.add_ivar::<f64>("_x");
            decl.add_ivar::<f64>("_y");
            decl.add_ivar::<f64>("_dx");
            decl.add_ivar::<f64>("_dy");
            decl.add_ivar::<usize>("_flags");
            decl.add_method(
                sel!(type),
                scroll_ev_type as extern "C" fn(&Object, Sel) -> usize,
            );
            decl.add_method(
                sel!(phase),
                scroll_ev_phase as extern "C" fn(&Object, Sel) -> usize,
            );
            decl.add_method(
                sel!(hasPreciseScrollingDeltas),
                scroll_ev_has_precise as extern "C" fn(&Object, Sel) -> BOOL,
            );
            decl.add_method(
                sel!(scrollingDeltaX),
                scroll_ev_dx as extern "C" fn(&Object, Sel) -> f64,
            );
            decl.add_method(
                sel!(scrollingDeltaY),
                scroll_ev_dy as extern "C" fn(&Object, Sel) -> f64,
            );
            decl.add_method(
                sel!(locationInWindow),
                scroll_ev_location as extern "C" fn(&Object, Sel) -> ObjCPoint,
            );
            decl.add_method(
                sel!(modifierFlags),
                scroll_ev_modifiers as extern "C" fn(&Object, Sel) -> usize,
            );
            let cls = decl.register();
            SCROLL_EVENT_CLASS.store(cls as *const Class as *mut Class, Ordering::Release);
        }
    });
    SCROLL_EVENT_CLASS.load(Ordering::Acquire)
}

// NSEventModifierFlags masks
const NS_MOD_SHIFT: usize = 1 << 17;
const NS_MOD_CONTROL: usize = 1 << 18;
const NS_MOD_ALTERNATE: usize = 1 << 19;
const NS_MOD_COMMAND: usize = 1 << 20;
const NS_MOD_FUNCTION: usize = 1 << 23;

#[repr(C)]
#[derive(Copy, Clone, Debug)]
struct ObjCRange {
    location: usize,
    length: usize,
}

impl ObjCRange {
    const fn invalid() -> Self {
        Self {
            location: NS_NOT_FOUND,
            length: 0,
        }
    }
}

unsafe impl Encode for ObjCRange {
    fn encode() -> Encoding {
        unsafe { Encoding::from_str("{NSRange=QQ}") }
    }
}

impl MacHarnessHandles {
    unsafe fn webview_ancestor(&self, mut view: *mut Object) -> Option<*mut Object> {
        unsafe {
            let class = Class::get("WKWebView")?;
            if view.is_null() {
                return None;
            }
            let is_view: BOOL = msg_send![view, isKindOfClass: class!(NSView)];
            if is_view == NO {
                return None;
            }
            while !view.is_null() && view != self.ns_view {
                let is_webview: BOOL = msg_send![view, isKindOfClass: class];
                if is_webview == YES {
                    let hidden: BOOL = msg_send![view, isHiddenOrHasHiddenAncestor];
                    return (hidden == NO).then_some(view);
                }
                view = msg_send![view, superview];
            }
            None
        }
    }

    pub(crate) fn webview_has_focus(&self) -> bool {
        unsafe {
            let responder = msg_send![self.ns_window, firstResponder];
            self.webview_ancestor(responder).is_some()
        }
    }

    /// Dispatches a real AppKit `NSEvent` (or synthetic window-local scroll wheel event) directly
    /// into `GPUIView` for every mouse kind (`Move`, `Down`, `Up`, `Drag`, `Scroll`).
    pub(crate) fn dispatch_mouse_native(
        &self,
        input: &UiMouseInput,
        window_height: f32,
    ) -> Result<(), String> {
        if input.kind == UiMouseEventKind::Scroll {
            return self.dispatch_scroll_native(input, window_height);
        }

        let button = input.button.unwrap_or(UiMouseButton::Left);
        let event_type = match (input.kind, button) {
            (UiMouseEventKind::Move, _) => NS_EVENT_MOUSE_MOVED,
            (UiMouseEventKind::Down, UiMouseButton::Left) => NS_EVENT_LEFT_MOUSE_DOWN,
            (UiMouseEventKind::Up, UiMouseButton::Left) => NS_EVENT_LEFT_MOUSE_UP,
            (UiMouseEventKind::Down, UiMouseButton::Right) => NS_EVENT_RIGHT_MOUSE_DOWN,
            (UiMouseEventKind::Up, UiMouseButton::Right) => NS_EVENT_RIGHT_MOUSE_UP,
            (UiMouseEventKind::Down, UiMouseButton::Middle) => NS_EVENT_OTHER_MOUSE_DOWN,
            (UiMouseEventKind::Up, UiMouseButton::Middle) => NS_EVENT_OTHER_MOUSE_UP,
            (UiMouseEventKind::Drag, UiMouseButton::Left) => NS_EVENT_LEFT_MOUSE_DRAGGED,
            (UiMouseEventKind::Drag, UiMouseButton::Right) => NS_EVENT_RIGHT_MOUSE_DRAGGED,
            (UiMouseEventKind::Drag, UiMouseButton::Middle) => NS_EVENT_OTHER_MOUSE_DRAGGED,
            (UiMouseEventKind::Scroll, _) => unreachable!(),
        };

        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let location = ObjCPoint {
                x: f64::from(input.x),
                y: f64::from(window_height - input.y),
            };
            let flags = modifiers_to_ns_flags(input.modifiers, false);
            let click_count = isize::from(input.click_count.unwrap_or(1).max(1));
            let parent: *mut Object = msg_send![self.ns_view, superview];
            let location_in_parent: ObjCPoint = msg_send![parent, convertPoint: location fromView: NIL];
            let hit: *mut Object = msg_send![self.ns_view, hitTest: location_in_parent];
            let target = if self.webview_ancestor(hit).is_some() {
                hit
            } else {
                self.ns_view
            };
            if input.kind == UiMouseEventKind::Down && button == UiMouseButton::Left {
                let _: BOOL = msg_send![self.ns_window, makeFirstResponder: target];
            }

            // C-6: `+[NSEvent mouseEventWithType:...]` always produces `buttonNumber() == 0`,
            // which GPUI maps to `MouseButton::Left` regardless of `NSEventType`. Synthesize
            // Right (`buttonNumber == 1`) and Middle (`buttonNumber == 2`) events through
            // `CGEventCreateMouseEvent` + `+[NSEvent eventWithCGEvent:]` so GPUI dispatches
            // genuine `MouseButton::Right` and `MouseButton::Middle` events!
            let ev: *mut Object = match (input.kind, button) {
                (UiMouseEventKind::Down, UiMouseButton::Right) => create_cg_backed_mouse_nsevent(
                    K_CG_EVENT_RIGHT_MOUSE_DOWN,
                    K_CG_MOUSE_BUTTON_RIGHT,
                    location,
                    flags,
                    click_count,
                )?,
                (UiMouseEventKind::Up, UiMouseButton::Right) => create_cg_backed_mouse_nsevent(
                    K_CG_EVENT_RIGHT_MOUSE_UP,
                    K_CG_MOUSE_BUTTON_RIGHT,
                    location,
                    flags,
                    click_count,
                )?,
                (UiMouseEventKind::Drag, UiMouseButton::Right) => create_cg_backed_mouse_nsevent(
                    K_CG_EVENT_RIGHT_MOUSE_DRAGGED,
                    K_CG_MOUSE_BUTTON_RIGHT,
                    location,
                    flags,
                    click_count,
                )?,
                (UiMouseEventKind::Down, UiMouseButton::Middle) => create_cg_backed_mouse_nsevent(
                    K_CG_EVENT_OTHER_MOUSE_DOWN,
                    K_CG_MOUSE_BUTTON_CENTER,
                    location,
                    flags,
                    click_count,
                )?,
                (UiMouseEventKind::Up, UiMouseButton::Middle) => create_cg_backed_mouse_nsevent(
                    K_CG_EVENT_OTHER_MOUSE_UP,
                    K_CG_MOUSE_BUTTON_CENTER,
                    location,
                    flags,
                    click_count,
                )?,
                (UiMouseEventKind::Drag, UiMouseButton::Middle) => create_cg_backed_mouse_nsevent(
                    K_CG_EVENT_OTHER_MOUSE_DRAGGED,
                    K_CG_MOUSE_BUTTON_CENTER,
                    location,
                    flags,
                    click_count,
                )?,
                _ => {
                    let window_num: isize = msg_send![self.ns_window, windowNumber];
                    let pressure: f32 = match input.kind {
                        UiMouseEventKind::Down | UiMouseEventKind::Drag => 1.0,
                        _ => 0.0,
                    };
                    let raw_ev: *mut Object = msg_send![
                        class!(NSEvent),
                        mouseEventWithType: event_type
                        location: location
                        modifierFlags: flags
                        timestamp: 0.0_f64
                        windowNumber: window_num
                        context: NIL
                        eventNumber: 0_isize
                        clickCount: click_count
                        pressure: pressure
                    ];
                    if raw_ev.is_null() {
                        return Err("NSEvent::mouseEventWithType returned nil".to_owned());
                    }
                    raw_ev
                }
            };

            match (input.kind, button) {
                (UiMouseEventKind::Move, _) => {
                    let _: () = msg_send![target, mouseMoved: ev];
                }
                (UiMouseEventKind::Down, UiMouseButton::Left) => {
                    let _: () = msg_send![target, mouseDown: ev];
                }
                (UiMouseEventKind::Up, UiMouseButton::Left) => {
                    let _: () = msg_send![target, mouseUp: ev];
                }
                (UiMouseEventKind::Down, UiMouseButton::Right) => {
                    let _: () = msg_send![self.ns_view, rightMouseDown: ev];
                }
                (UiMouseEventKind::Up, UiMouseButton::Right) => {
                    let _: () = msg_send![self.ns_view, rightMouseUp: ev];
                }
                (UiMouseEventKind::Down, UiMouseButton::Middle) => {
                    let _: () = msg_send![self.ns_view, otherMouseDown: ev];
                }
                (UiMouseEventKind::Up, UiMouseButton::Middle) => {
                    let _: () = msg_send![self.ns_view, otherMouseUp: ev];
                }
                (UiMouseEventKind::Drag, _) => {
                    let _: () = msg_send![self.ns_view, mouseDragged: ev];
                }
                (UiMouseEventKind::Scroll, _) => unreachable!(),
            }
            Ok(())
        }
    }

    fn dispatch_scroll_native(
        &self,
        input: &UiMouseInput,
        window_height: f32,
    ) -> Result<(), String> {
        let cls = scroll_event_class();
        if cls.is_null() {
            return Err("failed to register AexusSyntheticScrollEvent class".to_owned());
        }
        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let ev: *mut Object = msg_send![cls, alloc];
            let ev: *mut Object = msg_send![ev, init];
            if ev.is_null() {
                return Err("failed to allocate AexusSyntheticScrollEvent".to_owned());
            }
            (*ev).set_ivar::<f64>("_x", f64::from(input.x));
            (*ev).set_ivar::<f64>("_y", f64::from(window_height - input.y));
            (*ev).set_ivar::<f64>("_dx", f64::from(input.dx.unwrap_or(0.0)));
            (*ev).set_ivar::<f64>("_dy", f64::from(input.dy.unwrap_or(0.0)));
            (*ev).set_ivar::<usize>("_flags", modifiers_to_ns_flags(input.modifiers, false));

            let _: () = msg_send![self.ns_view, scrollWheel: ev];
            let _: () = msg_send![ev, release];
            Ok(())
        }
    }

    /// Dispatches real UTF-8 / CJK text directly through `GPUIView`'s `NSTextInputClient`
    /// (`-[GPUIView insertText:replacementRange:]`).
    pub(crate) fn insert_text_native(&self, text: &str) -> Result<(), String> {
        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let ns_str = create_ns_string(text)?;
            let responder: *mut Object = msg_send![self.ns_window, firstResponder];
            let target = if self.webview_ancestor(responder).is_some() {
                responder
            } else {
                self.ns_view
            };
            let _: () = msg_send![
                target,
                insertText: ns_str
                replacementRange: ObjCRange::invalid()
            ];
            let _: () = msg_send![ns_str, release];
            Ok(())
        }
    }

    /// Dispatches a real AppKit key `NSEvent` (`performKeyEquivalent:` / `keyDown:` + `keyUp:`)
    /// into `GPUIView` using the exact macOS hardware `CGKeyCode`.
    pub(crate) fn dispatch_key_native(&self, spec: &ParsedKeySpec) -> Result<bool, String> {
        let Some((keycode, chars, unmod_chars, extra_shift, is_fn_key)) =
            macos_keycode_for_name(&spec.base_key)
        else {
            return Ok(false);
        };

        let mut mods = spec.modifiers;
        if extra_shift {
            mods.shift = true;
        }
        let flags = modifiers_to_ns_flags(mods, is_fn_key);

        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let window_num: isize = msg_send![self.ns_window, windowNumber];
            let ns_chars = create_ns_string(chars)?;
            let ns_unmod = create_ns_string(unmod_chars)?;
            let responder: *mut Object = msg_send![self.ns_window, firstResponder];
            let webview = self.webview_ancestor(responder);
            let target = if webview.is_some() { responder } else { self.ns_view };

            let key_down: *mut Object = msg_send![
                class!(NSEvent),
                keyEventWithType: NS_EVENT_KEY_DOWN
                location: ObjCPoint { x: 0.0, y: 0.0 }
                modifierFlags: flags
                timestamp: 0.0_f64
                windowNumber: window_num
                context: NIL
                characters: ns_chars
                charactersIgnoringModifiers: ns_unmod
                isARepeat: NO
                keyCode: keycode
            ];

            if !key_down.is_null() {
                let mut handled = NO;
                if mods.platform {
                    handled = msg_send![webview.unwrap_or(self.ns_view), performKeyEquivalent: key_down];
                }
                if handled == NO {
                    let _: () = msg_send![target, keyDown: key_down];
                }
            }

            let key_up: *mut Object = msg_send![
                class!(NSEvent),
                keyEventWithType: NS_EVENT_KEY_UP
                location: ObjCPoint { x: 0.0, y: 0.0 }
                modifierFlags: flags
                timestamp: 0.0_f64
                windowNumber: window_num
                context: NIL
                characters: ns_chars
                charactersIgnoringModifiers: ns_unmod
                isARepeat: NO
                keyCode: keycode
            ];
            if !key_up.is_null() {
                let _: () = msg_send![target, keyUp: key_up];
            }

            let _: () = msg_send![ns_chars, release];
            let _: () = msg_send![ns_unmod, release];
            Ok(true)
        }
    }
}

unsafe fn main_display_height_points() -> f64 {
    unsafe {
        let bounds = CGDisplayBounds(CGMainDisplayID());
        if bounds.size.height > 0.0 {
            return bounds.size.height;
        }
        let screens: *mut Object = msg_send![class!(NSScreen), screens];
        if !screens.is_null() {
            let count: usize = msg_send![screens, count];
            if count > 0 {
                let primary: *mut Object = msg_send![screens, objectAtIndex: 0_usize];
                if !primary.is_null() {
                    let frame: ObjCRect = msg_send![primary, frame];
                    if frame.size.height > 0.0 {
                        return frame.size.height;
                    }
                }
            }
        }
        0.0
    }
}

/// Synthesizes an autoreleased `NSEvent` from a `CGEvent` so `buttonNumber` (`1` = Right,
/// `2` = Middle), `clickCount`, `modifierFlags`, and Cocoa `locationInWindow` match real hardware
/// mouse events in GPUI (`C-6`).
unsafe fn create_cg_backed_mouse_nsevent(
    cg_event_type: u32,
    cg_button: u32,
    cocoa_location: ObjCPoint,
    flags: usize,
    click_count: isize,
) -> Result<*mut Object, String> {
    unsafe {
        let screen_h = main_display_height_points();
        let cg_location = ObjCPoint {
            x: cocoa_location.x,
            y: screen_h - cocoa_location.y,
        };
        let cg_ev = CGEventCreateMouseEvent(ptr::null(), cg_event_type, cg_location, cg_button);
        if cg_ev.is_null() {
            return Err("CGEventCreateMouseEvent returned null".to_owned());
        }
        CGEventSetIntegerValueField(cg_ev, K_CG_MOUSE_EVENT_BUTTON_NUMBER, i64::from(cg_button));
        CGEventSetIntegerValueField(cg_ev, K_CG_MOUSE_EVENT_CLICK_STATE, click_count as i64);
        CGEventSetFlags(cg_ev, flags as u64);

        let ns_ev: *mut Object = msg_send![class!(NSEvent), eventWithCGEvent: cg_ev];
        CFRelease(cg_ev);
        if ns_ev.is_null() {
            return Err("NSEvent::eventWithCGEvent returned nil".to_owned());
        }
        Ok(ns_ev)
    }
}

unsafe fn create_ns_string(s: &str) -> Result<*mut Object, String> {
    let alloc: *mut Object = msg_send![class!(NSString), alloc];
    let ns_str: *mut Object = msg_send![
        alloc,
        initWithBytes: s.as_ptr() as *const c_void
        length: s.len()
        encoding: 4_usize // NSUTF8StringEncoding
    ];
    if ns_str.is_null() {
        Err("failed to allocate NSString".to_owned())
    } else {
        Ok(ns_str)
    }
}

fn modifiers_to_ns_flags(mods: UiInputModifiers, is_fn_key: bool) -> usize {
    let mut flags = 0usize;
    if mods.shift {
        flags |= NS_MOD_SHIFT;
    }
    if mods.control {
        flags |= NS_MOD_CONTROL;
    }
    if mods.alt {
        flags |= NS_MOD_ALTERNATE;
    }
    if mods.platform {
        flags |= NS_MOD_COMMAND;
    }
    if is_fn_key {
        flags |= NS_MOD_FUNCTION;
    }
    flags
}

/// Maps normalized key names to `(CGKeyCode, characters, chars_ignoring_modifiers, implied_shift, is_fn_key)`.
fn macos_keycode_for_name(key: &str) -> Option<(u16, &'static str, &'static str, bool, bool)> {
    let entry = match key {
        // Letters (US ANSI kVK_ANSI_*)
        "a" => (0, "a", "a", false, false),
        "s" => (1, "s", "s", false, false),
        "d" => (2, "d", "d", false, false),
        "f" => (3, "f", "f", false, false),
        "h" => (4, "h", "h", false, false),
        "g" => (5, "g", "g", false, false),
        "z" => (6, "z", "z", false, false),
        "x" => (7, "x", "x", false, false),
        "c" => (8, "c", "c", false, false),
        "v" => (9, "v", "v", false, false),
        "b" => (11, "b", "b", false, false),
        "q" => (12, "q", "q", false, false),
        "w" => (13, "w", "w", false, false),
        "e" => (14, "e", "e", false, false),
        "r" => (15, "r", "r", false, false),
        "y" => (16, "y", "y", false, false),
        "t" => (17, "t", "t", false, false),
        "o" => (31, "o", "o", false, false),
        "u" => (32, "u", "u", false, false),
        "i" => (34, "i", "i", false, false),
        "p" => (35, "p", "p", false, false),
        "l" => (37, "l", "l", false, false),
        "j" => (38, "j", "j", false, false),
        "k" => (40, "k", "k", false, false),
        "n" => (45, "n", "n", false, false),
        "m" => (46, "m", "m", false, false),
        // Digits & shifted symbols
        "1" => (18, "1", "1", false, false),
        "!" => (18, "!", "1", true, false),
        "2" => (19, "2", "2", false, false),
        "@" => (19, "@", "2", true, false),
        "3" => (20, "3", "3", false, false),
        "#" => (20, "#", "3", true, false),
        "4" => (21, "4", "4", false, false),
        "$" => (21, "$", "4", true, false),
        "5" => (23, "5", "5", false, false),
        "%" => (23, "%", "5", true, false),
        "6" => (22, "6", "6", false, false),
        "^" => (22, "^", "6", true, false),
        "7" => (26, "7", "7", false, false),
        "&" => (26, "&", "7", true, false),
        "8" => (28, "8", "8", false, false),
        "*" => (28, "*", "8", true, false),
        "9" => (25, "9", "9", false, false),
        "(" => (25, "(", "9", true, false),
        "0" => (29, "0", "0", false, false),
        ")" => (29, ")", "0", true, false),
        // Punctuation
        "=" => (24, "=", "=", false, false),
        "+" => (24, "+", "=", true, false),
        "-" => (27, "-", "-", false, false),
        "_" => (27, "_", "-", true, false),
        "]" => (30, "]", "]", false, false),
        "}" => (30, "}", "]", true, false),
        "[" => (33, "[", "[", false, false),
        "{" => (33, "{", "[", true, false),
        "'" => (39, "'", "'", false, false),
        "\"" => (39, "\"", "'", true, false),
        ";" => (41, ";", ";", false, false),
        ":" => (41, ":", ";", true, false),
        "\\" => (42, "\\", "\\", false, false),
        "|" => (42, "|", "\\", true, false),
        "," => (43, ",", ",", false, false),
        "<" => (43, "<", ",", true, false),
        "/" => (44, "/", "/", false, false),
        "?" => (44, "?", "/", true, false),
        "." => (47, ".", ".", false, false),
        ">" => (47, ">", ".", true, false),
        "`" => (50, "`", "`", false, false),
        "~" => (50, "~", "`", true, false),
        // Named control & navigation keys
        "enter" | "return" => (36, "\r", "\r", false, false),
        "tab" => (48, "\t", "\t", false, false),
        "space" | " " => (49, " ", " ", false, false),
        "backspace" => (51, "\x7f", "\x7f", false, false),
        "escape" | "esc" => (53, "\x1b", "\x1b", false, false),
        "home" => (115, "\u{f729}", "\u{f729}", false, true),
        "pageup" => (116, "\u{f72c}", "\u{f72c}", false, true),
        "delete" | "forwarddelete" => (117, "\u{f728}", "\u{f728}", false, true),
        "end" => (119, "\u{f72b}", "\u{f72b}", false, true),
        "pagedown" => (121, "\u{f72d}", "\u{f72d}", false, true),
        "left" => (123, "\u{f702}", "\u{f702}", false, true),
        "right" => (124, "\u{f703}", "\u{f703}", false, true),
        "down" => (125, "\u{f701}", "\u{f701}", false, true),
        "up" => (126, "\u{f700}", "\u{f700}", false, true),
        // Function keys
        "f1" => (122, "\u{f704}", "\u{f704}", false, true),
        "f2" => (120, "\u{f705}", "\u{f705}", false, true),
        "f3" => (99, "\u{f706}", "\u{f706}", false, true),
        "f4" => (118, "\u{f707}", "\u{f707}", false, true),
        "f5" => (96, "\u{f708}", "\u{f708}", false, true),
        "f6" => (97, "\u{f709}", "\u{f709}", false, true),
        "f7" => (98, "\u{f70a}", "\u{f70a}", false, true),
        "f8" => (100, "\u{f70b}", "\u{f70b}", false, true),
        "f9" => (101, "\u{f70c}", "\u{f70c}", false, true),
        "f10" => (109, "\u{f70d}", "\u{f70d}", false, true),
        "f11" => (103, "\u{f70e}", "\u{f70e}", false, true),
        "f12" => (111, "\u{f70f}", "\u{f70f}", false, true),
        _ => return None,
    };
    Some(entry)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cg_backed_mouse_events_preserve_right_and_middle_button_numbers_and_location() {
        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let cocoa_loc = ObjCPoint { x: 245.5, y: 612.25 };
            let mods = modifiers_to_ns_flags(
                UiInputModifiers {
                    shift: true,
                    control: false,
                    alt: false,
                    platform: true,
                },
                false,
            );

            for (cg_type, cg_btn, expected_ns_type, expected_btn) in [
                (K_CG_EVENT_RIGHT_MOUSE_DOWN, K_CG_MOUSE_BUTTON_RIGHT, NS_EVENT_RIGHT_MOUSE_DOWN, 1_isize),
                (K_CG_EVENT_RIGHT_MOUSE_UP, K_CG_MOUSE_BUTTON_RIGHT, NS_EVENT_RIGHT_MOUSE_UP, 1_isize),
                (K_CG_EVENT_RIGHT_MOUSE_DRAGGED, K_CG_MOUSE_BUTTON_RIGHT, NS_EVENT_RIGHT_MOUSE_DRAGGED, 1_isize),
                (K_CG_EVENT_OTHER_MOUSE_DOWN, K_CG_MOUSE_BUTTON_CENTER, NS_EVENT_OTHER_MOUSE_DOWN, 2_isize),
                (K_CG_EVENT_OTHER_MOUSE_UP, K_CG_MOUSE_BUTTON_CENTER, NS_EVENT_OTHER_MOUSE_UP, 2_isize),
                (K_CG_EVENT_OTHER_MOUSE_DRAGGED, K_CG_MOUSE_BUTTON_CENTER, NS_EVENT_OTHER_MOUSE_DRAGGED, 2_isize),
            ] {
                let ev = create_cg_backed_mouse_nsevent(cg_type, cg_btn, cocoa_loc, mods, 1)
                    .expect("CG-backed NSEvent must succeed");
                let ev_type: usize = msg_send![ev, type];
                let btn_num: isize = msg_send![ev, buttonNumber];
                let loc: ObjCPoint = msg_send![ev, locationInWindow];
                let clicks: isize = msg_send![ev, clickCount];
                let ev_flags: usize = msg_send![ev, modifierFlags];

                assert_eq!(ev_type, expected_ns_type);
                assert_eq!(btn_num, expected_btn);
                assert_eq!(clicks, 1);
                assert_eq!(ev_flags & mods, mods);
                assert!(
                    (loc.x - cocoa_loc.x).abs() < 0.5 && (loc.y - cocoa_loc.y).abs() < 0.5,
                    "locationInWindow mismatch: got ({}, {}), expected ({}, {})",
                    loc.x,
                    loc.y,
                    cocoa_loc.x,
                    cocoa_loc.y
                );
            }
        }
    }
}
