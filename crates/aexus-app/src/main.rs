//! Aexus Code desktop application entry point (GPUI 0.2.2 + live Tokio IPC runtime).
//!
//! Modular layout:
//! - [`launch`]: CLI flag parsing (`--hidden`, `--no-activate`, `--visual-harness`, `--socket`,
//!   `--db`, `--workspace`, positional `file:line:col`), `aexus-code://` URL decoding, and macOS
//!   Accessory activation policy.
//! - [`menus`]: Native macOS & cross-platform application menus.
//! - [`bridge`]: `AexusRuntime` <-> `WorkbenchContext` factory & `RuntimeUiEvent` forwarder.
//! - [`visual_harness`]: Zero-window, zero-TCC-prompt offscreen 2x Retina Metal capture &
//!   real `GPUIView` synthetic input bridge (`--visual-harness` only).

mod bridge;
mod launch;
mod menus;
mod visual_harness;
mod webview_adapter;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use aexus_cli::{AexusRuntime, IpcServer, IpcServerHandle};
use aexus_contract::{IpcCommand, ResourceId, default_ipc_socket_path};
use aexus_ui::assets::AexusAssets;
use aexus_ui::{AexusWorkbench, QuitApp, UiRefreshEvent, WorkbenchContext, register_keybindings};
use aexus_webview::WebviewController;
use anyhow::{Context as _, Result};
use gpui::prelude::*;
use gpui::{
    AnyWindowHandle, App, Application, AsyncApp, TitlebarOptions, WindowBounds, WindowOptions,
    point, px, size,
};
use tokio::sync::broadcast;
use tracing_subscriber::EnvFilter;

#[cfg(target_os = "macos")]
fn match_window_appearance(window: &gpui::Window, theme: aexus_contract::ThemeKind) {
    use std::ffi::c_void;

    use objc::runtime::Object;
    use objc::{class, msg_send, sel, sel_impl};

    unsafe extern "C" {
        static _dispatch_main_q: c_void;
        fn dispatch_async_f(queue: *mut c_void, context: *mut c_void, work: extern "C" fn(*mut c_void));
    }

    extern "C" fn apply_appearance(context: *mut c_void) {
        unsafe {
            let (native_window, theme) = *Box::from_raw(context.cast::<(*mut Object, aexus_contract::ThemeKind)>());
            let name = match theme {
                aexus_contract::ThemeKind::Dark => c"NSAppearanceNameDarkAqua",
                aexus_contract::ThemeKind::Light => c"NSAppearanceNameAqua",
            };
            let name: *mut Object = msg_send![class!(NSString), stringWithUTF8String: name.as_ptr()];
            let appearance: *mut Object = msg_send![class!(NSAppearance), appearanceNamed: name];
            let _: () = msg_send![native_window, setAppearance: appearance];
            let _: () = msg_send![native_window, release];
        }
    }

    let Some(view) = webview_adapter::extract_ns_view_ptr(window) else { return };
    unsafe {
        let native_window: *mut Object = msg_send![view.cast::<Object>(), window];
        let retained: *mut Object = msg_send![native_window, retain];
        let context = Box::into_raw(Box::new((retained, theme))).cast();
        // AppKit's appearance change can synchronously call back into GPUI.
        dispatch_async_f((&raw const _dispatch_main_q).cast_mut(), context, apply_appearance);
    }
}

fn shutdown_ipc_sync(
    handle_slot: &Arc<Mutex<Option<IpcServerHandle>>>,
    tokio_handle: &tokio::runtime::Handle,
    socket_path: &str,
) {
    if let Ok(mut guard) = handle_slot.lock()
        && let Some(handle) = guard.take()
    {
        tokio_handle.block_on(handle.shutdown());
    }
    #[cfg(unix)]
    {
        let _ = std::fs::remove_file(socket_path);
    }
}

