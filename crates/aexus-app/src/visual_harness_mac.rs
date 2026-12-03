//! macOS offscreen 2x Retina Metal capture & hidden window lifecycle for `--visual-harness`.
//!
//! **AGENTS.md INVARIANTS**:
//! - NEVER calls `screencapture`, `CGWindowListCreateImage`, or `ScreenCaptureKit` (zero TCC prompt).
//! - NEVER calls `[NSWindow makeKeyAndOrderFront:]` or `[NSWindow orderFront:]` (zero visible window).
//! - Objective-C hooks are installed lazily ONLY when `--visual-harness` is enabled.

#[path = "visual_harness_mac_input.rs"]
mod input;

use std::ffi::{c_char, c_void};
use std::ptr;
use std::sync::Once;
use std::sync::atomic::{AtomicPtr, AtomicUsize, Ordering};

use foreign_types::ForeignTypeRef;
use gpui::Window;
use metal::{
    DeviceRef, MTLOrigin, MTLPixelFormat, MTLRegion, MTLSize, MTLStorageMode, MTLTextureUsage,
    TextureDescriptor, TextureRef,
};
use objc::runtime::{BOOL, Class, NO, Object, Sel, YES};
use objc::{Encode, Encoding, class, msg_send, sel, sel_impl};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};

use crate::visual_harness::{CapturedFrame, bgra_to_rgba_and_stats};

#[link(name = "AppKit", kind = "framework")]
unsafe extern "C" {}

#[link(name = "QuartzCore", kind = "framework")]
unsafe extern "C" {}

#[link(name = "objc")]
unsafe extern "C" {
    fn class_getInstanceMethod(cls: *const Class, name: Sel) -> *mut c_void;
    fn method_getImplementation(m: *mut c_void) -> *const c_void;
    fn method_getTypeEncoding(m: *mut c_void) -> *const c_char;
    fn method_setImplementation(m: *mut c_void, imp: *const c_void) -> *const c_void;
    fn class_addMethod(
        cls: *mut Class,
        name: Sel,
        imp: *const c_void,
        types: *const c_char,
    ) -> BOOL;
}

pub(super) const NIL: *mut Object = ptr::null_mut();

#[repr(C)]
#[derive(Copy, Clone, Debug)]
pub(super) struct ObjCPoint {
    pub(super) x: f64,
    pub(super) y: f64,
}

unsafe impl Encode for ObjCPoint {
    fn encode() -> Encoding {
        unsafe { Encoding::from_str("{CGPoint=dd}") }
    }
}

#[repr(C)]
#[derive(Copy, Clone, Debug)]
pub(super) struct ObjCSize {
    pub(super) width: f64,
    pub(super) height: f64,
}

unsafe impl Encode for ObjCSize {
    fn encode() -> Encoding {
        unsafe { Encoding::from_str("{CGSize=dd}") }
    }
}

#[repr(C)]
#[derive(Copy, Clone, Debug)]
pub(super) struct ObjCRect {
    pub(super) origin: ObjCPoint,
    pub(super) size: ObjCSize,
}

unsafe impl Encode for ObjCRect {
    fn encode() -> Encoding {
        unsafe { Encoding::from_str("{CGRect={CGPoint=dd}{CGSize=dd}}") }
    }
}

/// RAII wrapper ensuring retained Objective-C objects are always released on drop.
pub(crate) struct RetainedObjC(*mut Object);

impl RetainedObjC {
    unsafe fn adopt(ptr: *mut Object) -> Option<Self> {
        (!ptr.is_null()).then_some(Self(ptr))
    }

