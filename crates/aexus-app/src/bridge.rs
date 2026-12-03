//! Clean `AexusRuntime` <-> `WorkbenchContext` construction factory and `RuntimeUiEvent`
//! to `UiRefreshEvent` bridge (eliminating raw 36-field struct literals).

use std::sync::Arc;

use aexus_cli::{AexusRuntime, RuntimeUiEvent};
use aexus_contract::{CenterViewKind, PanelId, SessionId};
use aexus_ui::state::{CenterTabEntry, FocusTarget};
use aexus_ui::{UiRefreshEvent, WorkbenchContext, WorkbenchContextInit};
use tokio::sync::broadcast;

const UI_EVENTS_CHANNEL_CAPACITY: usize = 512;

/// Constructs a hydrated [`WorkbenchContext`] sharing exact runtime service `Arc`s with
/// [`AexusRuntime`], wired with window-size reporting and initial Git branch state.
pub fn create_workbench_context(
    runtime: &Arc<AexusRuntime>,
    tokio_handle: tokio::runtime::Handle,
) -> (WorkbenchContext, broadcast::Sender<UiRefreshEvent>) {
    let initial_pending_jump_col = runtime
        .jump_to_col_request
        .write()
        .ok()
        .and_then(|mut slot| slot.take());

    let (ui_events_tx, _) = broadcast::channel::<UiRefreshEvent>(UI_EVENTS_CHANNEL_CAPACITY);

    let ctx = WorkbenchContext::new(WorkbenchContextInit {
        store: Arc::clone(&runtime.store),
        doc_store: Arc::clone(&runtime.docs),
        remote_service: Arc::clone(&runtime.remote),
        terminal_registry: Arc::clone(&runtime.terminals),
        session_manager: Arc::clone(&runtime.sessions),
        surface_host: Arc::clone(&runtime.surfaces),
        review_basket: Arc::clone(&runtime.review_basket),
        multibuffer: Arc::clone(&runtime.multibuffer),
        layout: Arc::clone(&runtime.layout),
        workspaces: Arc::clone(&runtime.workspaces),
        active_workspace: Arc::clone(&runtime.active_workspace),
        active_host: Arc::clone(&runtime.active_host),
        focus_editor_seq: Arc::clone(&runtime.focus_editor_seq),
        jump_to_line_request: Arc::clone(&runtime.jump_to_line_request),
        refresh_tx: ui_events_tx.clone(),
        tokio_rt: tokio_handle,
        initial_pending_jump_col,
    });

    let runtime_for_size = Arc::clone(runtime);
    ctx.set_window_size_sink(Arc::new(move |w, h| {
        runtime_for_size.set_window_size(w, h);
    }));
    ctx.refresh_git_branch();

    (ctx, ui_events_tx)
}

/// Maps stateless `RuntimeUiEvent` variants 1:1 onto [`UiRefreshEvent`].
///
/// Stateful coordination variants (`OpenCenterSession`, `DetachCenterSession`, `FocusChanged`)
/// are handled directly by [`apply_runtime_ui_event`] so `WorkbenchContext` state stays atomic.
pub fn map_direct_runtime_ui_event(event: &RuntimeUiEvent) -> Option<UiRefreshEvent> {
    match event {
        RuntimeUiEvent::LayoutChanged => Some(UiRefreshEvent::LayoutChanged),
        RuntimeUiEvent::ThemeChanged => Some(UiRefreshEvent::ThemeChanged),
        RuntimeUiEvent::WorkspaceChanged => Some(UiRefreshEvent::WorkspaceChanged),
        RuntimeUiEvent::EditorChanged => Some(UiRefreshEvent::EditorChanged),
        RuntimeUiEvent::ReviewChanged => Some(UiRefreshEvent::ReviewChanged),
        RuntimeUiEvent::HostsChanged => Some(UiRefreshEvent::HostsChanged),
        RuntimeUiEvent::TerminalChanged => Some(UiRefreshEvent::TerminalChanged),
        RuntimeUiEvent::SessionChanged => Some(UiRefreshEvent::SessionChanged),
        RuntimeUiEvent::SurfaceChanged => Some(UiRefreshEvent::SurfaceChanged),
        RuntimeUiEvent::OpenCloudHostsView => Some(UiRefreshEvent::OpenCloudHostsView),
        RuntimeUiEvent::ZoomChanged(percent) => Some(UiRefreshEvent::ZoomChanged(*percent)),
        RuntimeUiEvent::QuitRequested => Some(UiRefreshEvent::QuitRequested),
        RuntimeUiEvent::OpenCenterSession(_)
        | RuntimeUiEvent::DetachCenterSession(_)
        | RuntimeUiEvent::FocusChanged(_) => None,
    }
}

