//! Unit tests for [`OverlayOcclusionTracker`] and [`WebviewHostBridge`] routing on [`WorkbenchContext`].

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use aexus_contract::{
    ActiveSessionActivity, CenterViewKind, EngineKind, HostId, SessionId, ThemeKind, WorkspaceId,
};
use aexus_design::ThemeTokens;
use aexus_session::CreateSessionParams;

use super::{
    CenterTabEntry, OverlayOcclusionTracker, OverlaySlot, UiRefreshEvent, WebviewHostBridge,
    WebviewTabStatus, WebviewViewportPayload, WorkbenchContext, WorkbenchOverlay,
};

#[derive(Default)]
struct MockBridgeState {
    opened: Vec<(SessionId, EngineKind, String, Option<String>, String)>,
    opened_read_only: Vec<(SessionId, bool)>,
    viewports: Vec<WebviewViewportPayload>,
    occluded_events: Vec<bool>,
    themes: Vec<(ThemeTokens, ThemeKind)>,
    workspace_folders: Vec<Vec<(String, String)>>,
    reloaded: Vec<SessionId>,
    closed: Vec<SessionId>,
    statuses: HashMap<SessionId, WebviewTabStatus>,
    active_ids: Vec<SessionId>,
}

#[derive(Default)]
struct MockWebviewBridge {
    state: Mutex<MockBridgeState>,
}

impl MockWebviewBridge {
    fn set_status(&self, sid: SessionId, status: WebviewTabStatus) {
        self.state.lock().unwrap().statuses.insert(sid, status);
    }
}

impl WebviewHostBridge for MockWebviewBridge {
    fn open_session(
        &self,
        session_id: SessionId,
        engine: EngineKind,
        cwd: String,
        external_session_id: Option<String>,
        title: String,
        read_only: bool,
        _remote_host: Option<super::RemoteWebviewHost>,
    ) {
        let mut s = self.state.lock().unwrap();
        s.opened_read_only.push((session_id.clone(), read_only));
        s.opened
            .push((session_id.clone(), engine, cwd, external_session_id, title));
        if !s.active_ids.contains(&session_id) {
            s.active_ids.push(session_id.clone());
        }
        s.statuses
            .entry(session_id)
            .or_insert(WebviewTabStatus::Loading);
    }

    fn sync_viewport(&self, payload: WebviewViewportPayload) {
        self.state.lock().unwrap().viewports.push(payload);
    }

    fn set_occluded(&self, occluded: bool) {
        self.state.lock().unwrap().occluded_events.push(occluded);
    }

    fn set_theme(&self, tokens: ThemeTokens, kind: ThemeKind) {
        self.state.lock().unwrap().themes.push((tokens, kind));
    }

    fn set_workspace_folders(&self, folders: Vec<(String, String)>) {
        self.state.lock().unwrap().workspace_folders.push(folders);
    }

    fn reload_session(&self, session_id: &SessionId) {
        self.state.lock().unwrap().reloaded.push(session_id.clone());
    }

    fn close_session(&self, session_id: &SessionId) {
        let mut s = self.state.lock().unwrap();
        s.closed.push(session_id.clone());
        s.active_ids.retain(|id| id != session_id);
        s.statuses.remove(session_id);
    }

    fn session_status(&self, session_id: &SessionId) -> WebviewTabStatus {
        self.state
            .lock()
            .unwrap()
            .statuses
            .get(session_id)
            .cloned()
            .unwrap_or(WebviewTabStatus::Idle)
    }

    fn active_webview_session_ids(&self) -> Vec<SessionId> {
        self.state.lock().unwrap().active_ids.clone()
    }
}

#[test]
fn occlusion_tracker_bitmask_is_idempotent_and_fires_on_edge_transitions() {
    let tracker = OverlayOcclusionTracker::new();
    let events: Arc<Mutex<Vec<bool>>> = Arc::new(Mutex::new(Vec::new()));
    let ev_cb = Arc::clone(&events);
    tracker.set_on_change(Some(Arc::new(move |occluded| {
        ev_cb.lock().unwrap().push(occluded);
    })));

    assert!(!tracker.is_occluded());

    // Double-setting a slot is idempotent and fires `true` only once.
    tracker.set_slot(OverlaySlot::OmniJump, true);
    tracker.set_slot(OverlaySlot::OmniJump, true);
    assert!(tracker.is_occluded());
    assert_eq!(*events.lock().unwrap(), vec![true]);

    // Adding a second slot keeps occluded without redundant callbacks.
    tracker.set_slot(OverlaySlot::TabContextMenu, true);
    assert_eq!(*events.lock().unwrap(), vec![true]);

    // Clearing first slot stays occluded because second is still open.
    tracker.set_slot(OverlaySlot::OmniJump, false);
    assert!(tracker.is_occluded());
    assert_eq!(*events.lock().unwrap(), vec![true]);

    // Clearing second slot transitions to unoccluded and fires `false` once.
    tracker.set_slot(OverlaySlot::TabContextMenu, false);
    assert!(!tracker.is_occluded());
    assert_eq!(*events.lock().unwrap(), vec![true, false]);

    // Redundant clears do not fire.
    tracker.set_slot(OverlaySlot::TabContextMenu, false);
    assert_eq!(*events.lock().unwrap(), vec![true, false]);
}