    fn as_ptr(&self) -> *mut Object {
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

pub(super) struct AutoreleasePoolGuard(*mut Object);

impl AutoreleasePoolGuard {
    pub(super) unsafe fn new() -> Self {
        let alloc: *mut Object = msg_send![class!(NSAutoreleasePool), alloc];
        let pool: *mut Object = msg_send![alloc, init];
        Self(pool)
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

// --- Surgical Objective-C hooks (installed ONCE, ONLY under `--visual-harness`) ---

static HOOKS_ONCE: Once = Once::new();
static ORIG_NEXT_DRAWABLE: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());
static ARMED_LAYER_PTR: AtomicUsize = AtomicUsize::new(0);
static CAPTURED_TEXTURE_PTR: AtomicUsize = AtomicUsize::new(0);

static ORIG_IS_KEY_WINDOW: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());
static FORCE_KEY_WINDOW_PTR: AtomicUsize = AtomicUsize::new(0);

extern "C" fn hooked_next_drawable(this: *mut Object, sel: Sel) -> *mut Object {
    let orig = ORIG_NEXT_DRAWABLE.load(Ordering::Acquire);
    if orig.is_null() {
        return NIL;
    }
    let orig_fn: unsafe extern "C" fn(*mut Object, Sel) -> *mut Object =
        unsafe { std::mem::transmute(orig) };
    let drawable = unsafe { orig_fn(this, sel) };

    if !drawable.is_null() && ARMED_LAYER_PTR.load(Ordering::Relaxed) == this as usize {
        unsafe {
            let texture: *mut Object = msg_send![drawable, texture];
            if !texture.is_null() {
                let _: *mut Object = msg_send![texture, retain];
                let prev = CAPTURED_TEXTURE_PTR.swap(texture as usize, Ordering::AcqRel);
                if prev != 0 {
                    let _: () = msg_send![prev as *mut Object, release];
                }
            }
        }
    }
    drawable
}

extern "C" fn hooked_is_key_window(this: *mut Object, sel: Sel) -> BOOL {
    if FORCE_KEY_WINDOW_PTR.load(Ordering::Relaxed) == this as usize {
        return YES;
    }
    let orig = ORIG_IS_KEY_WINDOW.load(Ordering::Acquire);
    if orig.is_null() {
        return NO;
    }
    let orig_fn: unsafe extern "C" fn(*mut Object, Sel) -> BOOL =
        unsafe { std::mem::transmute(orig) };
    unsafe { orig_fn(this, sel) }
}

fn install_harness_hooks_once() {
    HOOKS_ONCE.call_once(|| unsafe {
        if let Some(metal_layer_cls) = Class::get("CAMetalLayer") {
            let m = class_getInstanceMethod(metal_layer_cls, sel!(nextDrawable));
            if !m.is_null() {
                let orig = method_getImplementation(m);
                ORIG_NEXT_DRAWABLE.store(orig as *mut c_void, Ordering::Release);
                let _ = method_setImplementation(m, hooked_next_drawable as *const c_void);
            }
        }

        if let (Some(gpui_win_cls), Some(ns_win_cls)) =
            (Class::get("GPUIWindow"), Class::get("NSWindow"))
        {
            let m = class_getInstanceMethod(ns_win_cls, sel!(isKeyWindow));
            if !m.is_null() {
                let orig = method_getImplementation(m);
                let types = method_getTypeEncoding(m);
                ORIG_IS_KEY_WINDOW.store(orig as *mut c_void, Ordering::Release);
                if !types.is_null() {
                    let _ = class_addMethod(
                        gpui_win_cls as *const Class as *mut Class,
                        sel!(isKeyWindow),
                        hooked_is_key_window as *const c_void,
                        types,
                    );
                }
            }
        }
    });
}

/// Main-thread handle to the hidden macOS `GPUIView`, `GPUIWindow`, and `CAMetalLayer`.
pub(crate) struct MacHarnessHandles {
    pub(super) ns_view: *mut Object,
    pub(super) ns_window: *mut Object,
    metal_layer: *mut Object,
    blit_queue: *mut Object,
}

impl Drop for MacHarnessHandles {
    fn drop(&mut self) {
        if !self.blit_queue.is_null() {
            unsafe {
                let _: () = msg_send![self.blit_queue, release];
            }
        }
    }
}

impl MacHarnessHandles {
    /// Extracts native AppKit/Metal handles from a GPUI [`Window`] and enables readback on the
    /// `CAMetalLayer` (`framebufferOnly = NO`) WITHOUT invoking AppKit delegate callbacks that
    /// re-enter GPUI while `cx.update_window(...)` holds the window `RefCell` (`C-6`).
    pub(crate) fn from_window(window: &Window) -> Result<Self, String> {
        install_harness_hooks_once();

        let rwh = HasWindowHandle::window_handle(window)
            .map_err(|e| format!("failed to query GPUI window handle: {e}"))?;
        let ns_view = match rwh.as_raw() {
            RawWindowHandle::AppKit(h) => h.ns_view.as_ptr() as *mut Object,
            other => return Err(format!("expected AppKit window handle, got {other:?}")),
        };
        if ns_view.is_null() {
            return Err("AppKit ns_view pointer is null".to_owned());
        }

        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let ns_window: *mut Object = msg_send![ns_view, window];
            if ns_window.is_null() {
                return Err("GPUIView has no parent NSWindow".to_owned());
            }

            let metal_layer = find_metal_layer(ns_view)
                .ok_or_else(|| "unable to locate CAMetalLayer on GPUIView".to_owned())?;

            let scale = f64::from(window.scale_factor().max(1.0));
            let _: () = msg_send![metal_layer, setFramebufferOnly: NO];
            let _: () = msg_send![metal_layer, setContentsScale: scale];

            let device: *mut Object = msg_send![metal_layer, device];
            if device.is_null() {
                return Err("CAMetalLayer has no MTLDevice".to_owned());
            }
            let blit_queue: *mut Object = msg_send![device, newCommandQueue];
            if blit_queue.is_null() {
                return Err("failed to create Metal blit command queue".to_owned());
            }

            Ok(Self {
                ns_view,
                ns_window,
                metal_layer,
                blit_queue,
            })
        }
    }

    /// Completes AppKit backing-property & hidden key-window activation callbacks cleanly OUTSIDE
    /// any active GPUI `App` / `Window` `RefCell` borrow (`C-6`).
    pub(crate) fn finish_init_outside_borrow(&self, activate_hidden: bool) {
        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let _: () = msg_send![self.ns_view, viewDidChangeBackingProperties];
            if activate_hidden {
                FORCE_KEY_WINDOW_PTR.store(self.ns_window as usize, Ordering::Release);
                let _: () = msg_send![self.ns_window, windowDidBecomeKey: NIL];
                FORCE_KEY_WINDOW_PTR.store(0, Ordering::Release);
            }
        }
    }