fn open_main_workbench_window(
    cx: &mut App,
    ctx_for_window: WorkbenchContext,
    should_activate: bool,
    should_show: bool,
) -> Option<AnyWindowHandle> {
    let bounds = WindowBounds::centered(size(px(1440.0), px(900.0)), cx);
    let window_options = WindowOptions {
        window_bounds: Some(bounds),
        window_min_size: Some(size(px(860.0), px(540.0))),
        titlebar: Some(TitlebarOptions {
            title: Some("Aexus Code".into()),
            appears_transparent: true,
            // Vertically centered inside the 34-38px clamped fused TitleBar (12px traffic light circles -> y=13, center=19px).
            traffic_light_position: Some(point(px(14.0), px(13.0))),
        }),
        focus: should_activate,
        show: should_show,
        ..Default::default()
    };

    match cx.open_window(window_options, |window, cx| {
        #[cfg(target_os = "macos")]
        match_window_appearance(window, ctx_for_window.theme_kind());
        let zoom = ctx_for_window.zoom_level();
        window.set_rem_size(px(16.0 * zoom));
        let wb = cx.new(|cx| AexusWorkbench::new(ctx_for_window, window, cx));
        let initial_fh = wb.read(cx).initial_focus_handle(cx);
        window.focus(&initial_fh);
        wb
    }) {
        Ok(handle) => Some(handle.into()),
        Err(err) => {
            tracing::error!("failed to open Aexus Code main window: {err}");
            None
        }
    }
}

