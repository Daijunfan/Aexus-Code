use std::collections::HashMap;
use std::sync::Arc;

use aexus_contract::app::{ZOOM_MAX, ZOOM_MIN};
use aexus_contract::{
    ActiveSessionActivity, AppLayoutState, AppStatusSnapshot, CenterViewKind, IpcCommand,
    LayoutPreset, PanelId, ResourceId, SessionId, UiInspectSnapshot,
};
use aexus_design::{
    RIGHT_PANEL_FIRST_OPEN_THRESHOLD_PX, clamp_bottom_panel_height_zoomed,
    clamp_left_sidebar_width_zoomed, clamp_right_panel_manual_width_zoomed,
    compute_initial_right_panel_width,
};
use aexus_session::SessionListFilter;
use serde_json::{Value, json};

use super::{AexusRuntime, RuntimeUiEvent, current_rss_bytes, to_json};

const ZOOM_PERCENT_MIN: u16 = 70;
const ZOOM_PERCENT_MAX: u16 = 180;
const ZOOM_PERCENT_DEFAULT: u16 = 100;

impl AexusRuntime {
    pub(super) async fn exec_app(&self, cmd: IpcCommand) -> Result<Value, String> {
        match cmd {
            IpcCommand::AppPing => Ok(json!({
                "pong": true,
                "pid": std::process::id(),
                "version": env!("CARGO_PKG_VERSION"),
                "uptime_ms": self.started_at.elapsed().as_millis() as u64,
                "socket_path": self.socket_path(),
            })),

            IpcCommand::AppStatus => {
                self.refresh_live_sessions_on_demand(None).await;
                let layout = self
                    .layout
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                let open_tabs = self.docs.tab_count();
                let active_terminals = self
                    .terminals
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .live_count();
                let active_sessions = self
                    .list_active_sessions(None, None, None)
                    .await
                    .into_iter()
                    .filter(|s| s.activity != ActiveSessionActivity::Exited)
                    .count();
                let total_sessions = self
                    .sessions
                    .list_filtered(SessionListFilter {
                        include_hidden: true,
                        ..Default::default()
                    })
                    .await
                    .len();
                let snapshot = AppStatusSnapshot {
                    pid: std::process::id(),
                    version: env!("CARGO_PKG_VERSION").to_owned(),
                    uptime_ms: self.started_at.elapsed().as_millis() as u64,
                    mode: layout.mode,
                    theme: layout.theme,
                    layout,
                    open_tabs,
                    active_terminals,
                    active_sessions,
                    total_sessions,
                    rss_bytes: current_rss_bytes(),
                    socket_path: self.socket_path(),
                };
                to_json(&snapshot)
            }

            IpcCommand::AppSetMode { mode } => self.switch_workbench_mode(Some(mode)).await,

            IpcCommand::AppToggleMode => self.switch_workbench_mode(None).await,

            IpcCommand::AppSetTheme { theme } => {
                let snapshot = {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    layout.theme = theme;
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::ThemeChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppToggleTheme => {
                let snapshot = {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    layout.theme = layout.theme.toggle();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::ThemeChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppSetZoom {
                zoom_percent,
                delta,
            } => {
                let (pct, snapshot) = {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    let current_pct =
                        (layout.zoom_level.clamp(ZOOM_MIN, ZOOM_MAX) * 100.0).round() as u16;
                    let next_pct = if let Some(explicit) = zoom_percent {
                        explicit.clamp(ZOOM_PERCENT_MIN, ZOOM_PERCENT_MAX)
                    } else if let Some(step) = delta {
                        let sum = i32::from(current_pct) + i32::from(step);
                        sum.clamp(i32::from(ZOOM_PERCENT_MIN), i32::from(ZOOM_PERCENT_MAX)) as u16
                    } else {
                        ZOOM_PERCENT_DEFAULT
                    };
                    layout.zoom_level = (f32::from(next_pct) / 100.0).clamp(ZOOM_MIN, ZOOM_MAX);
                    layout.bump_epoch();
                    (next_pct, layout.clone())
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::ZoomChanged(pct));
                self.emit(RuntimeUiEvent::LayoutChanged);
                Ok(json!({
                    "zoom_percent": pct,
                    "zoom_level": snapshot.zoom_level,
                    "layout": snapshot,
                }))
            }

            IpcCommand::AppFocus { panel } => {
                let snapshot = {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    layout.active_memory_mut().focused_panel = panel;
                    layout.bump_epoch();
                    layout.clone()
                };
                if panel.is_none() {
                    self.focus_editor_seq
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                }
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::FocusChanged(panel));
                self.emit(RuntimeUiEvent::LayoutChanged);
                Ok(json!({
                    "focused_panel": panel,
                    "layout": snapshot,
                }))
            }

            IpcCommand::AppInspect { include_bounds } => {
                if let Some(bridge) = self.ui_harness_bridge() {
                    let snap = bridge.inspect(include_bounds).await?;
                    return to_json(&snap);
                }
                let snap = self.build_headless_inspect_snapshot().await;
                to_json(&snap)
            }

            IpcCommand::AppTogglePanel { panel } => {
                let (win_w, _) = self.window_dims();
                let snapshot = {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    let next_open = match panel {
                        PanelId::Left => !layout.active_memory().left_open,
                        PanelId::Bottom => !layout.active_memory().bottom_open,
                        PanelId::Right => !layout.active_memory().right_open,
                    };
                    Self::open_panel_with_fix2(&mut layout, panel, next_open, win_w);
                    layout.bump_epoch();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppSetPanelVisibility { panel, open } => {
                let (win_w, _) = self.window_dims();
                let snapshot = {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    Self::open_panel_with_fix2(&mut layout, panel, open, win_w);
                    layout.bump_epoch();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppResizePanel {
                panel,
                size_px,
                user_resized,
            } => {
                let (win_w, win_h) = self.window_dims();
                let snapshot = {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    let zoom = layout.zoom_level.clamp(ZOOM_MIN, ZOOM_MAX);
                    let mem = layout.active_memory_mut();
                    match panel {
                        PanelId::Left => {
                            mem.left_width = clamp_left_sidebar_width_zoomed(size_px, win_w, zoom);
                        }
                        PanelId::Bottom => {
                            mem.bottom_height =
                                clamp_bottom_panel_height_zoomed(size_px, win_h, zoom);
                        }
                        PanelId::Right => {
                            // Structural Fix #2: manual resize sets user_resized = true and
                            // NEVER shrinks back to 45% ceiling.
                            mem.right_width =
                                clamp_right_panel_manual_width_zoomed(size_px, win_w, zoom);
                            if user_resized {
                                mem.right_user_resized = true;
                            }
                        }
                    }
                    layout.bump_epoch();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppApplyPreset { preset } => {
                let (win_w, _) = self.window_dims();
                let (left, bottom, right) = match preset {
                    LayoutPreset::Preset1 => (true, false, false),
                    LayoutPreset::Preset2 => (true, false, true),
                    LayoutPreset::Preset3 => (true, true, true),
                    LayoutPreset::Preset4 => (false, false, false),
                };
                let snapshot = {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    Self::open_panel_with_fix2(&mut layout, PanelId::Left, left, win_w);
                    Self::open_panel_with_fix2(&mut layout, PanelId::Bottom, bottom, win_w);
                    Self::open_panel_with_fix2(&mut layout, PanelId::Right, right, win_w);
                    layout.bump_epoch();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::AppSetCenterView { view } => {
                let is_cloud_hosts = matches!(view, CenterViewKind::CloudHosts);
                let session_to_hydrate = match &view {
                    CenterViewKind::Session { session_id } => Some(session_id.clone()),
                    _ => None,
                };
                let snapshot = {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    layout.active_memory_mut().active_center_view = view;
                    layout.bump_epoch();
                    layout.clone()
                };
                self.persist_layout(&snapshot);
                self.emit(RuntimeUiEvent::LayoutChanged);
                if is_cloud_hosts {
                    self.emit(RuntimeUiEvent::OpenCloudHostsView);
                }
                if let Some(sid) = session_to_hydrate {
                    self.track_open_center_session(&sid);
                    if self.sessions.is_external_discovered(&sid) {
                        let sessions = Arc::clone(&self.sessions);
                        let ui_tx = self.ui_events_tx.clone();
                        let sid_bg = sid.clone();
                        self.runtime_handle.spawn(async move {
                            if sessions.ensure_history_loaded(&sid_bg).await.is_ok() {
                                let _ = ui_tx.send(RuntimeUiEvent::SessionChanged);
                            }
                        });
                    }
                    self.emit(RuntimeUiEvent::OpenCenterSession(sid));
                    self.emit(RuntimeUiEvent::SessionChanged);
                }
                to_json(&snapshot)
            }

            IpcCommand::AppQuit => {
                self.emit(RuntimeUiEvent::QuitRequested);
                Ok(json!({ "quitting": true }))
            }

            IpcCommand::UiMouse(input) => {
                let bridge = self.ui_harness_bridge().ok_or_else(|| {
                    "no GUI harness bridge attached (run against live GUI with --visual-harness)"
                        .to_owned()
                })?;
                bridge.mouse(input).await
            }

            IpcCommand::UiKey(input) => {
                let bridge = self.ui_harness_bridge().ok_or_else(|| {
                    "no GUI harness bridge attached (run against live GUI with --visual-harness)"
                        .to_owned()
                })?;
                bridge.key(input).await
            }

            IpcCommand::UiResize { width, height } => {
                self.set_window_size(width as f32, height as f32);
                if let Some(bridge) = self.ui_harness_bridge() {
                    return bridge.resize(width, height).await;
                }
                self.emit(RuntimeUiEvent::LayoutChanged);
                Ok(json!({
                    "width": width,
                    "height": height,
                    "headless": true,
                }))
            }

            IpcCommand::UiScreenshot { path, settle_ms } => {
                let bridge = self.ui_harness_bridge().ok_or_else(|| {
                    "no GUI harness bridge attached (run against live GUI with --visual-harness)"
                        .to_owned()
                })?;
                bridge.screenshot(path, settle_ms.unwrap_or(150)).await
            }

            IpcCommand::UiPtyRead {
                session_id,
                tail_lines,
            } => self.read_native_session_pty(&session_id, tail_lines.unwrap_or(80)),

            other => Err(format!("unhandled app command: {other:?}")),
        }
    }

    async fn switch_workbench_mode(
        &self,
        target_mode: Option<aexus_contract::WorkbenchMode>,
    ) -> Result<Value, String> {
        // Structural Fix #1: swap independent ModeLayoutMemory, increment LayoutEpoch,
        // preserve outgoing `active_tab_uri`, restore incoming `active_tab_uri` & session,
        // NEVER force-open collapsed left sidebar, NEVER kill terminals/sessions.
        let current_doc_uri = self
            .docs
            .active_document()
            .and_then(|id| self.docs.get(&id))
            .and_then(|b| b.read().ok().map(|g| g.resource().to_uri()));
        let mut restore_uri: Option<String> = None;
        let mut restore_session: Option<SessionId> = None;
        let snapshot = {
            let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
            let next_mode = target_mode.unwrap_or_else(|| layout.mode.toggle());
            if layout.mode != next_mode {
                if layout.active_memory().active_center_view == CenterViewKind::Editor
                    && current_doc_uri.is_some()
                {
                    layout.active_memory_mut().active_tab_uri = current_doc_uri;
                }
                layout.mode = next_mode;
                layout.bump_epoch();
                restore_uri = layout.active_memory().active_tab_uri.clone();
                if let CenterViewKind::Session { session_id } =
                    &layout.active_memory().active_center_view
                {
                    restore_session = Some(session_id.clone());
                }
            }
            layout.clone()
        };
        if let Some(uri) = restore_uri
            && let Ok(res) = ResourceId::from_uri(&uri)
            && let Some(doc_id) = self.docs.find_by_resource(&res)
        {
            let _ = self.docs.set_active(&doc_id);
            self.emit(RuntimeUiEvent::EditorChanged);
        }
        if let Some(sid) = restore_session {
            if self.sessions.is_external_discovered(&sid) {
                let sessions = Arc::clone(&self.sessions);
                let ui_tx = self.ui_events_tx.clone();
                self.runtime_handle.spawn(async move {
                    if sessions.ensure_history_loaded(&sid).await.is_ok() {
                        let _ = ui_tx.send(RuntimeUiEvent::SessionChanged);
                    }
                });
            }
            self.emit(RuntimeUiEvent::SessionChanged);
        }
        self.persist_layout(&snapshot);
        self.emit(RuntimeUiEvent::LayoutChanged);
        to_json(&snapshot)
    }

    async fn build_headless_inspect_snapshot(&self) -> UiInspectSnapshot {
        self.wait_for_initial_discovery().await;
        let layout = self
            .layout
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let (window_width, window_height) = self.window_dims();
        let zoom_percent =
            (layout.zoom_level.clamp(ZOOM_MIN, ZOOM_MAX) * 100.0).round() as u16;
        let focused_selector = layout
            .active_memory()
            .focused_panel
            .map(|p| format!("panel.{}", p.as_str()));
        let active_center_view = layout.active_memory().active_center_view.clone();
        let open_tabs = self
            .docs
            .list_tabs()
            .into_iter()
            .map(|t| t.resource.to_uri())
            .collect();
        let active_session_ids = self
            .list_active_sessions(None, None, None)
            .await
            .into_iter()
            .filter(|s| s.activity != ActiveSessionActivity::Exited)
            .map(|s| s.session_id)
            .collect();
        let workspace_ids = self
            .workspaces
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|w| w.id.clone())
            .collect();
        UiInspectSnapshot {
            mode: layout.mode,
            theme: layout.theme,
            zoom_percent,
            window_width,
            window_height,
            focused_selector,
            active_center_view,
            open_tabs,
            active_session_ids,
            workspace_ids,
            bounds: HashMap::new(),
        }
    }

    fn open_panel_with_fix2(
        layout: &mut AppLayoutState,
        panel: PanelId,
        open: bool,
        window_width: f32,
    ) {
        let mem = layout.active_memory_mut();
        match panel {
            PanelId::Left => mem.left_open = open,
            PanelId::Bottom => mem.bottom_open = open,
            PanelId::Right => {
                let was_open = mem.right_open;
                mem.right_open = open;
                // Structural Fix #2: ONLY on first open when !user_resized and width < 380px.
                if open
                    && !was_open
                    && !mem.right_user_resized
                    && mem.right_width < RIGHT_PANEL_FIRST_OPEN_THRESHOLD_PX
                {
                    mem.right_width = compute_initial_right_panel_width(
                        window_width,
                        Some(mem.right_width),
                        mem.right_user_resized,
                    );
                }
            }
        }
    }
}
