use std::collections::BTreeMap;
use std::time::Duration;

use aexus_contract::{CenterViewKind, HostId, SessionId, SessionState, WorkspaceId};
use aexus_session::SessionListFilter;
use serde_json::{Value, json};

use super::{AexusRuntime, RuntimeUiEvent, to_json};

impl AexusRuntime {
    pub(super) async fn exec_session_discover(
        &self,
        host: Option<String>,
        workspace_id: Option<WorkspaceId>,
        cwd: Option<String>,
        force: bool,
    ) -> Result<Value, String> {
        let resolved_ws = workspace_id
            .as_ref()
            .and_then(|sel| self.resolve_workspace_selector(sel.as_str()));
        let effective_cwd = cwd.or_else(|| resolved_ws.as_ref().map(|w| w.root.path.clone()));
        let effective_host = host.or_else(|| {
            resolved_ws
                .as_ref()
                .filter(|w| !w.root.is_local())
                .map(|w| w.root.host.as_str().to_owned())
        });

        let mut discovered_count = 0usize;
        let mut touched_remote = false;
        let mut errors = Vec::new();
        match effective_host
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            None | Some("local") => {
                discovered_count += self
                    .sessions
                    .discover_local_sessions_cached(effective_cwd.as_deref(), force)
                    .await;
                if self.discover_on_workspace_open {
                    let _ = self.sessions.refresh_running_external_sessions().await;
                }
            }
            Some("all") => {
                discovered_count += self
                    .sessions
                    .discover_local_sessions_cached(effective_cwd.as_deref(), force)
                    .await;
                if self.discover_on_workspace_open {
                    let _ = self.sessions.refresh_running_external_sessions().await;
                }
                for h in self.remote.list_hosts() {
                    self.sessions.register_host_spec(h.clone());
                    match self
                        .sessions
                        .discover_remote_sessions_cached(&h.id, effective_cwd.as_deref(), force)
                        .await
                    {
                        Ok(n) => {
                            discovered_count += n;
                            touched_remote = true;
                            if self.discover_on_workspace_open
                                && let Ok(Ok(live)) = tokio::time::timeout(
                                    Duration::from_millis(3_500),
                                    aexus_session::discover_remote_live_sessions(&h),
                                )
                                .await
                            {
                                let _ = self.sessions.update_remote_live_activity(&h.id, live).await;
                            }
                        }
                        Err(err) => errors.push(json!({ "host": h.id, "error": err })),
                    }
                }
            }
            Some(alias) => {
                let spec = self.resolve_host_id_or_alias(&HostId::new(alias))?;
                self.sessions.register_host_spec(spec.clone());
                match self
                    .sessions
                    .discover_remote_sessions_cached(&spec.id, effective_cwd.as_deref(), force)
                    .await
                {
                    Ok(n) => {
                        discovered_count += n;
                        touched_remote = true;
                        if self.discover_on_workspace_open
                            && let Ok(Ok(live)) = tokio::time::timeout(
                                Duration::from_millis(3_500),
                                aexus_session::discover_remote_live_sessions(&spec),
                            )
                            .await
                        {
                            let _ = self
                                .sessions
                                .update_remote_live_activity(&spec.id, live)
                                .await;
                        }
                    }
                    Err(err) => return Err(err),
                }
            }
        }

        if touched_remote {
            let remote_cache = self.sessions.snapshot_remote_discovered_cache().await;
            let _ = self
                .store
                .set_pref("aexus.remote_discovered_sessions.v1", &remote_cache);
        }

