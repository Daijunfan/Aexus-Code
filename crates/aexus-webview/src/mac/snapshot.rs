//! Offscreen `WKWebView` RGBA8 snapshot capture for `--visual-harness` compositing.
//!
//! Uses Apple's official `-[WKWebView takeSnapshotWithConfiguration:completionHandler:]`
//! which renders completely offscreen in the WebContent GPU process with ZERO visible
//! windows and ZERO Screen Recording TCC prompts.

use std::ffi::c_void;
use std::ptr;
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};

use block::ConcreteBlock;
use objc::runtime::{Object, YES};
use objc::{class, msg_send, sel, sel_impl};

use crate::mac::objc_classes::{AutoreleasePoolGuard, NIL, ObjCPoint, ObjCRect, ObjCSize};
use crate::types::{CapturedWebviewFrame, WebviewViewportRect};

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGImageGetWidth(image: *const c_void) -> usize;
    fn CGImageGetHeight(image: *const c_void) -> usize;
    fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
    fn CGColorSpaceRelease(space: *mut c_void);
    fn CGBitmapContextCreate(
        data: *mut c_void,
        width: usize,
        height: usize,
        bits_per_component: usize,
        bytes_per_row: usize,
        space: *mut c_void,
        bitmap_info: u32,
    ) -> *mut c_void;
    fn CGContextDrawImage(ctx: *mut c_void, rect: ObjCRect, image: *const c_void);
    fn CGContextRelease(ctx: *mut c_void);
}

// kCGImageAlphaPremultipliedLast (1) | kCGBitmapByteOrder32Big (4 << 12 = 0x4000)
const BITMAP_INFO_RGBA8_PREMUL: u32 = 1 | (4 << 12);

/// Initiates `takeSnapshotWithConfiguration:completionHandler:` on the main thread
/// and returns a channel receiver delivering the RGBA8 pixel buffer.
///
/// # Safety
/// Must be called on the macOS main thread with a valid, retained `WKWebView` pointer.
pub(crate) unsafe fn start_snapshot_on_main(
    wv: *mut Object,
    rect: WebviewViewportRect,
) -> mpsc::Receiver<Option<CapturedWebviewFrame>> {
    let (tx, rx) = mpsc::sync_channel::<Option<CapturedWebviewFrame>>(1);
    if wv.is_null() || !rect.is_valid() {
        let _ = tx.send(None);
        return rx;
    }

    let tx_cell = Mutex::new(Some(tx));
    let capture_rect = rect;

    unsafe {
        let _pool = AutoreleasePoolGuard::new();
        let cfg: *mut Object = msg_send![class!(WKSnapshotConfiguration), new];
        let snap_rect = ObjCRect {
            origin: ObjCPoint { x: 0.0, y: 0.0 },
            size: ObjCSize {
                width: f64::from(rect.width).max(1.0),
                height: f64::from(rect.height).max(1.0),
            },
        };
        let _: () = msg_send![cfg, setRect: snap_rect];
        let snap_w: *mut Object =
            msg_send![class!(NSNumber), numberWithDouble: f64::from(rect.width).max(1.0)];
        let _: () = msg_send![cfg, setSnapshotWidth: snap_w];
        let _: () = msg_send![cfg, setAfterScreenUpdates: YES];

        let handler = ConcreteBlock::new(move |ns_image: *mut Object, ns_error: *mut Object| {
            let result = if !ns_error.is_null() || ns_image.is_null() {
                None
            } else {
                unsafe {
                    let _cb_pool = AutoreleasePoolGuard::new();
                    extract_ns_image_rgba(ns_image, capture_rect)
                }
            };
            if let Ok(mut guard) = tx_cell.lock()
                && let Some(sender) = guard.take()
            {
                let _ = sender.send(result);
            }
        });
        let handler = handler.copy();

        let _: () = msg_send![
            wv,
            takeSnapshotWithConfiguration: cfg
            completionHandler: &*handler
        ];
        let _: () = msg_send![cfg, release];
    }

    rx
}

/// Pumps the macOS main `NSRunLoop` in short slices until `rx` resolves or `timeout_ms` elapses.
///
/// # Safety
/// Must be called on the macOS main thread.
pub(crate) unsafe fn wait_snapshot_on_main_runloop(
    rx: mpsc::Receiver<Option<CapturedWebviewFrame>>,
    timeout_ms: u64,
) -> Option<CapturedWebviewFrame> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(50));
    loop {
        match rx.try_recv() {
            Ok(frame) => return frame,
            Err(mpsc::TryRecvError::Disconnected) => return None,
            Err(mpsc::TryRecvError::Empty) => {}
        }
        if Instant::now() >= deadline {
            return None;
        }
        unsafe {
            let _pool = AutoreleasePoolGuard::new();
            let run_loop: *mut Object = msg_send![class!(NSRunLoop), currentRunLoop];
            let until: *mut Object =
                msg_send![class!(NSDate), dateWithTimeIntervalSinceNow: 0.005f64];
            let _: () = msg_send![run_loop, runUntilDate: until];
        }
    }
}

unsafe fn extract_ns_image_rgba(
    ns_image: *mut Object,
    rect: WebviewViewportRect,
) -> Option<CapturedWebviewFrame> {
    unsafe {
        let cg_img: *const c_void = msg_send![
            ns_image,
            CGImageForProposedRect: ptr::null::<ObjCRect>()
            context: NIL
            hints: NIL
        ];
        if cg_img.is_null() {
            return None;
        }
        let width = CGImageGetWidth(cg_img);
        let height = CGImageGetHeight(cg_img);
        if width == 0 || height == 0 {
            return None;
        }

        let bytes_per_row = width.checked_mul(4)?;
        let total_bytes = bytes_per_row.checked_mul(height)?;
        let mut rgba = vec![0u8; total_bytes];

        let color_space = CGColorSpaceCreateDeviceRGB();
        if color_space.is_null() {
            return None;
        }
        let ctx = CGBitmapContextCreate(
            rgba.as_mut_ptr() as *mut c_void,
            width,
            height,
            8,
            bytes_per_row,
            color_space,
            BITMAP_INFO_RGBA8_PREMUL,
        );
        CGColorSpaceRelease(color_space);
        if ctx.is_null() {
            return None;
        }

        let draw_rect = ObjCRect {
            origin: ObjCPoint { x: 0.0, y: 0.0 },
            size: ObjCSize {
                width: width as f64,
                height: height as f64,
            },
        };
        CGContextDrawImage(ctx, draw_rect, cg_img);
        CGContextRelease(ctx);

        unpremultiply_rgba_in_place(&mut rgba);

        Some(CapturedWebviewFrame {
            width_px: width as u32,
            height_px: height as u32,
            rect,
            rgba,
        })
    }
}

fn unpremultiply_rgba_in_place(rgba: &mut [u8]) {
    for px in rgba.chunks_exact_mut(4) {
        let a = px[3];
        if a > 0 && a < 255 {
            let a_u32 = u32::from(a);
            px[0] = ((u32::from(px[0]) * 255 + a_u32 / 2) / a_u32).min(255) as u8;
            px[1] = ((u32::from(px[1]) * 255 + a_u32 / 2) / a_u32).min(255) as u8;
            px[2] = ((u32::from(px[2]) * 255 + a_u32 / 2) / a_u32).min(255) as u8;
        }
    }
}