/// Applies a single [`RuntimeUiEvent`] into `ctx` and broadcasts the corresponding [`UiRefreshEvent`]s.
pub fn apply_runtime_ui_event(ctx: &WorkbenchContext, event: RuntimeUiEvent) {
    match &event {
        RuntimeUiEvent::LayoutChanged => {
            sync_center_view_from_layout(ctx);
        }
        RuntimeUiEvent::ThemeChanged => {
            if let Some(wv) = ctx.webview_bridge() {
                wv.set_theme(ctx.theme(), ctx.theme_kind());
            }
        }
        RuntimeUiEvent::WorkspaceChanged => {
            ctx.reload_workspaces_from_store();
            if let Some(wv) = ctx.webview_bridge() {
                let folders: Vec<(String, String)> = ctx
                    .workspaces()
                    .into_iter()
                    .map(|w| (w.name, w.root.path))
                    .collect();
                wv.set_workspace_folders(folders);
            }
        }
        _ => {}
    }

    if let Some(mapped) = map_direct_runtime_ui_event(&event) {
        let also_active_sessions = matches!(
            event,
            RuntimeUiEvent::SessionChanged | RuntimeUiEvent::TerminalChanged
        );
        ctx.notify_ui(mapped);
        if also_active_sessions {
            ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        }
        return;
    }

    match event {
        RuntimeUiEvent::OpenCenterSession(session_id) => {
            sync_open_center_session(ctx, session_id);
        }
        RuntimeUiEvent::DetachCenterSession(session_id) => {
            sync_detach_center_session(ctx, &session_id);
        }
        RuntimeUiEvent::FocusChanged(panel) => {
            match panel {
                Some(PanelId::Left) => ctx.request_focus(FocusTarget::LeftSidebar),
                Some(PanelId::Bottom) => ctx.request_terminal_focus(),
                Some(PanelId::Right) => ctx.request_focus_active_sessions(),
                None => match ctx.active_center_view() {
                    CenterViewKind::Session { .. } => {
                        ctx.request_focus(FocusTarget::AgentPtyTab);
                    }
                    CenterViewKind::CloudHosts => {
                        ctx.request_focus(FocusTarget::CloudHosts);
                    }
                    CenterViewKind::Multibuffer | CenterViewKind::MultiDiff => {
                        ctx.request_focus(FocusTarget::Multibuffer);
                    }
                    CenterViewKind::Editor | CenterViewKind::Surface { .. } => {
                        ctx.request_editor_focus();
                    }
                },
            }
            ctx.notify_ui(UiRefreshEvent::LayoutChanged);
        }
        _ => {}
    }
}

fn sync_center_view_from_layout(ctx: &WorkbenchContext) {
    let active_view = ctx.active_center_view();
    if let Ok(mut ui) = ctx.ui_state.write() {
        if let Some(entry) = CenterTabEntry::special(active_view.clone()) {
            ui.center_tabs.ensure(entry);
        }
        ui.active_center_session = match active_view {
            CenterViewKind::Session { session_id } => Some(session_id),
            _ => None,
        };
    }
}

fn sync_open_center_session(ctx: &WorkbenchContext, session_id: SessionId) {
    if ctx
        .open_or_focus_agent_session_tab_with_focus(session_id.clone(), true)
        .is_ok()
    {
        return;
    }
    let kind = CenterViewKind::Session {
        session_id: session_id.clone(),
    };
    if let Ok(mut layout) = ctx.layout.write()
        && layout.active_memory().active_center_view != kind
    {
        layout.active_memory_mut().active_center_view = kind;
        layout.bump_epoch();
    }
    if let Ok(mut ui) = ctx.ui_state.write() {
        ui.center_tabs
            .ensure(CenterTabEntry::session(session_id.clone()));
        ui.active_center_session = Some(session_id.clone());
        ui.focus_agent_pty_seq = ui.focus_agent_pty_seq.saturating_add(1);
    }
    ctx.set_focused_target(FocusTarget::AgentPtyTab);
    ctx.notify_ui(UiRefreshEvent::AgentPtyChanged(session_id));
    ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
    ctx.notify_ui(UiRefreshEvent::SessionChanged);
    ctx.notify_ui(UiRefreshEvent::LayoutChanged);
}

