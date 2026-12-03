//! Real-GUI offscreen visual verification harness implementing `aexus_cli::UiHarnessBridge`.
//!
//! Only activated when `--visual-harness` is passed on launch (ZERO runtime overhead in normal
//! desktop sessions). Routes `ui.inspect`, `ui.mouse`, `ui.key`, `ui.resize`, and `ui.screenshot`
//! onto GPUI's main thread without ever displaying a visible window or triggering macOS TCC prompts.

use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use aexus_cli::UiHarnessBridge;
use aexus_contract::{UiInputModifiers, UiInspectSnapshot, UiKeyInput, UiMouseInput};
use aexus_ui::WorkbenchContext;
use aexus_webview::WebviewController;
use gpui::{AnyWindowHandle, App, AppContext, AsyncApp, Keystroke, Modifiers};
#[cfg(not(target_os = "macos"))]
use gpui::{Window, px, size};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

#[path = "visual_harness_codec.rs"]
mod codec;

#[cfg(target_os = "macos")]
#[path = "visual_harness_mac.rs"]
mod mac;

pub(crate) use codec::ParsedKeySpec;
use codec::parse_key_spec;
#[cfg(target_os = "macos")]
use codec::write_rgba_png;
#[cfg(target_os = "macos")]
pub(crate) use codec::{CapturedFrame, bgra_to_rgba_and_stats};

#[cfg(target_os = "macos")]
use mac::MacHarnessHandles;

#[cfg(not(target_os = "macos"))]
struct MacHarnessHandles;

#[cfg(not(target_os = "macos"))]
impl MacHarnessHandles {
    fn from_window(_window: &Window) -> Result<Self, String> {
        Ok(Self)
    }
    fn finish_init_outside_borrow(&self, _activate_hidden: bool) {}
    fn pump_frame(&self) {}
}

enum HarnessRequest {
    Inspect {
        include_bounds: bool,
        reply: oneshot::Sender<Result<UiInspectSnapshot, String>>,
    },
    Mouse {
        input: UiMouseInput,
        reply: oneshot::Sender<Result<Value, String>>,
    },
    Key {
        input: UiKeyInput,
        reply: oneshot::Sender<Result<Value, String>>,
    },
    Resize {
        width: u32,
        height: u32,
        reply: oneshot::Sender<Result<Value, String>>,
    },
    Screenshot {
        path: String,
        settle_ms: u64,
        reply: oneshot::Sender<Result<Value, String>>,
    },
}

/// Thread-safe `UiHarnessBridge` attached to [`aexus_cli::AexusRuntime`] under `--visual-harness`.
pub struct GpuiVisualHarnessBridge {
    tx: mpsc::UnboundedSender<HarnessRequest>,
}

impl GpuiVisualHarnessBridge {
    async fn call<T>(
        &self,
        make_req: impl FnOnce(oneshot::Sender<Result<T, String>>) -> HarnessRequest,
    ) -> Result<T, String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.tx
            .send(make_req(reply_tx))
            .map_err(|_| "visual harness loop is no longer running".to_owned())?;
        reply_rx
            .await
            .map_err(|_| "visual harness dropped reply channel".to_owned())?
    }
}

impl UiHarnessBridge for GpuiVisualHarnessBridge {
    fn inspect(
        &self,
        include_bounds: bool,
    ) -> Pin<Box<dyn Future<Output = Result<UiInspectSnapshot, String>> + Send + '_>> {
        Box::pin(async move {
            self.call(|reply| HarnessRequest::Inspect {
                include_bounds,
                reply,
            })
            .await
        })
    }

    fn mouse(
        &self,
        input: UiMouseInput,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
        Box::pin(async move {
            self.call(|reply| HarnessRequest::Mouse { input, reply })
                .await
        })
    }

    fn key(
        &self,
        input: UiKeyInput,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
        Box::pin(async move {
            self.call(|reply| HarnessRequest::Key { input, reply })
                .await
        })
    }

    fn resize(
        &self,
        width: u32,
        height: u32,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
        Box::pin(async move {
            self.call(|reply| HarnessRequest::Resize {
                width,
                height,
                reply,
            })
            .await
        })
    }

    fn screenshot(
        &self,
        path: String,
        settle_ms: u64,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
        Box::pin(async move {
            self.call(|reply| HarnessRequest::Screenshot {
                path,
                settle_ms,
                reply,
            })
            .await
        })
    }
}

