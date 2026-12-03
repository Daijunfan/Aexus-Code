//! Coalesced zero-cascade [`UiRefreshEvent`] broadcast dispatch for [`super::AexusWorkbench`].
//!
//! Absorbs all 19 [`UiRefreshEvent`] variants on a single Tokio worker, hot-reloads clean open
//! documents on external disk writes, and invalidates ONLY the affected leaf entities.

use std::collections::HashMap;
use std::sync::Arc;

use aexus_contract::{CenterViewKind, ResourceId, SessionId, SessionSummary};
use aexus_session::SessionListFilter;
use gpui::Context;

use super::AexusWorkbench;
use crate::state::{UiRefreshEvent, WorkbenchContext};

#[derive(Default, Clone)]
pub(super) struct DirtyBatch {
    pub layout: bool,
    pub theme: bool,
    pub workspace: bool,
    pub workspace_selection: bool,
    pub editor: bool,
    pub cursor_only: bool,
    pub review: bool,
    pub hosts: bool,
    pub open_cloud_hosts: bool,
    pub terminal: bool,
    pub session: bool,
    pub active_sessions: bool,
    pub activity_bar: bool,
    pub surface: bool,
    pub quit: bool,
    pub zoom_changed: bool,
    pub focus_active_sessions: bool,
    pub add_project_remote: Option<bool>,
    pub agent_pty_session: Option<SessionId>,
}

impl DirtyBatch {
    pub(super) fn absorb(&mut self, ev: UiRefreshEvent) {
        match ev {
            UiRefreshEvent::LayoutChanged => self.layout = true,
            UiRefreshEvent::ThemeChanged => self.theme = true,
            UiRefreshEvent::WorkspaceChanged => self.workspace = true,
            UiRefreshEvent::WorkspaceSelectionChanged => self.workspace_selection = true,
            UiRefreshEvent::EditorChanged => self.editor = true,
            UiRefreshEvent::CursorStatusChanged => self.cursor_only = true,
            UiRefreshEvent::ReviewChanged => self.review = true,
            UiRefreshEvent::HostsChanged => self.hosts = true,
            UiRefreshEvent::OpenCloudHostsView => {
                self.hosts = true;
                self.open_cloud_hosts = true;
            }
            UiRefreshEvent::TerminalChanged => self.terminal = true,
            UiRefreshEvent::SessionChanged => self.session = true,
            UiRefreshEvent::SurfaceChanged => self.surface = true,
            UiRefreshEvent::QuitRequested => self.quit = true,
            UiRefreshEvent::AgentPtyChanged(sid) => {
                self.agent_pty_session = Some(sid);
                self.active_sessions = true;
            }
            UiRefreshEvent::ActiveSessionsChanged => self.active_sessions = true,
            UiRefreshEvent::ActivityBarChanged => self.activity_bar = true,
            UiRefreshEvent::AddProjectRequested { remote } => {
                self.add_project_remote = Some(remote);
            }
            UiRefreshEvent::SessionLifecycleChanged { .. } => {
                self.session = true;
                self.active_sessions = true;
                self.workspace = true;
            }
            UiRefreshEvent::FocusActiveSessionsRequested => {
                self.focus_active_sessions = true;
            }
            UiRefreshEvent::ZoomChanged(_) => {
                self.zoom_changed = true;
                self.layout = true;
            }
        }
    }
}