fn stripped_external_tail(raw: &str) -> Option<&str> {
    let rest = raw.strip_prefix("ext:")?;
    let tail = rest.rsplit(':').next().unwrap_or(rest);
    (!tail.is_empty()).then_some(tail)
}

/// Matches exact `SessionId`s as well as `ext:<engine>:<id>` / `ext:<host>:<engine>:<id>` /
/// `ext:<id>` against bare `<id>` forms (fixing `C-1` on external discovered sessions).
fn session_ids_match(a: &SessionId, b: &SessionId) -> bool {
    if a == b {
        return true;
    }
    let sa = a.as_str();
    let sb = b.as_str();
    let ta = stripped_external_tail(sa);
    let tb = stripped_external_tail(sb);
    match (ta, tb) {
        (Some(x), Some(y)) => {
            let unqualified = |id: &str| id.strip_prefix("ext:").is_some_and(|rest| !rest.contains(':'));
            x == y && (unqualified(sa) || unqualified(sb))
        }
        (Some(x), None) => x == sb,
        (None, Some(y)) => sa == y,
        (None, None) => false,
    }
}

fn sync_detach_center_session(ctx: &WorkbenchContext, session_id: &SessionId) {
    let active_view_before = ctx.active_center_view();
    let cached = ctx.cached_sessions();
    let tabs = ctx.center_tabs();
    let active_id = match &active_view_before {
        CenterViewKind::Session { session_id } => Some(session_id),
        _ => None,
    };
    // Canonical IDs must never be widened back to a bare external ID: the
    // same native ID can exist on two engines or hosts.
    let exact = cached.iter().any(|s| &s.id == session_id)
        || tabs.iter().any(|t| t.as_session() == Some(session_id))
        || active_id == Some(session_id);
    let mut candidate_ids = vec![session_id.clone()];
    if !exact {
        let mut aliases = Vec::new();
        for summary in cached.iter() {
            // Qualified external IDs only match by their full identity.
            let matches_external = summary.external_session_id.as_deref()
                .is_some_and(|ext| ext == session_id.as_str());
            if session_ids_match(&summary.id, session_id) || matches_external {
                if !aliases.contains(&summary.id) {
                    aliases.push(summary.id.clone());
                }
            }
        }
        for sid in tabs.iter().filter_map(|t| t.as_session()).chain(active_id) {
            if session_ids_match(sid, session_id) && !aliases.contains(sid) {
                aliases.push(sid.clone());
            }
        }
        if aliases.len() > 1 {
            tracing::warn!(target: "aexus_app::bridge", session_id = %session_id.as_str(),
                "ambiguous external session ID; refusing to detach unrelated tabs");
            ctx.set_status_notice("Ambiguous session ID; select the exact session to close.", true);
            return;
        }
        candidate_ids.extend(aliases);
    }

    let matches_target = |sid: &SessionId| candidate_ids.contains(sid);
    let (fallback, active_ui_was_detached) = if let Ok(mut ui) = ctx.ui_state.write() {
        let matching_entries: Vec<CenterTabEntry> = ui
            .center_tabs
            .as_slice()
            .iter()
            .filter(|entry| entry.as_session().is_some_and(&matches_target))
            .cloned()
            .collect();
        let mut first_idx = None;
        for entry in matching_entries {
            if let Some(idx) = ui.center_tabs.remove(&entry)
                && first_idx.is_none()
            {
                first_idx = Some(idx);
            }
        }
        let active_ui_was_detached = ui
            .active_center_session
            .as_ref()
            .is_some_and(&matches_target);
        if active_ui_was_detached {
            ui.active_center_session = None;
        }
        let fb = match first_idx {
            Some(idx) => ui.center_tabs.next_after_close(idx),
            None => ui.center_tabs.as_slice().last().cloned(),
        };
        (fb, active_ui_was_detached)
    } else {
        (None, false)
    };

    // The IPC SessionDetachUi command changes the shared layout to Editor
    // before emitting DetachCenterSession. The UI's active session is the
    // remaining evidence that the detached tab was selected. Do not use
    // this fallback when a different session or special view is now active.
    let current_view = ctx.active_center_view();
    let current_is_detached = matches!(
        &current_view,
        CenterViewKind::Session { session_id: cur } if matches_target(cur)
    );
    let ipc_reset_to_editor = matches!(current_view, CenterViewKind::Editor)
        && active_ui_was_detached;
    if current_is_detached || ipc_reset_to_editor {
        match fallback {
            Some(CenterTabEntry::Document(doc_id)) => {
                let _ = ctx.doc_store.set_active(&doc_id);
                let uri = ctx
                    .doc_store
                    .get(&doc_id)
                    .and_then(|b| b.read().ok().map(|g| g.resource().to_uri()));
                if let Ok(mut ui) = ctx.ui_state.write() {
                    ui.active_center_session = None;
                }
                if let Ok(mut layout) = ctx.layout.write() {
                    let mem = layout.active_memory_mut();
                    mem.active_center_view = CenterViewKind::Editor;
                    mem.active_tab_uri = uri;
                    layout.bump_epoch();
                }
                ctx.request_editor_focus();
            }
            Some(CenterTabEntry::Special(next_kind)) => {
                let next_focus = match &next_kind {
                    CenterViewKind::Session { session_id: next_sid } => {
                        if let Ok(mut ui) = ctx.ui_state.write() {
                            ui.active_center_session = Some(next_sid.clone());
                        }
                        FocusTarget::AgentPtyTab
                    }
                    CenterViewKind::CloudHosts => {
                        if let Ok(mut ui) = ctx.ui_state.write() {
                            ui.active_center_session = None;
                        }
                        FocusTarget::CloudHosts
                    }
                    CenterViewKind::Multibuffer | CenterViewKind::MultiDiff => {
                        if let Ok(mut ui) = ctx.ui_state.write() {
                            ui.active_center_session = None;
                        }
                        FocusTarget::Multibuffer
                    }
                    _ => {
                        if let Ok(mut ui) = ctx.ui_state.write() {
                            ui.active_center_session = None;
                        }
                        FocusTarget::Workbench
                    }
                };
                if let Ok(mut layout) = ctx.layout.write() {
                    layout.active_memory_mut().active_center_view = next_kind;
                    layout.bump_epoch();
                }
                ctx.request_focus(next_focus);
            }
            None => {
                if let Ok(mut ui) = ctx.ui_state.write() {
                    ui.active_center_session = None;
                }
                if let Ok(mut layout) = ctx.layout.write() {
                    let mem = layout.active_memory_mut();
                    mem.active_center_view = CenterViewKind::Editor;
                    mem.active_tab_uri = None;
                    layout.bump_epoch();
                }
                ctx.request_editor_focus();
            }
        }
        ctx.persist_layout();
    }

    if let Some(bridge) = ctx.webview_bridge() {
        for cid in &candidate_ids {
            bridge.close_session(cid);
        }
    }

    // Deliberately avoid `AgentPtyChanged(sid)` here because `AexusWorkbench` treats that
    // variant as a status update / focus trigger.
    ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
    ctx.notify_ui(UiRefreshEvent::SessionChanged);
    ctx.notify_ui(UiRefreshEvent::EditorChanged);
    ctx.notify_ui(UiRefreshEvent::LayoutChanged);
}