/// Receiver half created before `IpcServer::bind_and_serve` and consumed on GPUI's main thread
/// once the window opens, eliminating any startup race between socket readiness and harness attach.
pub struct VisualHarnessReceiver {
    rx: mpsc::UnboundedReceiver<HarnessRequest>,
}

/// Creates a paired `(UiHarnessBridge, VisualHarnessReceiver)` before binding the IPC socket
/// so early IPC requests queue cleanly until the GPUI window finishes opening.
pub fn create_visual_harness_channel() -> (Arc<dyn UiHarnessBridge>, VisualHarnessReceiver) {
    let (tx, rx) = mpsc::unbounded_channel::<HarnessRequest>();
    (
        Arc::new(GpuiVisualHarnessBridge { tx }),
        VisualHarnessReceiver { rx },
    )
}

/// Initializes native handles for the opened GPUI window and spawns the main-thread harness
/// runner loop consuming `receiver`.
pub fn start_visual_harness(
    cx: &mut App,
    window_handle: AnyWindowHandle,
    ctx: WorkbenchContext,
    webview_controller: WebviewController,
    hidden: bool,
    receiver: VisualHarnessReceiver,
) -> Result<(), String> {
    let handles = cx
        .update_window(window_handle, |_, window, _| {
            MacHarnessHandles::from_window(window)
        })
        .map_err(|e| format!("failed to access window for visual harness: {e}"))??;

    let mut rx = receiver.rx;

    cx.spawn(async move |cx: &mut AsyncApp| {
        // Yield once so startup `app.run` & `update_window` borrows fully unwind, then complete
        // AppKit backing/activation selectors cleanly OUTSIDE any GPUI `RefCell` borrow (`C-6`),
        // followed by pumping the initial frame so hitboxes & `bounds_registry` populate.
        cx.background_executor()
            .timer(Duration::from_millis(30))
            .await;
        handles.finish_init_outside_borrow(hidden);
        pump_dirty_frame(cx, window_handle, &handles);

        while let Some(req) = rx.recv().await {
            match req {
                HarnessRequest::Inspect {
                    include_bounds,
                    reply,
                } => {
                    let res = handle_inspect(cx, window_handle, &handles, &ctx, include_bounds);
                    let _ = reply.send(res);
                }
                HarnessRequest::Mouse { input, reply } => {
                    let res = handle_mouse(cx, window_handle, &handles, input).await;
                    let _ = reply.send(res);
                }
                HarnessRequest::Key { input, reply } => {
                    let res = handle_key(cx, window_handle, &handles, input).await;
                    let _ = reply.send(res);
                }
                HarnessRequest::Resize {
                    width,
                    height,
                    reply,
                } => {
                    let res = handle_resize(cx, window_handle, &handles, &ctx, width, height).await;
                    let _ = reply.send(res);
                }
                HarnessRequest::Screenshot {
                    path,
                    settle_ms,
                    reply,
                } => {
                    let res = handle_screenshot(
                        cx,
                        window_handle,
                        &handles,
                        &webview_controller,
                        &path,
                        settle_ms,
                    )
                    .await;
                    let _ = reply.send(res);
                }
            }
        }
    })
    .detach();

    Ok(())
}

fn pump_dirty_frame(
    cx: &mut AsyncApp,
    window_handle: AnyWindowHandle,
    handles: &MacHarnessHandles,
) {
    let _ = cx.update_window(window_handle, |_, window, _| {
        window.refresh();
    });
    // Must execute outside `update_window` borrow so GPUI's `request_frame_callback` can draw!
    handles.pump_frame();
}

fn handle_inspect(
    cx: &mut AsyncApp,
    window_handle: AnyWindowHandle,
    handles: &MacHarnessHandles,
    ctx: &WorkbenchContext,
    include_bounds: bool,
) -> Result<UiInspectSnapshot, String> {
    if include_bounds {
        // C-18: Clear stale bounds before pumping a fresh frame so hidden/unmounted panels and
        // closed tabs NEVER leak ghost rects into `app inspect --include-bounds`.
        ctx.bounds_registry.clear_bounds();
    }
    pump_dirty_frame(cx, window_handle, handles);
    cx.update_window(window_handle, |_, window, _| {
        let vp = window.viewport_size();
        ctx.report_window_size(f32::from(vp.width), f32::from(vp.height));
        ctx.build_inspect_snapshot(include_bounds)
    })
    .map_err(|e| format!("failed to inspect GPUI window: {e}"))
}