#[test]
fn occlusion_tracker_dynamic_menus_refcount_and_saturate_at_zero() {
    let tracker = OverlayOcclusionTracker::new();
    let events: Arc<Mutex<Vec<bool>>> = Arc::new(Mutex::new(Vec::new()));
    let ev_cb = Arc::clone(&events);
    tracker.set_on_change(Some(Arc::new(move |occluded| {
        ev_cb.lock().unwrap().push(occluded);
    })));

    // Underflow protection when already 0.
    tracker.dec_menu();
    assert_eq!(tracker.dynamic_menu_count(), 0);
    assert!(events.lock().unwrap().is_empty());

    tracker.inc_menu();
    tracker.inc_menu();
    assert_eq!(tracker.dynamic_menu_count(), 2);
    assert!(tracker.is_occluded());
    assert_eq!(*events.lock().unwrap(), vec![true]);

    tracker.dec_menu();
    assert_eq!(tracker.dynamic_menu_count(), 1);
    assert!(tracker.is_occluded());
    assert_eq!(*events.lock().unwrap(), vec![true]);

    // Hold a named slot while last menu closes -> stays occluded.
    tracker.set_slot(OverlaySlot::ProjectSwitcher, true);
    tracker.dec_menu();
    assert_eq!(tracker.dynamic_menu_count(), 0);
    assert!(tracker.is_occluded());
    assert_eq!(*events.lock().unwrap(), vec![true]);

    // Release named slot -> transitions to false.
    tracker.set_slot(OverlaySlot::ProjectSwitcher, false);
    assert!(!tracker.is_occluded());
    assert_eq!(*events.lock().unwrap(), vec![true, false]);
}

#[test]
fn webview_bridge_routes_occlusion_theme_and_workspace_folders() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());
    let bridge = Arc::new(MockWebviewBridge::default());

    ctx.set_webview_bridge(Arc::clone(&bridge) as Arc<dyn WebviewHostBridge>);

    {
        let s = bridge.state.lock().unwrap();
        assert_eq!(s.themes.len(), 1);
        assert_eq!(s.themes[0].1, ThemeKind::Dark);
        assert_eq!(s.workspace_folders.len(), 1);
        assert_eq!(s.occluded_events, vec![false]);
    }

    // Theme toggle syncs live to webview bridge.
    ctx.set_theme(ThemeKind::Light);
    assert_eq!(bridge.state.lock().unwrap().themes.last().unwrap().1, ThemeKind::Light);

    // WorkbenchOverlay automatically flips occlusion on the bridge.
    ctx.open_workbench_overlay(WorkbenchOverlay::AddRemoteProjectModal);
    assert!(ctx.occlusion.is_occluded());
    assert_eq!(bridge.state.lock().unwrap().occluded_events, vec![false, true]);

    ctx.close_workbench_overlay();
    assert!(!ctx.occlusion.is_occluded());
    assert_eq!(bridge.state.lock().unwrap().occluded_events, vec![false, true, false]);

    // WorkspaceChanged notifies bridge of updated folders.
    ctx.notify_ui(UiRefreshEvent::WorkspaceChanged);
    assert_eq!(bridge.state.lock().unwrap().workspace_folders.len(), 2);
}

