use std::collections::HashSet;
use std::str::FromStr;

use aexus_contract::{
    CenterViewKind, EngineKind, IpcCommand, SessionId, SessionRuntimeMode, SessionSummary,
};
use aexus_session::{CreateSessionParams, SessionListFilter, engine_doctor};
use serde_json::{Value, json};

use super::{AexusRuntime, RuntimeUiEvent, session_matches_workspace, to_json};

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
                self.wait_for_initial_discovery().await;
                if active_only && self.discover_on_workspace_open
                    && self.sessions.refresh_running_codex_sessions().await
                {
                    self.emit(RuntimeUiEvent::SessionChanged);
                }
                let resolved_ws_folder = workspace_id
                    .as_ref()
                    .and_then(|sel| self.resolve_workspace_selector(sel.as_str()));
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
                        session_matches_workspace(s.workspace_id.as_ref(), &s.host, &s.cwd, ws)
                    });
                }
                if active_only {
                    let active_ids: HashSet<SessionId> = self
                        .list_active_sessions(engine, None, workspace_id)
                        .await
                        .into_iter()
                        .map(|a| a.session_id)
                        .collect();
                    list.retain(|s| active_ids.contains(&s.id));
                }
                let enriched: Vec<SessionSummary> = list
                    .into_iter()
                    .map(|s| self.enrich_session_summary(s))
                    .collect();
                to_json(&enriched)
            }

            IpcCommand::SessionListActive {
                engine,
                host,
                workspace_id,
            } => {
                if self.discover_on_workspace_open
                    && self.sessions.refresh_running_codex_sessions().await
                {
                    self.emit(RuntimeUiEvent::SessionChanged);
                }
                let active = self.list_active_sessions(engine, host, workspace_id).await;
                to_json(&active)
            }

            IpcCommand::SessionGet { session_id } => {
                self.ensure_session_known(&session_id).await;
                let summary = self
                    .sessions
                    .get(&session_id)
                    .await
                    .ok_or_else(|| format!("session not found: {session_id}"))?;
                to_json(&self.enrich_session_summary(summary))
            }

            IpcCommand::SessionCreate {
                engine,
                model,
                effort,
                host,
                cwd,
                title,
            } => {
                let host = host.unwrap_or_else(|| self.active_host.read().unwrap().clone());
                let cwd = {
                    let trimmed = cwd.trim();
                    if !trimmed.is_empty() && trimmed != "." {
                        trimmed.to_owned()
                    } else {
                        let active_ws_id = self.active_workspace.read().unwrap().clone();
                        active_ws_id
                            .and_then(|ws_id| {
                                self.workspaces.read().unwrap().iter().find_map(|ws| {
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
                let reg = self.terminals.read().unwrap();
                let tid = reg
                    .terminal_for_session(&session_id)
                    .ok_or_else(|| format!("no active native PTY for session: {session_id}"))?;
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
                    let mut reg = self.terminals.write().unwrap();
                    let tid = reg
                        .terminal_for_session(&session_id)
                        .ok_or_else(|| format!("no active native PTY for session: {session_id}"))?;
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
                    let mut layout = self.layout.write().unwrap();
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
                    let reg = self.terminals.read().unwrap();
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
                let _ = self.store.upsert_session(&summary);
                self.emit(RuntimeUiEvent::SessionChanged);
                to_json(&summary)
            }

            IpcCommand::SessionInterrupt { session_id } => {
                self.ensure_session_known(&session_id).await;
                {
                    let reg = self.terminals.read().unwrap();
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
                    let mut reg = self.terminals.write().unwrap();
                    if let Some(tid) = reg.terminal_for_session(&session_id) {
                        let _ = reg.terminate(&tid);
                        true
                    } else {
                        false
                    }
                };
                let summary = self
                    .sessions
                    .kill(&session_id)
                    .await
                    .map_err(|e| e.to_string())?;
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
                    let mut reg = self.terminals.write().unwrap();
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