async fn handle_mouse(
    cx: &mut AsyncApp,
    window_handle: AnyWindowHandle,
    handles: &MacHarnessHandles,
    input: UiMouseInput,
) -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    {
        let window_height = cx
            .update_window(window_handle, |_, window, _| {
                f32::from(window.viewport_size().height)
            })
            .map_err(|e| format!("failed to query viewport height: {e}"))?;

        handles.dispatch_mouse_native(&input, window_height)?;

        cx.background_executor()
            .timer(Duration::from_millis(16))
            .await;
        pump_dirty_frame(cx, window_handle, handles);

        Ok(json!({
            "ok": true,
            "kind": input.kind,
            "x": input.x,
            "y": input.y,
            "native_dispatch": true,
        }))
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (cx, window_handle, handles, input);
        Err("synthetic native mouse dispatch is only implemented on macOS".to_owned())
    }
}

async fn handle_key(
    cx: &mut AsyncApp,
    window_handle: AnyWindowHandle,
    handles: &MacHarnessHandles,
    input: UiKeyInput,
) -> Result<Value, String> {
    let direct_text_only = input.text.as_deref().is_some_and(|t| {
        !t.is_empty()
            && (input.key.trim().is_empty()
                || input.key.eq_ignore_ascii_case("text")
                || input.key.eq_ignore_ascii_case("ime")
                || t.chars().count() > 1
                || !t.is_ascii())
    });

    if direct_text_only {
        let text = input.text.as_deref().unwrap_or_default();
        #[cfg(target_os = "macos")]
        handles.insert_text_native(text)?;
        #[cfg(not(target_os = "macos"))]
        {
            for ch in text.chars() {
                let s = ch.to_string();
                let ks = Keystroke {
                    modifiers: Modifiers::default(),
                    key: s.clone(),
                    key_char: Some(s),
                };
                let _ = cx.update_window(window_handle, |_, window, cx| {
                    window.dispatch_keystroke(ks, cx);
                });
            }
        }
    } else {
        let spec = parse_key_spec(&input);
        let is_plain_printable = spec.text_char.is_some()
            && !spec.modifiers.platform
            && !spec.modifiers.control
            && !spec.modifiers.alt
            && spec.base_key.chars().count() == 1;

        #[cfg(target_os = "macos")]
        let is_plain_printable = is_plain_printable && !handles.webview_has_focus();
        if is_plain_printable {
            // `Window::dispatch_keystroke` runs real GPUI `KeyDown` first (capturing PTY stdin
            // and `on_key_down` handlers) and, if propagated, commits text directly through the
            // active `EntityInputHandler` without risking host macOS IME (Pinyin) interference.
            let ks = Keystroke {
                modifiers: to_gpui_modifiers(spec.modifiers),
                key: spec.base_key.clone(),
                key_char: spec.text_char.clone(),
            };
            cx.update_window(window_handle, |_, window, cx| {
                window.dispatch_keystroke(ks, cx);
            })
            .map_err(|e| format!("failed to dispatch printable keystroke: {e}"))?;
        } else {
            #[cfg(target_os = "macos")]
            let handled_natively = handles.dispatch_key_native(&spec)?;
            #[cfg(not(target_os = "macos"))]
            let handled_natively = false;

            if !handled_natively {
                let ks = Keystroke {
                    modifiers: to_gpui_modifiers(spec.modifiers),
                    key: spec.base_key.clone(),
                    key_char: spec.text_char.clone(),
                };
                cx.update_window(window_handle, |_, window, cx| {
                    window.dispatch_keystroke(ks, cx);
                })
                .map_err(|e| format!("failed to dispatch fallback keystroke: {e}"))?;
            }
        }
    }

    cx.background_executor()
        .timer(Duration::from_millis(16))
        .await;
    pump_dirty_frame(cx, window_handle, handles);

    Ok(json!({
        "ok": true,
        "key": input.key,
        "text": input.text,
    }))
}