fn main() -> Result<()> {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn")),
        )
        .try_init();

    let args = launch::parse_args();

    let tokio_rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(16)
        .thread_keep_alive(std::time::Duration::from_secs(5))
        .enable_all()
        .build()
        .context("failed to build Tokio multi-thread runtime")?;
    let tokio_handle = tokio_rt.handle().clone();

    let socket_path = args.socket.unwrap_or_else(default_ipc_socket_path);

    let runtime = Arc::new(
        AexusRuntime::boot_with_options(
            args.db.clone(),
            PathBuf::from(&socket_path),
            tokio_handle.clone(),
        )
        .context("failed to boot AexusRuntime")?,
    );

    if let Some(workspace_path) = args.workspace.clone() {
        let resolved = std::fs::canonicalize(&workspace_path).unwrap_or(workspace_path);
        let path_str = resolved.to_string_lossy().into_owned();
        if let Err(err) = tokio_rt.block_on(runtime.execute(IpcCommand::WorkspaceOpen {
            root: ResourceId::local(path_str.clone()),
            name: None,
        })) {
            tracing::warn!("failed to open initial workspace {path_str}: {err}");
        }
    }

    let visual_harness_rx = if args.visual_harness {
        let (bridge, rx) = visual_harness::create_visual_harness_channel();
        runtime.set_ui_harness_bridge(bridge);
        Some(rx)
    } else {
        None
    };

    let ipc_handle = tokio_rt
        .block_on(IpcServer::bind_and_serve(
            socket_path.clone(),
            Arc::clone(&runtime),
        ))
        .with_context(|| format!("failed to bind Aexus IPC server at {socket_path}"))?;
    let ipc_handle_slot = Arc::new(Mutex::new(Some(ipc_handle)));

    let (workbench_ctx, ui_events_tx) =
        bridge::create_workbench_context(&runtime, tokio_handle.clone());
    bridge::spawn_runtime_event_bridge(Arc::clone(&runtime), workbench_ctx.clone(), &tokio_handle);

    let webview_storage_root = if let Some(db_path) = &args.db {
        db_path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| p.join("exthost-storage"))
            .unwrap_or_else(|| std::env::temp_dir().join("aexus-exthost-test-storage"))
    } else {
        dirs::home_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join(".aexus-code")
            .join("exthost-storage")
    };
    let webview_controller =
        WebviewController::new(tokio_handle.clone(), webview_storage_root, args.visual_harness);
    workbench_ctx.set_webview_bridge(Arc::new(webview_adapter::AppWebviewBridge::new(
        webview_controller.clone(),
    )));
    webview_adapter::spawn_webview_event_bridge(
        webview_controller.clone(),
        workbench_ctx.clone(),
        &tokio_handle,
        args.visual_harness,
    );

    for p in &args.paths {
        launch::open_cli_path_entry(&workbench_ctx, p);
    }

    // The visual harness must never create or activate a foreground window, even when
    // invoked without the redundant --hidden flag. It operates on the retained hidden window.
    let is_visual_harness = args.visual_harness;
    let is_hidden = args.hidden || is_visual_harness;
    let should_activate = !args.no_activate && !is_hidden;
    let should_show = !is_hidden;

    let quit_ipc_slot = Arc::clone(&ipc_handle_slot);
    let quit_tokio_handle = tokio_handle.clone();
    let quit_socket_path = socket_path.clone();
    let app_quit_rx = ui_events_tx.subscribe();
    let url_ctx = workbench_ctx.clone();
    let reopen_ctx = workbench_ctx.clone();
    let reopen_webview = webview_controller.clone();
    let run_webview = webview_controller.clone();
    let quit_webview = webview_controller.clone();

    let app = Application::new().with_assets(AexusAssets);
    #[cfg(target_os = "macos")]
    if is_hidden {
        launch::set_macos_activation_policy(launch::NS_APPLICATION_ACTIVATION_POLICY_ACCESSORY);
    }

    app.on_open_urls(move |urls| {
        for raw_url in urls {
            if let Some(local_path) = launch::parse_open_url_to_local_path(&raw_url) {
                launch::open_cli_path_entry(&url_ctx, &local_path);
            }
        }
    });
    app.on_reopen(move |cx| {
        // A Dock/LaunchServices reopen must not reveal the offscreen harness window or
        // change its activation policy while an automated acceptance run is in progress.
        if is_visual_harness {
            return;
        }
        #[cfg(target_os = "macos")]
        if is_hidden {
            launch::set_macos_activation_policy(launch::NS_APPLICATION_ACTIVATION_POLICY_REGULAR);
        }
        if cx.windows().is_empty() {
            if let Some(window_handle) =
                open_main_workbench_window(cx, reopen_ctx.clone(), true, true)
            {
                webview_adapter::attach_window_webview(cx, window_handle, &reopen_webview);
            }
        } else {
            cx.activate(true);
        }
    });
    app.run(move |cx: &mut App| {
        // GPUI's `did_finish_launching` resets `NSApplication` to `Regular` right before invoking
        // this callback; immediately enforce `Accessory` when `--hidden` is set so no Dock icon
        // flashes and focus is never stolen during background/visual-harness runs.
        #[cfg(target_os = "macos")]
        if is_hidden {
            launch::set_macos_activation_policy(launch::NS_APPLICATION_ACTIVATION_POLICY_ACCESSORY);
        }

        register_keybindings(cx);

        cx.on_action(|_: &QuitApp, cx| {
            cx.quit();
        });

        cx.set_menus(menus::build_app_menus());

        // Ensure native WebViews, `aexus-exthost`, and IPC socket are cleanly shut down before exit.
        let cleanup_slot = Arc::clone(&quit_ipc_slot);
        let cleanup_tokio = quit_tokio_handle.clone();
        let cleanup_sock = quit_socket_path.clone();
        let cleanup_webview = quit_webview.clone();
        cx.on_app_quit(move |_cx| {
            cleanup_webview.shutdown();
            shutdown_ipc_sync(&cleanup_slot, &cleanup_tokio, &cleanup_sock);
            async {}
        })
        .detach();

        // App-level observer for `UiRefreshEvent::QuitRequested` (`aexus-code app quit`).
        let mut quit_rx = app_quit_rx;
        #[cfg(target_os = "macos")]
        let appearance_ctx = workbench_ctx.clone();
        cx.spawn(async move |cx: &mut AsyncApp| {
            loop {
                match quit_rx.recv().await {
                    Ok(UiRefreshEvent::QuitRequested) => {
                        let _ = cx.update(|app| app.quit());
                        break;
                    }
                    #[cfg(target_os = "macos")]
                    Ok(UiRefreshEvent::ThemeChanged) => {
                        let theme = appearance_ctx.theme_kind();
                        let _ = cx.update(|app| {
                            for handle in app.windows() {
                                let _ = app.update_window(handle, |_, window, _| {
                                    match_window_appearance(window, theme);
                                });
                            }
                        });
                    }
                    Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        })
        .detach();

        if let Some(window_handle) =
            open_main_workbench_window(cx, workbench_ctx.clone(), should_activate, should_show)
        {
            webview_adapter::attach_window_webview(cx, window_handle, &run_webview);
            let initial_folders: Vec<(String, String)> = workbench_ctx
                .workspaces()
                .into_iter()
                .map(|w| (w.name, w.root.path))
                .collect();
            run_webview.init_exthost(initial_folders, workbench_ctx.theme_kind());

            if let Some(rx) = visual_harness_rx
                && let Err(err) = visual_harness::start_visual_harness(
                    cx,
                    window_handle,
                    workbench_ctx.clone(),
                    run_webview.clone(),
                    is_hidden,
                    rx,
                )
            {
                tracing::error!("failed to start --visual-harness runner: {err}");
            }
        }

        if should_activate {
            cx.activate(true);
        }
    });

    // Fallback cleanup if `Application::run` returns normally.
    webview_controller.shutdown();
    shutdown_ipc_sync(&ipc_handle_slot, &tokio_handle, &socket_path);
    Ok(())
}