    /// Synchronously invokes `-[GPUIView displayLayer:]` on the main thread (must be called
    /// outside any active `AsyncApp::update_window` borrow).
    pub(crate) fn pump_frame(&self) {
        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let _: () = msg_send![self.ns_view, displayLayer: self.metal_layer];
            let _: () = msg_send![class!(CATransaction), flush];
        }
    }

    /// Arms the `CAMetalLayer::nextDrawable` capture hook, pumps a synchronous GPUI Metal
    /// frame via `displayLayer:`, and returns the retained `MTLTexture` rendered by GPUI.
    pub(crate) fn render_and_grab_drawable_texture(&self) -> Option<RetainedObjC> {
        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let _: () = msg_send![self.metal_layer, setFramebufferOnly: NO];
            let prev = CAPTURED_TEXTURE_PTR.swap(0, Ordering::AcqRel);
            if prev != 0 {
                let _: () = msg_send![prev as *mut Object, release];
            }

            ARMED_LAYER_PTR.store(self.metal_layer as usize, Ordering::Release);
            let _: () = msg_send![self.ns_view, displayLayer: self.metal_layer];
            ARMED_LAYER_PTR.store(0, Ordering::Release);
            let _: () = msg_send![class!(CATransaction), flush];

            let raw = CAPTURED_TEXTURE_PTR.swap(0, Ordering::AcqRel) as *mut Object;
            RetainedObjC::adopt(raw)
        }
    }

    /// Blits a captured `CAMetalDrawable` `MTLTexture` into a CPU-readable staging texture,
    /// waits for GPU completion, reads back BGRA8 bytes, and converts to RGBA8.
    pub(crate) fn readback_texture(&self, src: &RetainedObjC) -> Result<CapturedFrame, String> {
        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let src_ref = TextureRef::from_ptr(src.as_ptr() as *mut metal::MTLTexture);
            let width = src_ref.width() as u32;
            let height = src_ref.height() as u32;
            if width == 0 || height == 0 {
                return Err(format!(
                    "captured Metal texture has zero size ({width}x{height})"
                ));
            }

            let device_ptr: *mut Object = msg_send![self.metal_layer, device];
            if device_ptr.is_null() {
                return Err("CAMetalLayer device is null".to_owned());
            }
            let device = DeviceRef::from_ptr(device_ptr as *mut metal::MTLDevice);

            let desc = TextureDescriptor::new();
            desc.set_width(u64::from(width));
            desc.set_height(u64::from(height));
            desc.set_pixel_format(MTLPixelFormat::BGRA8Unorm);
            desc.set_usage(MTLTextureUsage::ShaderRead);
            let unified = device.has_unified_memory();
            desc.set_storage_mode(if unified {
                MTLStorageMode::Shared
            } else {
                MTLStorageMode::Managed
            });

            let staging = device.new_texture(&desc);
            let queue = metal::CommandQueueRef::from_ptr(self.blit_queue as *mut _);
            let cmd_buf = queue.new_command_buffer();
            let blit = cmd_buf.new_blit_command_encoder();
            blit.copy_from_texture(
                src_ref,
                0,
                0,
                MTLOrigin { x: 0, y: 0, z: 0 },
                MTLSize {
                    width: u64::from(width),
                    height: u64::from(height),
                    depth: 1,
                },
                &staging,
                0,
                0,
                MTLOrigin { x: 0, y: 0, z: 0 },
            );
            if !unified {
                blit.synchronize_resource(&staging);
            }
            blit.end_encoding();
            cmd_buf.commit();
            cmd_buf.wait_until_completed();

            let bytes_per_row = (width as usize) * 4;
            let mut bgra = vec![0u8; bytes_per_row * (height as usize)];
            staging.get_bytes(
                bgra.as_mut_ptr() as *mut c_void,
                bytes_per_row as u64,
                MTLRegion::new_2d(0, 0, u64::from(width), u64::from(height)),
                0,
            );

            let (rgba, non_blank_ratio, non_uniform_ratio) = bgra_to_rgba_and_stats(&bgra);
            Ok(CapturedFrame {
                width_px: width,
                height_px: height,
                rgba,
                non_blank_ratio,
                non_uniform_ratio,
                capture_method: "metal_drawable_blit",
            })
        }
    }

    /// Fallback offscreen capture via QuartzCore `CARenderer::rendererWithMTLTexture:options:`.
    pub(crate) fn capture_via_ca_renderer(
        &self,
        logical_w: f32,
        logical_h: f32,
        scale: f32,
    ) -> Result<CapturedFrame, String> {
        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let width = ((logical_w * scale).round() as u32).max(1);
            let height = ((logical_h * scale).round() as u32).max(1);
            let device_ptr: *mut Object = msg_send![self.metal_layer, device];
            if device_ptr.is_null() {
                return Err("CAMetalLayer device is null".to_owned());
            }
            let device = DeviceRef::from_ptr(device_ptr as *mut metal::MTLDevice);

            let desc = TextureDescriptor::new();
            desc.set_width(u64::from(width));
            desc.set_height(u64::from(height));
            desc.set_pixel_format(MTLPixelFormat::BGRA8Unorm);
            desc.set_usage(MTLTextureUsage::RenderTarget | MTLTextureUsage::ShaderRead);
            desc.set_storage_mode(MTLStorageMode::Shared);
            let target = device.new_texture(&desc);

            let Some(ca_renderer_cls) = Class::get("CARenderer") else {
                return Err("CARenderer class unavailable".to_owned());
            };
            let renderer: *mut Object = msg_send![
                ca_renderer_cls,
                rendererWithMTLTexture: target.as_ptr()
                options: NIL
            ];
            if renderer.is_null() {
                return Err("CARenderer::rendererWithMTLTexture returned nil".to_owned());
            }

            let bounds = ObjCRect {
                origin: ObjCPoint { x: 0.0, y: 0.0 },
                size: ObjCSize {
                    width: f64::from(logical_w),
                    height: f64::from(logical_h),
                },
            };
            let _: () = msg_send![renderer, setLayer: self.metal_layer];
            let _: () = msg_send![renderer, setBounds: bounds];
            let _: () =
                msg_send![renderer, beginFrameAtTime: 0.0_f64 timeStamp: ptr::null::<c_void>()];
            let _: () = msg_send![renderer, addUpdateRect: bounds];
            let _: () = msg_send![renderer, render];
            let _: () = msg_send![renderer, endFrame];

            let bytes_per_row = (width as usize) * 4;
            let mut bgra = vec![0u8; bytes_per_row * (height as usize)];
            target.get_bytes(
                bgra.as_mut_ptr() as *mut c_void,
                bytes_per_row as u64,
                MTLRegion::new_2d(0, 0, u64::from(width), u64::from(height)),
                0,
            );

            let (rgba, non_blank_ratio, non_uniform_ratio) = bgra_to_rgba_and_stats(&bgra);
            Ok(CapturedFrame {
                width_px: width,
                height_px: height,
                rgba,
                non_blank_ratio,
                non_uniform_ratio,
                capture_method: "ca_renderer_mtl_texture",
            })
        }
    }

    /// Resizes the hidden `NSWindow` synchronously via `setContentSize:` and refreshes backing metrics.
    pub(crate) fn resize(&self, width: u32, height: u32, scale: f32) {
        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let content_size = ObjCSize {
                width: f64::from(width),
                height: f64::from(height),
            };
            let _: () = msg_send![self.ns_window, setContentSize: content_size];
            let _: () = msg_send![self.ns_view, setFrameSize: content_size];
            let drawable = ObjCSize {
                width: f64::from(width) * f64::from(scale.max(1.0)),
                height: f64::from(height) * f64::from(scale.max(1.0)),
            };
            let _: () = msg_send![self.metal_layer, setDrawableSize: drawable];
            let _: () = msg_send![self.ns_view, viewDidChangeBackingProperties];
        }
    }
}

unsafe fn find_metal_layer(ns_view: *mut Object) -> Option<*mut Object> {
    let metal_cls = Class::get("CAMetalLayer")?;
    let root: *mut Object = msg_send![ns_view, layer];
    if root.is_null() {
        return None;
    }
    let is_metal: BOOL = msg_send![root, isKindOfClass: metal_cls];
    if is_metal == YES {
        return Some(root);
    }
    let sublayers: *mut Object = msg_send![root, sublayers];
    if sublayers.is_null() {
        return None;
    }
    let count: usize = msg_send![sublayers, count];
    for idx in 0..count {
        let sub: *mut Object = msg_send![sublayers, objectAtIndex: idx];
        if !sub.is_null() {
            let ok: BOOL = msg_send![sub, isKindOfClass: metal_cls];
            if ok == YES {
                return Some(sub);
            }
        }
    }
    None
}
