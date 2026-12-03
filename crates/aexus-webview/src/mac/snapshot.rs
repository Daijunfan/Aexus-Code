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
use objc::runtime::{BOOL, NO, Object, YES};
use objc::{class, msg_send, sel, sel_impl};

use crate::mac::objc_classes::{
    AutoreleasePoolGuard, NIL, ObjCPoint, ObjCRect, ObjCSize, RetainedObjC,
};
use crate::types::{CapturedWebviewFrame, WebviewViewportRect};

#[link(name = "AppKit", kind = "framework")]
unsafe extern "C" {}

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
    fn CGContextSetInterpolationQuality(ctx: *mut c_void, quality: i32);
    fn CGContextDrawImage(ctx: *mut c_void, rect: ObjCRect, image: *const c_void);
    fn CGContextRelease(ctx: *mut c_void);
}

// kCGImageAlphaPremultipliedLast (1) | kCGBitmapByteOrder32Big (4 << 12 = 0x4000)
const BITMAP_INFO_RGBA8_PREMUL: u32 = 1 | (4 << 12);
const CG_INTERPOLATION_NONE: i32 = 1;
const CG_INTERPOLATION_HIGH: i32 = 3;

/// Resolves the physical backing scale factor (`>= 2.0` Retina) for `wv` snapshot capture:
/// queries `[wv window] backingScaleFactor` and `[[NSScreen mainScreen] backingScaleFactor]`,
/// clamping to `.max(2.0)` so `--visual-harness --hidden` offscreen windows (where AppKit can
/// report `backingScaleFactor == 1.0` despite a Retina display) always render crisp 2x pixels.
unsafe fn resolve_snapshot_backing_scale(wv: *mut Object) -> f64 {
    unsafe {
        let mut win_scale = 0.0_f64;
        if !wv.is_null() {
            let win: *mut Object = msg_send![wv, window];
            if !win.is_null() {
                let s: f64 = msg_send![win, backingScaleFactor];
                if s.is_finite() && s > 0.0 {
                    win_scale = s;
                }
            }
        }
        let mut scr_scale = 0.0_f64;
        let main_screen: *mut Object = msg_send![class!(NSScreen), mainScreen];
        if !main_screen.is_null() {
            let s: f64 = msg_send![main_screen, backingScaleFactor];
            if s.is_finite() && s > 0.0 {
                scr_scale = s;
            }
        }
        win_scale.max(scr_scale).max(2.0)
    }
}

/// Returns `true` only when `wv` is attached to an on-screen, non-occluded `NSWindow`.
/// Offscreen / ordered-back / occluded windows must capture with `afterScreenUpdates = NO`
/// so WebKit never stalls waiting for a CoreAnimation display commit or steals focus.
pub(crate) unsafe fn is_webview_window_unoccluded(wv: *mut Object) -> bool {
    if wv.is_null() {
        return false;
    }
    unsafe {
        let win: *mut Object = msg_send![wv, window];
        if win.is_null() {
            return false;
        }
        let vis: BOOL = msg_send![win, isVisible];
        if vis != YES {
            return false;
        }
        // NSWindowOcclusionStateVisible = 1 << 1
        let occ: usize = msg_send![win, occlusionState];
        (occ & (1usize << 1)) != 0
    }
}