#[test]
fn local_session_opens_in_native_webview_without_spawning_pty_and_appears_in_active_sessions() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());
    let bridge = Arc::new(MockWebviewBridge::default());
    ctx.set_webview_bridge(Arc::clone(&bridge) as Arc<dyn WebviewHostBridge>);

    let summary = rt.block_on(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Claude,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: "/tmp/demo-project".to_owned(),
        title: Some("Refactor parser".to_owned()),
    }));
    let sid = summary.id.clone();

    assert!(ctx.is_session_using_webview(&sid));
    let tid = ctx
        .open_or_focus_agent_session_tab(sid.clone())
        .expect("webview open must succeed");
    assert!(tid.as_str().starts_with("webview:"));

    // Zero PTYs spawned in terminal_registry!
    assert!(ctx.terminal_registry.read().unwrap().list_agent_sessions().is_empty());
    assert_eq!(
        ctx.active_center_view(),
        CenterViewKind::Session {
            session_id: sid.clone()
        }
    );
    assert_eq!(bridge.state.lock().unwrap().opened.len(), 1);

    // Active sessions list includes the webview session with status mapping.
    let active = ctx.list_active_sessions();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].session_id, sid);
    assert_eq!(active[0].activity, ActiveSessionActivity::Starting);
    assert_eq!(
        active[0].last_output_preview.as_deref(),
        Some("Native Extension GUI")
    );

    bridge.set_status(
        sid.clone(),
        WebviewTabStatus::Ready {
            webview_id: "wv-1".to_owned(),
            extension_id: "anthropic.claude-code".to_owned(),
        },
    );
    assert_eq!(ctx.list_active_sessions()[0].activity, ActiveSessionActivity::WaitingInput);

    // Closing center tab hides (detaches) webview WITHOUT disposing it.
    assert!(ctx.close_center_tab(&CenterTabEntry::session(sid.clone())));
    assert!(bridge.state.lock().unwrap().closed.is_empty());
    assert!(
        bridge
            .state
            .lock()
            .unwrap()
            .viewports
            .last()
            .is_some_and(|v| v.session_id == sid && !v.visible)
    );

    // Explicit dispose closes the native webview session.
    ctx.close_and_dispose_webview_session(&sid);
    assert_eq!(bridge.state.lock().unwrap().closed, vec![sid.clone()]);
    assert!(ctx.list_active_sessions().is_empty());
}

#[test]
fn cli_terminal_override_toggles_webview_mode_cleanly() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());
    let bridge = Arc::new(MockWebviewBridge::default());
    ctx.set_webview_bridge(Arc::clone(&bridge) as Arc<dyn WebviewHostBridge>);

    let summary = rt.block_on(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Codex,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: "/tmp/cli-fallback".to_owned(),
        title: Some("CLI Override".to_owned()),
    }));
    let sid = summary.id.clone();

    assert!(ctx.is_session_using_webview(&sid));
    ctx.set_session_cli_terminal_mode(&sid, true);
    assert!(ctx.is_session_forced_cli_terminal(&sid));
    assert!(!ctx.is_session_using_webview(&sid));
    assert!(
        bridge
            .state
            .lock()
            .unwrap()
            .viewports
            .iter()
            .any(|v| v.session_id == sid && !v.visible)
    );

    // Switching back restores native extension webview mode.
    ctx.set_session_cli_terminal_mode(&sid, false);
    assert!(!ctx.is_session_forced_cli_terminal(&sid));
    assert!(ctx.is_session_using_webview(&sid));

    // Remote SSH sessions always bypass local webview mode.
    let remote = rt.block_on(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Claude,
        model: None,
        effort: None,
        host: HostId::new("ssh-prod"),
        cwd: "/srv/app".to_owned(),
        title: None,
    }));
    let _ = WorkspaceId::new("ws-unused");
    assert!(!ctx.is_session_using_webview(&remote.id));
}