fn flush_pending_jump_col(runtime: &AexusRuntime, ctx: &WorkbenchContext) {
    if let Ok(mut col_slot) = runtime.jump_to_col_request.write()
        && let Some(col) = col_slot.take()
        && let Ok(mut ui) = ctx.ui_state.write()
    {
        ui.cursor_status.pending_jump_col = Some(col);
    }
}

/// Spawns the lightweight background Tokio task forwarding [`RuntimeUiEvent`] broadcasts
/// from `runtime` into `ctx` without extra OS threads or polling.
pub fn spawn_runtime_event_bridge(
    runtime: Arc<AexusRuntime>,
    ctx: WorkbenchContext,
    tokio_handle: &tokio::runtime::Handle,
) {
    let mut runtime_rx = runtime.subscribe_ui_events();
    tokio_handle.spawn(async move {
        ctx.refresh_cached_sessions_async().await;
        ctx.notify_ui(UiRefreshEvent::SessionChanged);
        ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        loop {
            match runtime_rx.recv().await {
                Ok(ev) => {
                    flush_pending_jump_col(&runtime, &ctx);
                    if matches!(ev, RuntimeUiEvent::SessionChanged) {
                        ctx.refresh_cached_sessions_async().await;
                    }
                    apply_runtime_ui_event(&ctx, ev);
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    tracing::debug!(target: "aexus_app::bridge", skipped,
                        "runtime UI event receiver lagged; reconciling shared state");
                    flush_pending_jump_col(&runtime, &ctx);
                    ctx.refresh_cached_sessions_async().await;
                    sync_center_view_from_layout(&ctx);
                    ctx.reload_workspaces_from_store();
                    ctx.notify_ui(UiRefreshEvent::WorkspaceChanged);
                    ctx.notify_ui(UiRefreshEvent::LayoutChanged);
                    ctx.notify_ui(UiRefreshEvent::SessionChanged);
                    ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
                }
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_all_direct_runtime_ui_events() {
        assert_eq!(
            map_direct_runtime_ui_event(&RuntimeUiEvent::LayoutChanged),
            Some(UiRefreshEvent::LayoutChanged)
        );
        assert_eq!(
            map_direct_runtime_ui_event(&RuntimeUiEvent::ThemeChanged),
            Some(UiRefreshEvent::ThemeChanged)
        );
        assert_eq!(
            map_direct_runtime_ui_event(&RuntimeUiEvent::OpenCloudHostsView),
            Some(UiRefreshEvent::OpenCloudHostsView)
        );
        assert_eq!(
            map_direct_runtime_ui_event(&RuntimeUiEvent::ZoomChanged(120)),
            Some(UiRefreshEvent::ZoomChanged(120))
        );
        assert_eq!(
            map_direct_runtime_ui_event(&RuntimeUiEvent::QuitRequested),
            Some(UiRefreshEvent::QuitRequested)
        );
        assert_eq!(
            map_direct_runtime_ui_event(&RuntimeUiEvent::OpenCenterSession(SessionId::new("s-1"))),
            None
        );
        assert_eq!(
            map_direct_runtime_ui_event(&RuntimeUiEvent::DetachCenterSession(SessionId::new(
                "s-1"
            ))),
            None
        );
        assert_eq!(
            map_direct_runtime_ui_event(&RuntimeUiEvent::FocusChanged(Some(PanelId::Right))),
            None
        );
    }

    #[tokio::test]
    async fn applies_stateful_center_session_and_focus_runtime_events() {
        let rt_handle = tokio::runtime::Handle::current();
        let ctx = WorkbenchContext::for_test(rt_handle);
        let mut rx = ctx.subscribe_ui_events();
        let sid = SessionId::new("sess-bridge-1");

        apply_runtime_ui_event(&ctx, RuntimeUiEvent::OpenCenterSession(sid.clone()));
        assert_eq!(ctx.active_center_session(), Some(sid.clone()));
        assert_eq!(ctx.focused_target(), FocusTarget::AgentPtyTab);

        let mut saw_agent_pty = false;
        while let Ok(ev) = rx.try_recv() {
            if ev == UiRefreshEvent::AgentPtyChanged(sid.clone()) {
                saw_agent_pty = true;
            }
        }
        assert!(saw_agent_pty);

        apply_runtime_ui_event(&ctx, RuntimeUiEvent::DetachCenterSession(sid.clone()));
        assert_eq!(ctx.active_center_session(), None);
        while let Ok(ev) = rx.try_recv() {
            assert_ne!(
                ev,
                UiRefreshEvent::AgentPtyChanged(sid.clone()),
                "detach must not emit AgentPtyChanged which re-opens the tab"
            );
        }

        apply_runtime_ui_event(&ctx, RuntimeUiEvent::FocusChanged(Some(PanelId::Right)));
        assert_eq!(ctx.focused_target(), FocusTarget::RightSidebar);
    }

    #[tokio::test]
    async fn detach_normalizes_ext_ids_and_falls_back_cleanly() {
        let rt_handle = tokio::runtime::Handle::current();
        let ctx = WorkbenchContext::for_test(rt_handle);

        let doc_id = ctx.open_untitled_tab();
        let ext_sid = SessionId::new("ext:claude:uuid-4242");
        apply_runtime_ui_event(&ctx, RuntimeUiEvent::OpenCenterSession(ext_sid.clone()));
        assert_eq!(ctx.active_center_session(), Some(ext_sid.clone()));
        assert_eq!(
            ctx.active_center_view(),
            CenterViewKind::Session {
                session_id: ext_sid.clone()
            }
        );

        // Detach using stripped external ID — must remove `session:ext:claude:uuid-4242` and fall back to doc tab!
        apply_runtime_ui_event(
            &ctx,
            RuntimeUiEvent::DetachCenterSession(SessionId::new("uuid-4242")),
        );
        assert_eq!(ctx.active_center_session(), None);
        assert_eq!(ctx.active_center_view(), CenterViewKind::Editor);
        assert_eq!(ctx.doc_store.active_document(), Some(doc_id));
        assert!(
            ctx.center_tabs().iter().all(|t| !t.is_session()),
            "ext session tab must be removed on stripped-id detach"
        );
    }

    #[tokio::test]
    async fn focus_changed_and_workspace_collapsed_sync_from_runtime_events() {
        let rt_handle = tokio::runtime::Handle::current();
        let ctx = WorkbenchContext::for_test(rt_handle);
        let mut rx = ctx.subscribe_ui_events();

        // Focus Left / Bottom / Right / Editor advance matching focus seqs & emit LayoutChanged
        let ex0 = ctx.focus_explorer_seq();
        apply_runtime_ui_event(&ctx, RuntimeUiEvent::FocusChanged(Some(PanelId::Left)));
        assert!(ctx.focus_explorer_seq() > ex0);
        assert_eq!(ctx.focused_target(), FocusTarget::LeftSidebar);

        let term0 = ctx.focus_terminal_seq();
        apply_runtime_ui_event(&ctx, RuntimeUiEvent::FocusChanged(Some(PanelId::Bottom)));
        assert!(ctx.focus_terminal_seq() > term0);
        assert_eq!(ctx.focused_target(), FocusTarget::BottomPanel);

        let ed0 = ctx.focus_editor_seq();
        apply_runtime_ui_event(&ctx, RuntimeUiEvent::FocusChanged(None));
        assert!(ctx.focus_editor_seq() > ed0);
        assert_eq!(ctx.focused_target(), FocusTarget::Editor);

        let mut saw_layout = false;
        while let Ok(ev) = rx.try_recv() {
            if ev == UiRefreshEvent::LayoutChanged {
                saw_layout = true;
            }
        }
        assert!(saw_layout);

        // WorkspaceSetCollapsed persisted in SQLite reflects immediately on RuntimeUiEvent::WorkspaceChanged
        let ws_id = ctx
            .add_project(
                aexus_contract::ResourceId::remote(aexus_contract::HostId::new("box"), "/srv/app"),
                Some("App".to_owned()),
            )
            .unwrap();
        assert!(!ctx.is_workspace_collapsed(&ws_id));
        ctx.store.set_workspace_collapsed(&ws_id, true).unwrap();
        apply_runtime_ui_event(&ctx, RuntimeUiEvent::WorkspaceChanged);
        assert!(ctx.is_workspace_collapsed(&ws_id));
    }

    #[tokio::test]
    async fn session_and_terminal_runtime_events_fan_out_to_active_sessions() {
        let rt_handle = tokio::runtime::Handle::current();
        let ctx = WorkbenchContext::for_test(rt_handle);
        let mut rx = ctx.subscribe_ui_events();

        apply_runtime_ui_event(&ctx, RuntimeUiEvent::SessionChanged);
        let mut events = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            events.push(ev);
        }
        assert!(events.contains(&UiRefreshEvent::SessionChanged));
        assert!(events.contains(&UiRefreshEvent::ActiveSessionsChanged));

        apply_runtime_ui_event(&ctx, RuntimeUiEvent::TerminalChanged);
        events.clear();
        while let Ok(ev) = rx.try_recv() {
            events.push(ev);
        }
        assert!(events.contains(&UiRefreshEvent::TerminalChanged));
        assert!(events.contains(&UiRefreshEvent::ActiveSessionsChanged));
    }
}
