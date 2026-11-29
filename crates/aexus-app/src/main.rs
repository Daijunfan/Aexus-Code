//! Aexus Code desktop application entry point (GPUI 0.2.2 + live Tokio IPC runtime).

use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, RwLock};

use aexus_cli::{AexusRuntime, IpcServer, IpcServerHandle, RuntimeUiEvent};
use aexus_contract::{IpcCommand, ResourceId, default_ipc_socket_path};
use aexus_ui::assets::AexusAssets;
use aexus_ui::context::{CursorStatus, IdeActivityView};
use aexus_ui::workbench::QuitApp;
use aexus_ui::{AexusWorkbench, UiRefreshEvent, WorkbenchContext, register_keybindings};
use anyhow::{Context as _, Result};
use clap::Parser;
use gpui::prelude::*;
use gpui::{
    App, Application, AsyncApp, Menu, MenuItem, TitlebarOptions, WindowBounds, WindowOptions,
    point, px, size,
};
use tokio::sync::broadcast;
use tracing_subscriber::EnvFilter;

#[derive(Debug, Parser)]
#[command(name = "aexus-code-gui", about = "Aexus Code native GPUI desktop workbench")]
struct AppArgs {
    /// Override local IPC socket path (Unix domain socket on macOS/Linux, named pipe on Windows).
    #[arg(long)]
    socket: Option<String>,

    /// Override SQLite database path (isolated DB for automated tests without touching ~/.aexus-code).
    #[arg(long)]
    db: Option<PathBuf>,

    /// Open a workspace directory automatically on startup.
    #[arg(long)]
    workspace: Option<PathBuf>,

    /// Launch with the main window hidden and without activating the application.
    #[arg(long)]
    hidden: bool,

    /// Do not steal focus / activate the application on launch (useful for automated E2E runs).
    #[arg(long)]
    no_activate: bool,
}

fn filter_launch_args<I>(args: I) -> Vec<OsString>
where
    I: IntoIterator<Item = OsString>,
{
    args.into_iter()
        .filter(|arg| {
            arg.to_str()
                .map(|s| !s.starts_with("-psn_"))
                .unwrap_or(true)
        })
        .collect()
}