/// Initiates `takeSnapshotWithConfiguration:completionHandler:` on the main thread
/// and returns a channel receiver delivering the RGBA8 pixel buffer.
///
/// # Safety
/// Must be called on the macOS main thread with a valid, retained `WKWebView` pointer.
pub(crate) unsafe fn start_snapshot_on_main(
    wv: *mut Object,
    rect: WebviewViewportRect,
    force_immediate: bool,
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
        let scale = resolve_snapshot_backing_scale(wv);
        let logical_w = f64::from(rect.width).max(1.0);
        let logical_h = f64::from(rect.height).max(1.0);
        let target_px_w_f64 = (logical_w * scale).round().max(1.0);
        let target_px_h_f64 = (logical_h * scale).round().max(1.0);
        let target_w_px = target_px_w_f64 as usize;
        let target_h_px = target_px_h_f64 as usize;

        let cfg: *mut Object = msg_send![class!(WKSnapshotConfiguration), new];
        let snap_rect = ObjCRect {
            origin: ObjCPoint { x: 0.0, y: 0.0 },
            size: ObjCSize {
                width: logical_w,
                height: logical_h,
            },
        };
        let _: () = msg_send![cfg, setRect: snap_rect];
        let snap_w: *mut Object =
            msg_send![class!(NSNumber), numberWithDouble: target_px_w_f64];
        let _: () = msg_send![cfg, setSnapshotWidth: snap_w];
        let after_updates: BOOL =
            if !force_immediate && is_webview_window_unoccluded(wv) {
                YES
            } else {
                NO
            };
        let _: () = msg_send![cfg, setAfterScreenUpdates: after_updates];

        let wv_keepalive = RetainedObjC::retain(wv);
        let handler = ConcreteBlock::new(move |ns_image: *mut Object, ns_error: *mut Object| {
            let _keep_wv_alive = &wv_keepalive;
            let result = if !ns_error.is_null() || ns_image.is_null() {
                None
            } else {
                let _cb_pool = AutoreleasePoolGuard::new();
                extract_ns_image_rgba(ns_image, capture_rect, target_w_px, target_h_px)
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
    target_w_px: usize,
    target_h_px: usize,
) -> Option<CapturedWebviewFrame> {
    unsafe {
        let mut proposed = ObjCRect {
            origin: ObjCPoint { x: 0.0, y: 0.0 },
            size: ObjCSize {
                width: target_w_px.max(1) as f64,
                height: target_h_px.max(1) as f64,
            },
        };
        let mut cg_img: *const c_void = msg_send![
            ns_image,
            CGImageForProposedRect: &mut proposed as *mut ObjCRect
            context: NIL
            hints: NIL
        ];
        if cg_img.is_null() {
            cg_img = msg_send![
                ns_image,
                CGImageForProposedRect: ptr::null::<ObjCRect>()
                context: NIL
                hints: NIL
            ];
        }
        if cg_img.is_null() {
            return None;
        }
        let src_width = CGImageGetWidth(cg_img);
        let src_height = CGImageGetHeight(cg_img);
        if src_width == 0 || src_height == 0 {
            return None;
        }

        // Normalize output to exact Retina physical dimensions `(target_w_px, target_h_px)`:
        // - When WebKit rasterized offscreen at 1.0x page scale, `src_width == target_w_px` (1:1 copy).
        // - When WebKit multiplied `snapshotWidth` by a 2.0x page scale (`4x` supersampled),
        //   CoreGraphics `kCGInterpolationHigh` downsamples cleanly to exact 2x Retina pixels so
        //   downstream `composite_rgba_over` performs a crisp 1:1 physical-pixel blit.
        let (width, height) = if target_w_px > 0 && target_h_px > 0 && src_width >= target_w_px {
            (target_w_px, target_h_px)
        } else {
            (src_width, src_height)
        };
        let width_px = u32::try_from(width).ok()?;
        let height_px = u32::try_from(height).ok()?;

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

        let interp = if width == src_width && height == src_height {
            CG_INTERPOLATION_NONE
        } else {
            CG_INTERPOLATION_HIGH
        };
        CGContextSetInterpolationQuality(ctx, interp);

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
            width_px,
            height_px,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unpremultiply_restores_straight_alpha_cleanly() {
        let mut buf = vec![64u8, 32, 16, 128, 200, 100, 50, 255, 0, 0, 0, 0];
        unpremultiply_rgba_in_place(&mut buf);
        assert_eq!(&buf[0..4], &[128, 64, 32, 128]);
        assert_eq!(&buf[4..8], &[200, 100, 50, 255]);
        assert_eq!(&buf[8..12], &[0, 0, 0, 0]);
    }
}
