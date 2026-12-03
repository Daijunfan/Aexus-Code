use std::collections::HashMap;
use std::str::FromStr;
use std::time::Duration;

use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, CenterViewKind, EngineKind, HostId, IpcCommand,
    SessionId, SessionRuntimeMode, SessionState, SessionSummary,
};
use aexus_session::{CreateSessionParams, SessionListFilter, engine_doctor};
use serde_json::{Value, json};

use super::{AexusRuntime, RuntimeUiEvent, to_json};

fn parse_external_remote_host_id(session_id: &SessionId) -> Option<HostId> {
    let rest = session_id.as_str().strip_prefix("ext:")?;
    let (first, tail) = rest.split_once(':')?;
    if let Some((second, ext_id)) = tail.split_once(':')
        && !first.trim().is_empty()
        && !ext_id.trim().is_empty()
        && second.parse::<EngineKind>().is_ok()
    {
        let hid = HostId::new(first.trim());
        return (!hid.is_local()).then_some(hid);
    }
    None
}

impl AexusRuntime {
    pub(super) async fn exec_session_or_engine(&self, cmd: IpcCommand) -> Result<Value, String> {
        match cmd {
            // 6. ENGINE
            IpcCommand::EngineList => {
                let engines: Vec<Value> = EngineKind::ALL
                    .iter()
                    .map(|e| {
                        json!({
                            "engine": e,
                            "id": e.as_str(),
                            "display_name": e.display_name(),
                            "binary_name": e.binary_name(),
                        })
                    })
                    .collect();
                Ok(Value::Array(engines))
            }

            IpcCommand::EngineProbe { engine, force } => {
                let results = self.sessions.probe_cache().probe(engine, force).await;
                to_json(&results)
            }

            IpcCommand::EngineListModels { engine, force } => {
                let models = if force {
                    self.sessions
                        .probe_cache()
                        .probe(Some(engine), true)
                        .await
                        .into_iter()
                        .next()
                        .map(|s| s.models)
                        .unwrap_or_default()
                } else {
                    self.sessions.probe_cache().list_models(engine).await
                };
                to_json(&models)
            }

            IpcCommand::EngineDoctor { engine } => {
                let reports = engine_doctor(engine).await;
                to_json(&reports)
            }

            // 7. SESSION
            IpcCommand::SessionDiscover {
                host,
                workspace_id,
                cwd,
                force,
            } => {
                self.exec_session_discover(host, workspace_id, cwd, force)
                    .await
            }

            IpcCommand::SessionList {
                engine,
                cwd,
                include_hidden,
                hidden_only,
                active_only,
                workspace_id,
            } => {
                let resolved_ws_folder = workspace_id
                    .as_ref()
                    .and_then(|sel| self.resolve_workspace_selector(sel.as_str()));
                if self.discover_on_workspace_open {
                    self.wait_for_initial_discovery().await;
                    let remote_ws_host = resolved_ws_folder
                        .as_ref()
                        .filter(|ws| !ws.root.is_local())
                        .map(|ws| ws.root.host.clone());
                    let live_host_hint = resolved_ws_folder
                        .as_ref()
                        .map(|ws| ws.root.host.clone());
                    let mut discovered_changed = false;
                    if let Some(ref rhost) = remote_ws_host {
                        if let Ok(spec) = self.resolve_host_id_or_alias(rhost) {
                            self.sessions.register_host_spec(spec);
                        }
                        let remote_cwd = cwd.as_deref().or_else(|| {
                            resolved_ws_folder.as_ref().map(|ws| ws.root.path.as_str())
                        });
                        if let Ok(Ok(n)) = tokio::time::timeout(
                            Duration::from_millis(3_000),
                            self.sessions
                                .discover_remote_sessions_cached(rhost, remote_cwd, false),
                        )
                        .await
                        {
                            discovered_changed = n > 0;
                        }
                    } else {
                        let local_cwd = cwd.as_deref().or_else(|| {
                            resolved_ws_folder
                                .as_ref()
                                .filter(|ws| ws.root.is_local())
                                .map(|ws| ws.root.path.as_str())
                        });
                        discovered_changed = self
                            .sessions
                            .discover_local_sessions_cached(local_cwd, false)
                            .await
                            > 0;
                    }
                    self.refresh_live_sessions_on_demand(live_host_hint.as_ref())
                        .await;
                    if discovered_changed {
                        self.emit(RuntimeUiEvent::SessionChanged);
                    }
                } else {
                    self.wait_for_initial_discovery().await;
                }
                let direct_ws_filter = if resolved_ws_folder.is_some() {
                    None
                } else {
                    workspace_id.as_ref()
                };
                let mut list = self
                    .sessions
                    .list_filtered(SessionListFilter {
                        engine,
                        cwd: cwd.as_deref(),
                        include_hidden,
                        hidden_only,
                        workspace_id: direct_ws_filter,
                    })
                    .await;
                if let Some(ref ws) = resolved_ws_folder {
                    list.retain(|s| {
                        self.session_matches_ws(s.workspace_id.as_ref(), &s.host, &s.cwd, ws)
                    });
                }
                let active_by_id: HashMap<SessionId, ActiveSessionSnapshot> = self
                    .list_active_sessions(engine, None, workspace_id)
                    .await
                    .into_iter()
                    .filter(|a| a.activity != ActiveSessionActivity::Exited)
                    .map(|a| (a.session_id.clone(), a))
                    .collect();
                if active_only {
                    list.retain(|s| active_by_id.contains_key(&s.id));
                }
                let enriched: Vec<SessionSummary> = list
                    .into_iter()
                    .map(|s| {
                        let mut sum = self.enrich_session_summary(s);
                        if let Some(act) = active_by_id.get(&sum.id) {
                            if sum.pid.is_none() {
                                sum.pid = act.pid;
                            }
                            if act.last_activity_at_ms > 0 {
                                sum.last_activity_at_ms = Some(
                                    sum.last_activity_at_ms
                                        .map_or(act.last_activity_at_ms, |prev| {
                                            prev.max(act.last_activity_at_ms)
                                        }),
                                );
                            }
                            if act.externally_managed
                                || matches!(
                                    act.activity,
                                    ActiveSessionActivity::Streaming
                                        | ActiveSessionActivity::Starting
                                )
                            {
                                sum.state = SessionState::Running;
                            }
                        }
                        sum
                    })
                    .collect();
                to_json(&enriched)
            }

            IpcCommand::SessionListActive {
                engine,
                host,
                workspace_id,
            } => {
                if self.discover_on_workspace_open {
                    let effective_host = host.clone().or_else(|| {
                        workspace_id
                            .as_ref()
                            .and_then(|sel| self.resolve_workspace_selector(sel.as_str()))
                            .map(|ws| ws.root.host)
                    });
                    self.refresh_live_sessions_on_demand(effective_host.as_ref())
                        .await;
                }
                let active = self.list_active_sessions(engine, host, workspace_id).await;
                to_json(&active)
            }

            IpcCommand::SessionGet { session_id } => {
                self.ensure_session_known(&session_id).await;
                if self.discover_on_workspace_open {
                    if self.sessions.get(&session_id).await.is_none() {
                        if let Some(remote_hid) = parse_external_remote_host_id(&session_id) {
                            if let Ok(spec) = self.resolve_host_id_or_alias(&remote_hid) {
                                self.sessions.register_host_spec(spec);
                            }
                            let _ = tokio::time::timeout(
                                Duration::from_millis(3_000),
                                self.sessions.discover_remote_sessions_cached(
                                    &remote_hid,
                                    None,
                                    true,
                                ),
                            )
                            .await;
                        } else {
                            let _ = self.sessions.discover_local_sessions_cached(None, true).await;
                        }
                    }
                    let maybe_host = self
                        .sessions
                        .get(&session_id)
                        .await
                        .map(|s| s.host)
                        .or_else(|| parse_external_remote_host_id(&session_id));
                    self.refresh_live_sessions_on_demand(maybe_host.as_ref())
                        .await;
                }
                let summary = self
                    .sessions
                    .get(&session_id)
                    .await
                    .ok_or_else(|| format!("session not found: {session_id}"))?;
                let mut enriched = self.enrich_session_summary(summary);
                if enriched.state == SessionState::Running && enriched.pid.is_none()
                    && let Some(act) = self
                        .list_active_sessions(
                            Some(enriched.engine),
                            Some(enriched.host.clone()),
                            None,
                        )
                        .await
                        .into_iter()
                        .find(|a| {
                            a.session_id == session_id
                                && a.activity != ActiveSessionActivity::Exited
                        })
                {
                    enriched.pid = act.pid;
                }
                to_json(&enriched)
            }

            IpcCommand::SessionCreate {
                engine,
                model,
                effort,
                host,
                cwd,
                title,
            } => {
                let host = host.unwrap_or_else(|| {
                    self.active_host
                        .read()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone()
                });
                let cwd = {
                    let trimmed = cwd.trim();
                    if !trimmed.is_empty() && trimmed != "." {
                        trimmed.to_owned()
                    } else {
                        let active_ws_id = self
                            .active_workspace
                            .read()
                            .unwrap_or_else(|e| e.into_inner())
                            .clone();
                        active_ws_id
                            .and_then(|ws_id| {
                                self.workspaces
                                    .read()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .iter()
                                    .find_map(|ws| {
                                        (ws.id == ws_id && ws.root.host == host)
                                            .then(|| ws.root.path.clone())
                                    })
                            })
                            .unwrap_or(cwd)
                    }
                };
                let summary = self
                    .sessions
                    .create(CreateSessionParams {
                        engine,
                        model,
                        effort,
                        host,
                        cwd,
                        title,
                    })
                    .await;
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionOpenNative {
                session_id,
                cols,
                rows,
                focus,
            } => {
                self.open_native_session_pty(session_id, cols, rows, focus)
                    .await
            }

            IpcCommand::SessionPtyWrite { session_id, data } => {
                let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
                let tid = reg
                    .terminal_for_session(&session_id)
                    .ok_or_else(|| format!("no active native PTY for session: {session_id}"))?;
                if let Some(term) = reg.get(&tid)
                    && !term.running
                {
                    return Err(format!(
                        "native PTY for session {session_id} has exited (use `session restart {session_id}`)"
                    ));
                }
                reg.write(&tid, data.as_bytes()).map_err(|e| e.to_string())?;
                Ok(json!({
                    "session_id": session_id,
                    "terminal_id": tid,
                    "bytes_written": data.len(),
                }))
            }

            IpcCommand::SessionPtyRead { session_id, lines } => {
                self.read_native_session_pty(&session_id, lines.unwrap_or(50))
            }

            IpcCommand::SessionPtyResize {
                session_id,
                cols,
                rows,
            } => {
                let tid = {
                    let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    let tid = reg
                        .terminal_for_session(&session_id)
                        .ok_or_else(|| format!("no active native PTY for session: {session_id}"))?;
                    if let Some(term) = reg.get(&tid)
                        && !term.running
                    {
                        return Err(format!(
                            "native PTY for session {session_id} has exited (use `session restart {session_id}`)"
                        ));
                    }
                    reg.resize(&tid, cols, rows).map_err(|e| e.to_string())?;
                    tid
                };
                self.emit(RuntimeUiEvent::TerminalChanged);
                Ok(json!({
                    "session_id": session_id,
                    "terminal_id": tid,
                    "cols": cols,
                    "rows": rows,
                }))
            }

            IpcCommand::SessionDetachUi { session_id } => {
                self.ensure_session_known(&session_id).await;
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
                let summary = self
                    .sessions
                    .detach_ui(&session_id)
                    .await
                    .map_err(|e| e.to_string())?;
                let pty_alive = {
                    let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
                    reg.terminal_for_session(&session_id)
                        .and_then(|tid| reg.get(&tid))
                        .is_some_and(|t| t.running)
                };
                self.emit(RuntimeUiEvent::DetachCenterSession(session_id.clone()));
                self.emit(RuntimeUiEvent::LayoutChanged);
                self.emit(RuntimeUiEvent::SessionChanged);
                Ok(json!({
                    "detached": true,
                    "session_id": session_id,
                    "pty_alive": pty_alive,
                    "session": self.enrich_session_summary(summary),
                }))
            }

            IpcCommand::SessionSend {
                session_id,
                text,
                chips,
            } => {
                self.ensure_session_known(&session_id).await;
                let summary = self
                    .sessions
                    .send(&session_id, text, chips)
                    .await
                    .map_err(|e| e.to_string())?;
                let summary = self.enrich_session_summary(summary);
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionSteer { session_id, text } => {
                self.ensure_session_known(&session_id).await;
                let summary = self
                    .sessions
                    .steer(&session_id, text)
                    .await
                    .map_err(|e| e.to_string())?;
                let summary = self.enrich_session_summary(summary);
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionInterrupt { session_id } => {
                self.ensure_session_known(&session_id).await;
                {
                    let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
                    if let Some(tid) = reg.terminal_for_session(&session_id) {
                        let _ = reg.interrupt(&tid);
                    }
                }
                let summary = self
                    .sessions
                    .interrupt(&session_id)
                    .await
                    .map_err(|e| e.to_string())?;
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&self.enrich_session_summary(summary))
            }

            IpcCommand::SessionKill { session_id } => {
                self.ensure_session_known(&session_id).await;
                let killed_pty = {
                    let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    if let Some(tid) = reg.terminal_for_session(&session_id) {
                        let _ = reg.terminate(&tid);
                        true
                    } else {
                        false
                    }
                };
                let mut summary = self
                    .sessions
                    .kill(&session_id)
                    .await
                    .map_err(|e| e.to_string())?;
                if killed_pty
                    && self.discover_on_workspace_open
                    && summary.host.is_local()
                    && self.sessions.external_session_running(&summary)
                {
                    let _ = self.sessions.refresh_running_external_sessions().await;
                    if let Some(fresh) = self.sessions.get(&session_id).await {
                        summary = fresh;
                    }
                }
                let summary = self.enrich_session_summary(summary);
                let _ = self.store.upsert_session(&summary);
                if killed_pty {
                    self.emit(RuntimeUiEvent::TerminalChanged);
                }
                self.emit(RuntimeUiEvent::SessionChanged);
                Ok(json!({
                    "killed": true,
                    "session_id": session_id,
                    "killed_pty": killed_pty,
                    "session": summary,
                }))
            }

            IpcCommand::SessionRestartNative { session_id } => {
                self.ensure_session_known(&session_id).await;
                {
                    let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    if let Some(tid) = reg.terminal_for_session(&session_id) {
                        let _ = reg.terminate(&tid);
                    }
                }
                self.open_native_session_pty(session_id, None, None, true)
                    .await
            }

            IpcCommand::SessionSetModel {
                session_id,
                model,
                effort,
            } => {
                self.ensure_session_known(&session_id).await;
                let summary = self
                    .sessions
                    .set_model(&session_id, model, effort)
                    .await
                    .map_err(|e| e.to_string())?;
                let summary = self.enrich_session_summary(summary);
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionSetMode { session_id, mode } => {
                self.ensure_session_known(&session_id).await;
                let summary = if let Ok(runtime_mode) = SessionRuntimeMode::from_str(&mode) {
                    let s = self
                        .sessions
                        .set_mode(&session_id, runtime_mode)
                        .await
                        .map_err(|e| e.to_string())?;
                    let _ = self.store.set_session_runtime_mode(&session_id, runtime_mode);
                    let _ = self.store.upsert_session(&s);
                    s
                } else {
                    self.sessions
                        .set_session_mode(session_id.clone(), mode.clone());
                    self.sessions
                        .get(&session_id)
                        .await
                        .ok_or_else(|| format!("session not found: {session_id}"))?
                };
                self.emit(RuntimeUiEvent::SessionChanged);
                Ok(json!({
                    "session_id": session_id,
                    "mode": mode,
                    "session": self.enrich_session_summary(summary),
                }))
            }

            IpcCommand::SessionClearHistory { session_id } => {
                self.ensure_session_known(&session_id).await;
                let summary = self
                    .sessions
                    .clear_session_history(&session_id)
                    .await
                    .map_err(|e| e.to_string())?;
                let summary = self.enrich_session_summary(summary);
                let _ = self.store.delete_session_events(&session_id);
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionAttachChip { session_id, chip } => {
                self.ensure_session_known(&session_id).await;
                let summary = self
                    .sessions
                    .attach_context_chip(&session_id, chip)
                    .await
                    .map_err(|e| e.to_string())?;
                let summary = self.enrich_session_summary(summary);
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionRemoveChip {
                session_id,
                chip_id,
            } => {
                self.ensure_session_known(&session_id).await;
                let summary = self
                    .sessions
                    .remove_context_chip(&session_id, &chip_id)
                    .await
                    .map_err(|e| e.to_string())?;
                let summary = self.enrich_session_summary(summary);
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionRename {
                session_id,
                title,
                reset,
                sync_native: _,
            } => self.exec_session_rename(session_id, title, reset).await,

            IpcCommand::SessionHide {
                session_id,
                workspace_id,
                stop,
            } => self.exec_session_hide(session_id, workspace_id, stop).await,

            IpcCommand::SessionRestore {
                session_id,
                all,
                workspace_id,
            } => {
                self.exec_session_restore(session_id, all, workspace_id)
                    .await
            }

            IpcCommand::SessionAssignWorkspace {
                session_id,
                workspace_id,
                group_id,
            } => {
                self.exec_session_assign_workspace(session_id, workspace_id, group_id)
                    .await
            }

            IpcCommand::SessionPin { session_id, pinned } => {
                self.exec_session_pin(session_id, pinned).await
            }

            IpcCommand::SessionEvents {
                session_id,
                since_seq,
                limit,
            } => {
                self.ensure_session_known(&session_id).await;
                if self.discover_on_workspace_open {
                    let maybe_host = self
                        .sessions
                        .get(&session_id)
                        .await
                        .map(|s| s.host)
                        .or_else(|| parse_external_remote_host_id(&session_id));
                    self.refresh_live_sessions_on_demand(maybe_host.as_ref())
                        .await;
                }
                let events = self
                    .sessions
                    .history(&session_id, since_seq, limit)
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&events)
            }

            IpcCommand::SessionSubscribe {
                session_id,
                since_seq,
            } => {
                self.ensure_session_known(&session_id).await;
                if self.discover_on_workspace_open {
                    let maybe_host = self
                        .sessions
                        .get(&session_id)
                        .await
                        .map(|s| s.host)
                        .or_else(|| parse_external_remote_host_id(&session_id));
                    self.refresh_live_sessions_on_demand(maybe_host.as_ref())
                        .await;
                }
                let since = if since_seq > 0 { Some(since_seq) } else { None };
                let events = self
                    .sessions
                    .history(&session_id, since, None)
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&events)
            }

            IpcCommand::SessionDelete {
                session_id,
                permanent,
                force_local_only,
            } => {
                self.exec_session_delete(session_id, permanent, force_local_only)
                    .await
            }

            other => Err(format!("unhandled session/engine command: {other:?}")),
        }
    }
}