async fn handle_resize(
    cx: &mut AsyncApp,
    window_handle: AnyWindowHandle,
    handles: &MacHarnessHandles,
    ctx: &WorkbenchContext,
    width: u32,
    height: u32,
) -> Result<Value, String> {
    let w = width.clamp(320, 7680);
    let h = height.clamp(240, 4320);

    let scale = cx
        .update_window(window_handle, |_, window, _| window.scale_factor())
        .map_err(|e| format!("failed to query window scale factor: {e}"))?;

    #[cfg(target_os = "macos")]
    handles.resize(w, h, scale);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = cx.update_window(window_handle, |_, window, _| {
            window.resize(size(px(w as f32), px(h as f32)));
        });
    }

    ctx.report_window_size(w as f32, h as f32);

    // Pump two frames so GPUI layout observers & TerminalCanvas PTY `TIOCSWINSZ` fully reflow.
    cx.background_executor()
        .timer(Duration::from_millis(24))
        .await;
    pump_dirty_frame(cx, window_handle, handles);
    cx.background_executor()
        .timer(Duration::from_millis(24))
        .await;
    pump_dirty_frame(cx, window_handle, handles);

    let (actual_w, actual_h, actual_scale) = cx
        .update_window(window_handle, |_, window, _| {
            let vp = window.viewport_size();
            (
                f32::from(vp.width),
                f32::from(vp.height),
                window.scale_factor(),
            )
        })
        .unwrap_or((w as f32, h as f32, scale));

    Ok(json!({
        "ok": true,
        "width": actual_w.round() as u32,
        "height": actual_h.round() as u32,
        "width_px": (actual_w * actual_scale).round() as u32,
        "height_px": (actual_h * actual_scale).round() as u32,
        "scale_factor": actual_scale,
    }))
}

async fn handle_screenshot(
    cx: &mut AsyncApp,
    window_handle: AnyWindowHandle,
    handles: &MacHarnessHandles,
    webview_controller: &WebviewController,
    path: &str,
    settle_ms: u64,
) -> Result<Value, String> {
    if settle_ms > 0 {
        cx.background_executor()
            .timer(Duration::from_millis(settle_ms.min(5_000)))
            .await;
    }

    // Warm-up frame flushes any deferred GPUI layout/text-shaping work before final capture.
    pump_dirty_frame(cx, window_handle, handles);
    cx.background_executor()
        .timer(Duration::from_millis(16))
        .await;

    #[cfg(target_os = "macos")]
    {
        let (logical_w, logical_h, scale) = cx
            .update_window(window_handle, |_, window, _| {
                window.refresh();
                let vp = window.viewport_size();
                (
                    f32::from(vp.width),
                    f32::from(vp.height),
                    window.scale_factor(),
                )
            })
            .map_err(|e| format!("failed to prepare window for screenshot: {e}"))?;

        let grabbed = handles.render_and_grab_drawable_texture();
        cx.background_executor()
            .timer(Duration::from_millis(25))
            .await;

        let primary = match grabbed {
            Some(ref tex) => {
                let first = handles.readback_texture(tex);
                match first {
                    Ok(f) if f.non_blank_ratio > 0.0 => Ok(f),
                    _ => {
                        cx.background_executor()
                            .timer(Duration::from_millis(45))
                            .await;
                        handles.readback_texture(tex)
                    }
                }
            }
            None => Err("no CAMetalDrawable captured during displayLayer:".to_owned()),
        };

        let mut frame = match primary {
            Ok(f) if f.non_blank_ratio > 0.0 => f,
            Ok(blank) => match handles.capture_via_ca_renderer(logical_w, logical_h, scale) {
                Ok(fb) if fb.non_blank_ratio > blank.non_blank_ratio => fb,
                _ => blank,
            },
            Err(primary_err) => handles
                .capture_via_ca_renderer(logical_w, logical_h, scale)
                .map_err(|fb_err| {
                    format!(
                        "Metal capture failed ({primary_err}); CARenderer fallback failed ({fb_err})"
                    )
                })?,
        };

        let effective_scale = if logical_w > 0.0 && frame.width_px > 0 {
            (frame.width_px as f32 / logical_w).max(1.0)
        } else {
            scale.max(1.0)
        };
        let webview_composited =
            if let Some(wv_frame) = webview_controller.capture_visible_webview_rgba(2500) {
                codec::composite_rgba_over(&mut frame, &wv_frame, effective_scale);
                true
            } else {
                false
            };

        let sha256 = write_rgba_png(
            Path::new(path),
            frame.width_px,
            frame.height_px,
            &frame.rgba,
        )?;

        Ok(json!({
            "path": path,
            "width_px": frame.width_px,
            "height_px": frame.height_px,
            "sha256": sha256,
            "non_blank_ratio": frame.non_blank_ratio,
            "non_uniform_ratio": frame.non_uniform_ratio,
            "capture_method": frame.capture_method,
            "webview_composited": webview_composited,
        }))
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window_handle, handles, webview_controller, Path::new(path));
        Err("offscreen Metal screenshot capture is only implemented on macOS".to_owned())
    }
}

fn to_gpui_modifiers(m: UiInputModifiers) -> Modifiers {
    Modifiers {
        control: m.control,
        alt: m.alt,
        shift: m.shift,
        platform: m.platform,
        function: false,
    }
}