#[test]
fn webview_live_turn_upgrades_to_streaming_with_pid_and_disposes_on_permanent_delete() {
    use aexus_session::{DiscoveredSession, LocalLiveSessionActivity};

    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());
    let bridge = Arc::new(MockWebviewBridge::default());
    ctx.set_webview_bridge(Arc::clone(&bridge) as Arc<dyn WebviewHostBridge>);

    let summary = rt.block_on(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Antigravity,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: "/tmp/agy-webview".to_owned(),
        title: Some("Antigravity Panel".to_owned()),
    }));
    let sid = summary.id.clone();
    let native_id = "00000000-aaaa-4bbb-8ccc-333333333333";
    rt.block_on(
        ctx.session_manager
            .bind_external_id(&sid, native_id.to_owned()),
    )
    .unwrap();

    ctx.open_or_focus_agent_session_tab(sid.clone()).unwrap();
    bridge.set_status(
        sid.clone(),
        WebviewTabStatus::Ready {
            webview_id: "wv-agy".to_owned(),
            extension_id: "google.google-antigravity".to_owned(),
        },
    );
    assert_eq!(
        ctx.list_active_sessions()[0].activity,
        ActiveSessionActivity::WaitingInput
    );

    // Live external activity arrives for the bound native ID -> upgrades Ready WebView to Streaming + PID!
    rt.block_on(ctx.session_manager.set_local_external_activity(vec![
        LocalLiveSessionActivity {
            session: DiscoveredSession {
                engine: EngineKind::Antigravity,
                external_session_id: native_id.to_owned(),
                title: "Antigravity Panel".to_owned(),
                cwd: "/tmp/agy-webview".to_owned(),
                created_at_ms: 1_000,
                updated_at_ms: 50_000,
                source_path: None,
            },
            pid: Some(15116),
            last_activity_at_ms: 88_888,
        },
    ]));

    let active = ctx.list_active_sessions();
    assert_eq!(active.len(), 1, "must not duplicate bound WebView session");
    assert_eq!(active[0].session_id, sid);
    assert_eq!(active[0].activity, ActiveSessionActivity::Streaming);
    assert_eq!(active[0].pid, Some(15116));
    assert!(active[0].last_activity_at_ms >= 88_888);

    // Once external turn ends, Ready WebView returns to WaitingInput and permanent delete disposes it.
    rt.block_on(ctx.session_manager.set_local_external_activity(Vec::new()));
    assert_eq!(
        ctx.list_active_sessions()[0].activity,
        ActiveSessionActivity::WaitingInput
    );
    ctx.delete_session_permanently(&sid, false).unwrap();
    assert!(bridge.state.lock().unwrap().closed.contains(&sid));
    assert!(ctx.list_active_sessions().is_empty());
}

#[test]
fn codex_external_writer_opens_read_only_webview_and_unlocks_cleanly_after_release() {
    use aexus_session::{DiscoveredSession, LocalLiveSessionActivity, discovered_session_id};

    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());
    let bridge = Arc::new(MockWebviewBridge::default());
    ctx.set_webview_bridge(Arc::clone(&bridge) as Arc<dyn WebviewHostBridge>);

    let codex_uuid = "00000000-1111-4222-8333-444444444444";
    rt.block_on(ctx.session_manager.set_local_external_activity(vec![
        LocalLiveSessionActivity {
            session: DiscoveredSession {
                engine: EngineKind::Codex,
                external_session_id: codex_uuid.to_owned(),
                title: "External Codex Turn".to_owned(),
                cwd: "/tmp/codex-ro".to_owned(),
                created_at_ms: 1_000,
                updated_at_ms: 20_000,
                source_path: None,
            },
            pid: Some(97576),
            last_activity_at_ms: 30_000,
        },
    ]));
    let codex_sid = discovered_session_id(EngineKind::Codex, codex_uuid);

    // Opening while external Codex turn is active routes safely into read-only WebView.
    ctx.open_or_focus_agent_session_tab(codex_sid.clone()).unwrap();
    bridge.set_status(
        codex_sid.clone(),
        WebviewTabStatus::Ready {
            webview_id: "wv-codex".to_owned(),
            extension_id: "openai.chatgpt".to_owned(),
        },
    );
    assert!(ctx.is_codex_read_only_tab(&codex_sid));
    assert!(!ctx.can_resume_read_only_codex(&codex_sid));
    assert_eq!(
        bridge.state.lock().unwrap().opened_read_only.last(),
        Some(&(codex_sid.clone(), true))
    );
    let snap = &ctx.list_active_sessions()[0];
    assert_eq!(snap.activity, ActiveSessionActivity::Streaming);
    assert_eq!(snap.pid, Some(97576));
    assert!(snap.externally_managed);

    // Switching to CLI terminal is blocked while external writer is active.
    ctx.set_session_cli_terminal_mode(&codex_sid, true);
    assert!(!ctx.is_session_forced_cli_terminal(&codex_sid));

    // External Codex turn finishes & writer releases -> can_resume flips true immediately,
    // and re-focusing upgrades the WebView to interactive (read_only == false).
    rt.block_on(ctx.session_manager.set_local_external_activity(Vec::new()));
    assert!(ctx.can_resume_read_only_codex(&codex_sid));
    ctx.open_or_focus_agent_session_tab(codex_sid.clone()).unwrap();
    assert!(!ctx.is_codex_read_only_tab(&codex_sid));
    assert_eq!(
        bridge.state.lock().unwrap().opened_read_only.last(),
        Some(&(codex_sid, false))
    );
}