        let all = self
            .sessions
            .list_filtered(SessionListFilter {
                include_hidden: true,
                ..Default::default()
            })
            .await;
        let mut by_engine: BTreeMap<&'static str, usize> = BTreeMap::new();
        let mut running_count = 0usize;
        for s in &all {
            *by_engine.entry(s.engine.as_str()).or_insert(0) += 1;
            if s.state == SessionState::Running || self.sessions.external_session_running(s) {
                running_count += 1;
            }
        }
        self.emit(RuntimeUiEvent::SessionChanged);
        Ok(json!({
            "discovered_count": discovered_count,
            "total_sessions": all.len(),
            "running_sessions": running_count,
            "by_engine": by_engine,
            "errors": errors,
        }))
    }

    pub(super) async fn exec_session_rename(
        &self,
        session_id: SessionId,
        title: String,
        reset: bool,
    ) -> Result<Value, String> {
        self.ensure_session_known(&session_id).await;
        let summary = self
            .sessions
            .rename_session(&session_id, title, reset)
            .await
            .map_err(|e| e.to_string())?;
        let _ = self.store.set_session_custom_title(
            &summary.id,
            summary.engine,
            &summary.host,
            summary.external_session_id.as_deref(),
            summary.custom_title.clone(),
        );
        let _ = self.store.upsert_session(&summary);
        self.emit(RuntimeUiEvent::SessionChanged);
        to_json(&self.enrich_session_summary(summary))
    }

    pub(super) async fn exec_session_hide(
        &self,
        session_id: SessionId,
        workspace_id: Option<WorkspaceId>,
        stop: bool,
    ) -> Result<Value, String> {
        self.ensure_session_known(&session_id).await;
        let resolved_ws = workspace_id.map(|sel| {
            self.resolve_workspace_selector(sel.as_str())
                .map(|w| w.id)
                .unwrap_or(sel)
        });
        self.untrack_open_center_session(&session_id);
        {
            let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
            if matches!(
                &layout.active_memory().active_center_view,
                CenterViewKind::Session { session_id: sid } if sid == &session_id
            ) {
                layout.active_memory_mut().active_center_view = CenterViewKind::Editor;
                layout.bump_epoch();
                self.persist_layout(&layout);
            }
        }
        let mut killed_pty = false;
        if stop {
            let pty = {
                let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                reg.terminal_for_session(&session_id)
                    .and_then(|tid| reg.take_for_termination(&tid).ok())
            };
            if let Some(pty) = pty {
                killed_pty = true;
                let _ = tokio::task::spawn_blocking(move || pty.terminate()).await;
            }
            let _ = self.sessions.kill(&session_id).await;
        }
        let summary = self
            .sessions
            .hide_session(&session_id, resolved_ws)
            .await
            .map_err(|e| e.to_string())?;
        let summary = self.enrich_session_summary(summary);
        let _ = self.store.set_session_hidden(
            &summary.id,
            summary.engine,
            &summary.host,
            summary.external_session_id.as_deref(),
            summary.workspace_id.as_ref(),
            true,
        );
        let _ = self.store.upsert_session(&summary);
        self.emit(RuntimeUiEvent::DetachCenterSession(session_id));
        if killed_pty {
            self.emit(RuntimeUiEvent::TerminalChanged);
        }
        self.emit(RuntimeUiEvent::SessionChanged);
        to_json(&summary)
    }

    pub(super) async fn exec_session_restore(
        &self,
        session_id: Option<SessionId>,
        all: bool,
        workspace_id: Option<WorkspaceId>,
    ) -> Result<Value, String> {
        let resolved_ws = workspace_id.map(|sel| {
            self.resolve_workspace_selector(sel.as_str())
                .map(|w| w.id)
                .unwrap_or(sel)
        });
        match session_id {
            Some(sid) if !all => {
                self.ensure_session_known(&sid).await;
                let summary = self
                    .sessions
                    .restore_session(&sid)
                    .await
                    .map_err(|e| e.to_string())?;
                let summary = self.enrich_session_summary(summary);
                let _ = self.store.set_session_hidden(
                    &summary.id,
                    summary.engine,
                    &summary.host,
                    summary.external_session_id.as_deref(),
                    summary.workspace_id.as_ref(),
                    false,
                );
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }
            _ => {
                let restored: Vec<_> = self
                    .sessions
                    .restore_all_hidden(resolved_ws.as_ref())
                    .await
                    .into_iter()
                    .map(|s| self.enrich_session_summary(s))
                    .collect();
                let _ = self
                    .store
                    .restore_all_hidden_sessions(resolved_ws.as_ref());
                for s in &restored {
                    let _ = self.store.upsert_session(s);
                }
                self.emit(RuntimeUiEvent::SessionChanged);
                Ok(json!({
                    "restored_count": restored.len(),
                    "sessions": restored,
                }))
            }
        }
    }

    pub(super) async fn exec_session_assign_workspace(
        &self,
        session_id: SessionId,
        workspace_id: WorkspaceId,
        group_id: Option<String>,
    ) -> Result<Value, String> {
        self.ensure_session_known(&session_id).await;
        let resolved_ws = self
            .resolve_workspace_selector(workspace_id.as_str())
            .map(|w| w.id)
            .unwrap_or(workspace_id);
        let summary = self
            .sessions
            .assign_workspace(&session_id, Some(resolved_ws.clone()))
            .await
            .map_err(|e| e.to_string())?;
        let summary = self.enrich_session_summary(summary);
        let _ = self.store.assign_session_workspace(
            &summary.id,
            summary.engine,
            &summary.host,
            Some(&resolved_ws),
            group_id.as_deref(),
        );
        let _ = self.store.upsert_session(&summary);
        self.emit(RuntimeUiEvent::SessionChanged);
        to_json(&summary)
    }

    pub(super) async fn exec_session_pin(
        &self,
        session_id: SessionId,
        pinned: bool,
    ) -> Result<Value, String> {
        self.ensure_session_known(&session_id).await;
        let summary = self
            .sessions
            .pin(&session_id, pinned)
            .await
            .map_err(|e| e.to_string())?;
        let summary = self.enrich_session_summary(summary);
        let _ = self.store.set_session_pinned(
            &summary.id,
            summary.engine,
            &summary.host,
            pinned,
        );
        let _ = self.store.upsert_session(&summary);
        self.emit(RuntimeUiEvent::SessionChanged);
        to_json(&summary)
    }

    pub(super) async fn exec_session_delete(
        &self,
        session_id: SessionId,
        permanent: bool,
        force_local_only: bool,
    ) -> Result<Value, String> {
        self.ensure_session_known(&session_id).await;
        let summary_snapshot = self.sessions.get(&session_id).await;

        let pty = {
            let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
            reg.terminal_for_session(&session_id)
                .and_then(|tid| reg.take_for_termination(&tid).ok())
        };
        if let Some(pty) = pty {
            let _ = tokio::task::spawn_blocking(move || pty.terminate()).await;
        }
        self.untrack_open_center_session(&session_id);
        {
            let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
            if matches!(
                &layout.active_memory().active_center_view,
                CenterViewKind::Session { session_id: sid } if sid == &session_id
            ) {
                layout.active_memory_mut().active_center_view = CenterViewKind::Editor;
                layout.bump_epoch();
                self.persist_layout(&layout);
            }
        }

        let prev_dismissed_len = self.sessions.dismissed_external_ids().len();
        let was_external = self.sessions.is_external_discovered(&session_id)
            || session_id.as_str().starts_with("ext:");

        let native_outcome = if permanent {
            Some(
                self.sessions
                    .delete_permanent(&session_id, force_local_only)
                    .await
                    .map_err(|e| e.to_string())?,
            )
        } else {
            self.sessions
                .delete(&session_id)
                .await
                .map_err(|e| e.to_string())?;
            None
        };

        if let Some(ref s) = summary_snapshot {
            let _ = self.store.hard_delete_session(
                &session_id,
                s.engine,
                &s.host,
                s.source_path.as_deref(),
            );
        } else {
            let _ = self.store.delete_session(&session_id);
            let _ = self.store.delete_session_events(&session_id);
            let _ = self.store.delete_session_override(&session_id);
        }
        let dismissed = self.sessions.dismissed_external_ids();
        if was_external || dismissed.len() != prev_dismissed_len {
            let _ = self
                .store
                .set_pref("aexus.sessions.dismissedExternalIds", &dismissed);
        }
        self.emit(RuntimeUiEvent::DetachCenterSession(session_id.clone()));
        self.emit(RuntimeUiEvent::TerminalChanged);
        self.emit(RuntimeUiEvent::SessionChanged);

        if let Some(outcome) = native_outcome {
            Ok(json!({
                "deleted": true,
                "permanent": true,
                "session_id": session_id,
                "native_outcome": outcome,
            }))
        } else {
            Ok(json!({
                "deleted": true,
                "permanent": false,
                "session_id": session_id,
            }))
        }
    }
}