/// Spawns the single coalesced Tokio -> GPUI event bridge driving [`AexusWorkbench::apply_dirty_batch`].
pub(super) fn spawn_workbench_event_bridge(
    ctx: &Arc<WorkbenchContext>,
    cx: &mut Context<AexusWorkbench>,
) {
    let (async_tx, mut async_rx) = tokio::sync::mpsc::unbounded_channel::<DirtyBatch>();
    let mut ui_rx = ctx.refresh_tx.subscribe();
    let docs_for_sync = Arc::clone(&ctx.doc_store);

    ctx.tokio_rt.spawn(async move {
        loop {
            let mut batch = match ui_rx.recv().await {
                Ok(ev) => {
                    let mut b = DirtyBatch::default();
                    b.absorb(ev);
                    b
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => DirtyBatch {
                    layout: true,
                    editor: true,
                    terminal: true,
                    session: true,
                    active_sessions: true,
                    ..Default::default()
                },
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };

            loop {
                match ui_rx.try_recv() {
                    Ok(ev) => batch.absorb(ev),
                    Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => {
                        batch.layout = true;
                        batch.editor = true;
                        batch.terminal = true;
                        batch.session = true;
                        batch.active_sessions = true;
                        break;
                    }
                    Err(
                        tokio::sync::broadcast::error::TryRecvError::Empty
                        | tokio::sync::broadcast::error::TryRecvError::Closed,
                    ) => break,
                }
            }

            if batch.workspace || batch.review {
                let docs_clone = Arc::clone(&docs_for_sync);
                let refreshed =
                    tokio::task::spawn_blocking(move || docs_clone.sync_external_changes())
                        .await
                        .unwrap_or_default();
                if !refreshed.is_empty() {
                    batch.editor = true;
                }
            }

            let is_quit = batch.quit;
            if async_tx.send(batch).is_err() || is_quit {
                break;
            }
        }
    });

    cx.spawn(async move |this, cx| {
        while let Some(batch) = async_rx.recv().await {
            if batch.quit {
                let _ = cx.update(|app| app.quit());
                break;
            }
            let ok = this
                .update(cx, |workbench, cx| {
                    workbench.apply_dirty_batch(batch, cx);
                })
                .is_ok();
            if !ok {
                break;
            }
        }
    })
    .detach();
}

impl AexusWorkbench {
    pub(super) fn refresh_session_summaries(&mut self, cx: &mut Context<Self>) {
        self.session_refresh_seq = self.session_refresh_seq.wrapping_add(1);
        let req_seq = self.session_refresh_seq;
        let sessions = Arc::clone(&self.ctx.session_manager);
        let tokio_rt = self.ctx.tokio_rt.clone();

        cx.spawn(async move |this, cx| {
            let list = tokio_rt
                .spawn(async move {
                    sessions
                        .list_filtered(SessionListFilter {
                            include_hidden: true,
                            ..Default::default()
                        })
                        .await
                })
                .await
                .unwrap_or_default();

            let _ = this.update(cx, |wb, cx| {
                if wb.session_refresh_seq != req_seq {
                    return;
                }
                let snap = wb.ctx.set_cached_sessions(list);
                wb.session_summaries = snap
                    .iter()
                    .cloned()
                    .map(|s| (s.id.clone(), s))
                    .collect::<HashMap<SessionId, SessionSummary>>();
                wb.omni_jump
                    .update(cx, |oj, cx| oj.apply_session_snapshot(Arc::clone(&snap), cx));
                wb.sidebar.update(cx, |s, cx| {
                    s.rebuild_ade_items_with_cx(cx);
                    cx.notify();
                });
                wb.ade_active_sessions_view.update(cx, |v, cx| v.refresh(cx));
                wb.ide_sessions_launcher_view.update(cx, |v, cx| v.refresh(cx));
                wb.titlebar.update(cx, |_, cx| cx.notify());
                wb.status_bar.update(cx, |_, cx| cx.notify());
                wb.activity_bar.update(cx, |_, cx| cx.notify());
                let has_session_surface = wb.ctx.center_tabs().iter().any(|t| t.is_session())
                    || matches!(wb.ctx.active_center_view(), CenterViewKind::Session { .. });
                if has_session_surface {
                    wb.agent_pty_host.update(cx, |_, cx| cx.notify());
                }
                if has_session_surface || wb.ctx.workbench_overlay().is_some() {
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(super) fn sync_external_layout_state(&mut self, cx: &mut Context<Self>) -> bool {
        let layout = self.ctx.layout_state();
        let mem = layout.active_memory();
        let mode = layout.mode;
        let active_view = mem.active_center_view.clone();
        let active_tab_uri = mem.active_tab_uri.clone();
        let mut mutated = false;

        if self.last_observed_mode != Some(mode) {
            let had_prev = self.last_observed_mode.is_some();
            self.last_observed_mode = Some(mode);
            if had_prev
                && active_view == CenterViewKind::Editor
                && let Some(ref uri) = active_tab_uri
                && let Ok(res) = ResourceId::from_uri(uri)
                && let Some(doc_id) = self.ctx.doc_store.find_by_resource(&res)
                && self.ctx.doc_store.active_document().as_ref() != Some(&doc_id)
            {
                let _ = self.ctx.doc_store.set_active(&doc_id);
                self.pending_sync_active_doc = true;
                mutated = true;
            }
        }

        let _ = cx;
        mutated
    }

    pub(super) fn apply_dirty_batch(&mut self, batch: DirtyBatch, cx: &mut Context<Self>) {
        let mut notify_root = false;

        if batch.editor {
            self.ctx.finish_pending_remote_document_saves();
        }

        if batch.open_cloud_hosts {
            self.ctx.open_cloud_hosts_tab();
            notify_root = true;
        }
        if let Some(remote) = batch.add_project_remote {
            self.pending_add_project = Some(remote);
            notify_root = true;
        }
        if batch.focus_active_sessions {
            self.pending_focus_active_sessions = true;
            notify_root = true;
        }
        if batch.agent_pty_session.is_some() {
            // ONLY notify `agent_pty_host` (NEVER force `open_or_focus_session` here — avoids
            // C-1 / C-4 infinite re-open & focus-steal loop when switching tabs or exiting PTY!).
            self.agent_pty_host.update(cx, |_, cx| cx.notify());
            notify_root = true;
        }
        if (batch.layout || batch.editor || batch.surface) && self.sync_external_layout_state(cx) {
            notify_root = true;
        }

        if batch.workspace {
            self.ctx.sync_git_branch_quiet();
            self.ade_active_sessions_view.update(cx, |v, cx| v.refresh(cx));
            self.ide_sessions_launcher_view.update(cx, |v, cx| v.refresh(cx));
            self.titlebar.update(cx, |_, cx| cx.notify());
            self.status_bar.update(cx, |_, cx| cx.notify());
            notify_root = true;
        } else if batch.workspace_selection {
            self.ade_active_sessions_view.update(cx, |v, cx| v.refresh(cx));
            self.ide_sessions_launcher_view.update(cx, |v, cx| v.refresh(cx));
            self.titlebar.update(cx, |_, cx| cx.notify());
            self.status_bar.update(cx, |_, cx| cx.notify());
            notify_root = true;
        }

        if batch.review {
            self.multibuffer_view.update(cx, |m, cx| m.refresh(cx));
            self.activity_bar.update(cx, |_, cx| cx.notify());
        }

        if batch.active_sessions {
            self.sidebar.update(cx, |s, cx| {
                s.rebuild_ade_items_with_cx(cx);
                cx.notify();
            });
            self.ade_active_sessions_view.update(cx, |v, cx| v.refresh(cx));
            self.ide_sessions_launcher_view.update(cx, |v, cx| v.refresh(cx));
            self.titlebar.update(cx, |_, cx| cx.notify());
            self.activity_bar.update(cx, |_, cx| cx.notify());
            self.status_bar.update(cx, |_, cx| cx.notify());
            let has_session_surface = self.ctx.center_tabs().iter().any(|t| t.is_session())
                || matches!(self.ctx.active_center_view(), CenterViewKind::Session { .. });
            if has_session_surface {
                self.agent_pty_host.update(cx, |_, cx| cx.notify());
                notify_root = true;
            }
        }

        if batch.session {
            self.refresh_session_summaries(cx);
        }

        if batch.editor {
            self.record_active_doc_mru();
            if let Some(prev_id) = self.ctx.doc_store.preview_document()
                && self.is_doc_dirty(&prev_id)
            {
                self.ctx.pin_tab(&prev_id);
            }
            self.pending_sync_active_doc = true;
            self.editor_view.update(cx, |_, cx| cx.notify());
            self.sidebar.update(cx, |_, cx| cx.notify());
            self.status_bar.update(cx, |_, cx| cx.notify());
            notify_root = true;
        } else if batch.cursor_only {
            self.status_bar.update(cx, |_, cx| cx.notify());
        }

        if batch.terminal {
            self.terminal_grid.update(cx, |_, cx| cx.notify());
        }

        if batch.hosts {
            self.cloud_hosts_view.update(cx, |c, cx| c.refresh(cx));
            self.status_bar.update(cx, |_, cx| cx.notify());
        }

        if batch.surface {
            if let Ok(host) = self.ctx.surface_host.lock() {
                let unmounted: Vec<CenterViewKind> = self
                    .ctx
                    .open_special_tabs()
                    .into_iter()
                    .filter(|k| match k {
                        CenterViewKind::Surface { surface_id } => !host.is_mounted(surface_id),
                        _ => false,
                    })
                    .collect();
                drop(host);
                for kind in unmounted {
                    self.ctx.close_special_tab(kind);
                }
            }
            self.surface_view.update(cx, |_, cx| cx.notify());
            notify_root = true;
        }

        if batch.activity_bar {
            self.activity_bar.update(cx, |_, cx| cx.notify());
            notify_root = true;
        }

        if batch.layout || batch.theme || batch.zoom_changed {
            self.activity_bar.update(cx, |_, cx| cx.notify());
            self.titlebar.update(cx, |_, cx| cx.notify());
            self.sidebar.update(cx, |_, cx| cx.notify());
            self.editor_view.update(cx, |_, cx| cx.notify());
            self.agent_pty_host.update(cx, |_, cx| cx.notify());
            self.multibuffer_view.update(cx, |_, cx| cx.notify());
            self.cloud_hosts_view.update(cx, |_, cx| cx.notify());
            self.terminal_grid.update(cx, |_, cx| cx.notify());
            self.ade_active_sessions_view.update(cx, |_, cx| cx.notify());
            self.ide_sessions_launcher_view.update(cx, |_, cx| cx.notify());
            self.status_bar.update(cx, |_, cx| cx.notify());
            notify_root = true;
        }

        if notify_root {
            cx.notify();
        }
    }
}