fn map_runtime_ui_event(event: RuntimeUiEvent) -> UiRefreshEvent {
    match event {
        RuntimeUiEvent::LayoutChanged => UiRefreshEvent::LayoutChanged,
        RuntimeUiEvent::ThemeChanged => UiRefreshEvent::ThemeChanged,
        RuntimeUiEvent::WorkspaceChanged => UiRefreshEvent::WorkspaceChanged,
        RuntimeUiEvent::EditorChanged => UiRefreshEvent::EditorChanged,
        RuntimeUiEvent::ReviewChanged => UiRefreshEvent::ReviewChanged,
        RuntimeUiEvent::HostsChanged => UiRefreshEvent::HostsChanged,
        RuntimeUiEvent::TerminalChanged => UiRefreshEvent::TerminalChanged,
        RuntimeUiEvent::SessionChanged => UiRefreshEvent::SessionChanged,
        RuntimeUiEvent::SurfaceChanged => UiRefreshEvent::SurfaceChanged,
        RuntimeUiEvent::OpenCloudHostsView => UiRefreshEvent::OpenCloudHostsView,
        RuntimeUiEvent::QuitRequested => UiRefreshEvent::QuitRequested,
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

fn main() -> Result<()> {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .try_init();

    let args = AppArgs::parse_from(filter_launch_args(std::env::args_os()));

    let tokio_rt = tokio::runtime::Builder::new_multi_thread()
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

    let ipc_handle = tokio_rt
        .block_on(IpcServer::bind_and_serve(
            socket_path.clone(),
            Arc::clone(&runtime),
        ))
        .with_context(|| format!("failed to bind Aexus IPC server at {socket_path}"))?;
    let ipc_handle_slot = Arc::new(Mutex::new(Some(ipc_handle)));

    // Bridge `AexusRuntime::ui_events_tx` (`RuntimeUiEvent`) -> `WorkbenchContext::ui_events` (`UiRefreshEvent`).
    let (ui_events_tx, _) = broadcast::channel::<UiRefreshEvent>(256);
    {
        let mut runtime_rx = runtime.subscribe_ui_events();
        let ui_tx = ui_events_tx.clone();
        tokio_rt.spawn(async move {
            loop {
                match runtime_rx.recv().await {
                    Ok(ev) => {
                        let _ = ui_tx.send(map_runtime_ui_event(ev));
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let _ = ui_tx.send(UiRefreshEvent::LayoutChanged);
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    // Non-blocking startup local session discovery across all 8 CLI engines.
    {
        let sessions = Arc::clone(&runtime.sessions);
        let ui_tx = ui_events_tx.clone();
        tokio_rt.spawn(async move {
            let discovered = sessions.discover_local_sessions(None).await;
            tracing::info!("startup local session discovery finished: {discovered} session(s)");
            let _ = ui_tx.send(UiRefreshEvent::SessionChanged);
        });
    }

    let workbench_ctx = WorkbenchContext {
        store: Arc::clone(&runtime.store),
        remote: Arc::clone(&runtime.remote),
        docs: Arc::clone(&runtime.docs),
        review_basket: Arc::clone(&runtime.review_basket),
        multibuffer: Arc::clone(&runtime.multibuffer),
        terminals: Arc::clone(&runtime.terminals),
        sessions: Arc::clone(&runtime.sessions),
        surfaces: Arc::clone(&runtime.surfaces),
        layout: Arc::clone(&runtime.layout),
        workspaces: Arc::clone(&runtime.workspaces),
        active_workspace: Arc::clone(&runtime.active_workspace),
        active_host: Arc::clone(&runtime.active_host),
        active_activity: Arc::new(RwLock::new(IdeActivityView::Explorer)),
        cursor_status: Arc::new(RwLock::new(CursorStatus::default())),
        open_special_tabs: Arc::new(RwLock::new(Vec::new())),
        active_center_session: Arc::new(RwLock::new(None)),
        focus_editor_seq: Arc::new(AtomicU64::new(0)),
        jump_to_line_request: Arc::new(RwLock::new(None)),
        ui_events: ui_events_tx.clone(),
        tokio: tokio_handle.clone(),
    };
    workbench_ctx.refresh_git_branch();

    let should_activate = !args.no_activate && !args.hidden;
    let should_show = !args.hidden;

    let quit_ipc_slot = Arc::clone(&ipc_handle_slot);
    let quit_tokio_handle = tokio_handle.clone();
    let quit_socket_path = socket_path.clone();
    let app_quit_rx = ui_events_tx.subscribe();
    let app_tokio_handle = tokio_handle.clone();

    Application::new()
        .with_assets(AexusAssets)
        .run(move |cx: &mut App| {
        register_keybindings(cx);

        cx.on_action(|_: &QuitApp, cx| {
            cx.quit();
        });

        cx.set_menus(vec![Menu {
            name: "Aexus Code".into(),
            items: vec![MenuItem::action("Quit Aexus Code", QuitApp)],
        }]);

        // Ensure IPC server & Unix socket file are cleanly removed before process exit.
        let cleanup_slot = Arc::clone(&quit_ipc_slot);
        let cleanup_tokio = quit_tokio_handle.clone();
        let cleanup_sock = quit_socket_path.clone();
        cx.on_app_quit(move |_cx| {
            shutdown_ipc_sync(&cleanup_slot, &cleanup_tokio, &cleanup_sock);
            async {}
        })
        .detach();

        // App-level observer for `UiRefreshEvent::QuitRequested` (e.g., `aexus-code app quit`),
        // guaranteeing clean termination even if no window is currently open.
        let mut quit_rx = app_quit_rx;
        let bg_tokio = app_tokio_handle.clone();
        cx.spawn(async move |cx: &mut AsyncApp| {
            loop {
                let recv_res = bg_tokio
                    .spawn(async move {
                        let res = quit_rx.recv().await;
                        (res, quit_rx)
                    })
                    .await;
                let Ok((ev_res, next_rx)) = recv_res else {
                    break;
                };
                quit_rx = next_rx;

                match ev_res {
                    Ok(UiRefreshEvent::QuitRequested) => {
                        let _ = cx.update(|app| app.quit());
                        break;
                    }
                    Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        })
        .detach();

        let bounds = WindowBounds::centered(size(px(1440.0), px(900.0)), cx);
        let window_options = WindowOptions {
            window_bounds: Some(bounds),
            titlebar: Some(TitlebarOptions {
                title: Some("Aexus Code".into()),
                appears_transparent: true,
                traffic_light_position: Some(point(px(12.0), px(10.0))),
            }),
            focus: should_activate,
            show: should_show,
            ..Default::default()
        };

        let ctx_for_window = workbench_ctx.clone();
        if let Err(err) = cx.open_window(window_options, |_window, cx| {
            cx.new(|cx| AexusWorkbench::new(ctx_for_window, cx))
        }) {
            tracing::error!("failed to open Aexus Code main window: {err}");
        }

        if should_activate {
            cx.activate(true);
        }
    });

    // Fallback cleanup if `Application::run` returns normally.
    shutdown_ipc_sync(&ipc_handle_slot, &tokio_handle, &socket_path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_macos_launch_services_psn_args() {
        let raw = vec![
            OsString::from("aexus-code-gui"),
            OsString::from("-psn_0_123456"),
            OsString::from("--no-activate"),
            OsString::from("--socket"),
            OsString::from("/tmp/test.sock"),
            OsString::from("--db"),
            OsString::from("/tmp/test.db"),
        ];
        let parsed = AppArgs::parse_from(filter_launch_args(raw));
        assert!(parsed.no_activate);
        assert!(!parsed.hidden);
        assert_eq!(parsed.socket.as_deref(), Some("/tmp/test.sock"));
        assert_eq!(parsed.db, Some(PathBuf::from("/tmp/test.db")));
        assert!(parsed.workspace.is_none());
    }

    #[test]
    fn maps_all_runtime_ui_events() {
        assert!(matches!(
            map_runtime_ui_event(RuntimeUiEvent::QuitRequested),
            UiRefreshEvent::QuitRequested
        ));
        assert!(matches!(
            map_runtime_ui_event(RuntimeUiEvent::OpenCloudHostsView),
            UiRefreshEvent::OpenCloudHostsView
        ));
    }
}
