use std::sync::Arc;

use aexus_contract::{
    CenterViewKind, IpcCommand, ResourceId, TERMINAL_GRID_MAX_CELLS, TerminalGridSpec,
    TerminalKind, TerminalRouteContext,
};
use aexus_terminal::{SpawnTerminalRequest, resolve_terminal_target};
use serde_json::{Value, json};

use super::{AexusRuntime, RuntimeUiEvent, to_json};

impl AexusRuntime {
    pub(super) async fn exec_terminal(&self, cmd: IpcCommand) -> Result<Value, String> {
        match cmd {
            IpcCommand::TerminalList { include_agents } => {
                let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
                let list = if include_agents {
                    reg.list()
                } else {
                    reg.list_shells()
                };
                to_json(&list)
            }

            IpcCommand::TerminalSpawn {
                host,
                cwd,
                title,
                cols,
                rows,
                cell_index,
            } => {
                let cols = cols.unwrap_or(80);
                let rows = rows.unwrap_or(24);
                let summary = if let Some(explicit_host) = host {
                    let resolved_host = if explicit_host.is_local() {
                        explicit_host
                    } else {
                        self.remote
                            .get_host(&explicit_host)
                            .or_else(|| self.remote.resolve_host(explicit_host.as_str()))
                            .map(|h| h.id)
                            .unwrap_or(explicit_host)
                    };
                    self.terminals
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .spawn(SpawnTerminalRequest {
                            host: resolved_host,
                            cwd,
                            title,
                            cols,
                            rows,
                            cell_index,
                            ..Default::default()
                        })
                        .map_err(|e| e.to_string())?
                } else if let Some(explicit_cwd) = cwd.filter(|c| !c.trim().is_empty()) {
                    let route_ctx = self.build_terminal_route_context(None).await;
                    let (routed_host, _routed_cwd, _level) = resolve_terminal_target(&route_ctx);
                    self.terminals
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .spawn(SpawnTerminalRequest {
                            host: routed_host,
                            cwd: Some(explicit_cwd),
                            title,
                            cols,
                            rows,
                            cell_index,
                            ..Default::default()
                        })
                        .map_err(|e| e.to_string())?
                } else {
                    // Structural Fix #4: 5-level smart terminal routing when host is omitted.
                    let route_ctx = self.build_terminal_route_context(None).await;
                    let (summary, _level) = self
                        .terminals
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .spawn_from_route(&route_ctx, title, cols, rows, cell_index)
                        .map_err(|e| e.to_string())?;
                    summary
                };
                self.emit(RuntimeUiEvent::TerminalChanged);
                to_json(&summary)
            }

            IpcCommand::TerminalWrite { terminal_id, data } => {
                let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
                if reg.grid().broadcast_input {
                    let delivered = reg
                        .broadcast(data.as_bytes())
                        .map_err(|e| e.to_string())?;
                    Ok(json!({
                        "broadcast": true,
                        "delivered": delivered,
                    }))
                } else {
                    reg.write(&terminal_id, data.as_bytes())
                        .map_err(|e| e.to_string())?;
                    Ok(json!({
                        "broadcast": false,
                        "terminal_id": terminal_id,
                        "bytes_written": data.len(),
                    }))
                }
            }

            IpcCommand::TerminalResize {
                terminal_id,
                cols,
                rows,
            } => {
                self.terminals
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .resize(&terminal_id, cols, rows)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                Ok(json!({
                    "terminal_id": terminal_id,
                    "cols": cols,
                    "rows": rows,
                }))
            }

            IpcCommand::TerminalReadBuffer {
                terminal_id,
                max_lines,
            } => {
                let lines = self
                    .terminals
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .read_recent_lines(&terminal_id, max_lines.unwrap_or(50))
                    .map_err(|e| e.to_string())?;
                Ok(json!({
                    "terminal_id": terminal_id,
                    "lines": lines,
                }))
            }

            IpcCommand::TerminalClear { terminal_id } => {
                self.terminals
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .clear(&terminal_id)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                Ok(json!({
                    "cleared": true,
                    "terminal_id": terminal_id,
                }))
            }

            IpcCommand::TerminalScroll {
                terminal_id,
                delta,
                top,
                bottom,
            } => {
                let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
                if top {
                    reg.scroll_to_top(&terminal_id).map_err(|e| e.to_string())?;
                } else if bottom {
                    reg.scroll_to_bottom(&terminal_id)
                        .map_err(|e| e.to_string())?;
                } else if let Some(d) = delta {
                    reg.scroll_display(&terminal_id, d)
                        .map_err(|e| e.to_string())?;
                } else {
                    return Err(
                        "terminal scroll requires one of --delta <N>, --top, or --bottom"
                            .to_owned(),
                    );
                }
                Ok(json!({
                    "scrolled": true,
                    "terminal_id": terminal_id,
                    "delta": delta,
                    "top": top,
                    "bottom": bottom,
                }))
            }

            IpcCommand::TerminalSwitchHost {
                terminal_id,
                host,
                cwd,
            } => {
                let resolved_host = if host.is_local() {
                    host
                } else {
                    let spec = self.resolve_host_id_or_alias(&host)?;
                    self.terminals
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .register_host_spec(spec.clone());
                    spec.id
                };
                let terminals = Arc::clone(&self.terminals);
                let tid = terminal_id.clone();
                let summary = tokio::task::spawn_blocking(move || {
                    terminals
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .switch_terminal_host(&tid, resolved_host, cwd)
                })
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                to_json(&summary)
            }

            IpcCommand::TerminalKill { terminal_id } => {
                let (pty, agent_sid) = {
                    let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    let agent_sid = match reg.get(&terminal_id).map(|t| t.kind) {
                        Some(TerminalKind::AgentSession { session_id, .. }) => Some(session_id),
                        _ => None,
                    };
                    let pty = reg
                        .take_for_termination(&terminal_id)
                        .map_err(|e| e.to_string())?;
                    (pty, agent_sid)
                };
                self.emit(RuntimeUiEvent::TerminalChanged);
                tokio::task::spawn_blocking(move || pty.kill())
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                if let Some(sid) = agent_sid {
                    if let Some(sum) = self.sessions.get(&sid).await {
                        let enriched = self.enrich_session_summary(sum);
                        let _ = self.store.upsert_session(&enriched);
                    }
                    self.emit(RuntimeUiEvent::SessionChanged);
                }
                Ok(json!({
                    "killed": true,
                    "terminal_id": terminal_id,
                }))
            }

            IpcCommand::TerminalGetGrid => {
                let grid = self
                    .terminals
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .grid()
                    .clone();
                to_json(&grid)
            }

            IpcCommand::TerminalSetGrid { mut spec } => {
                // Structural Fix #4 & C-16: changing grid layout NEVER kills detached PTYs,
                // preserves existing live shell cell assignments when `spec.cells` is empty,
                // and keeps broadcast mode intact for layout-only resizes.
                let updated = {
                    let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    if spec.cells.is_empty() && !spec.broadcast_input {
                        spec.broadcast_input = reg.grid().broadcast_input;
                    }
                    reg.apply_grid_spec(spec)
                        .map_err(|e| e.to_string())?
                };
                self.emit(RuntimeUiEvent::TerminalChanged);
                to_json(&updated)
            }

            IpcCommand::TerminalAssignCell {
                cell_index,
                terminal_id,
            } => {
                let grid = {
                    let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    reg.assign_cell(cell_index, &terminal_id)
                        .map_err(|e| e.to_string())?;
                    reg.grid().clone()
                };
                self.emit(RuntimeUiEvent::TerminalChanged);
                to_json(&grid)
            }

            IpcCommand::TerminalSwapCells { cell_a, cell_b } => {
                let grid = {
                    let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    reg.swap_cells(cell_a, cell_b)
                        .map_err(|e| e.to_string())?;
                    reg.grid().clone()
                };
                self.emit(RuntimeUiEvent::TerminalChanged);
                to_json(&grid)
            }

            IpcCommand::TerminalDetachCell { cell_index } => {
                let (detached, grid) = {
                    let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    let detached = reg
                        .detach_cell(cell_index)
                        .map_err(|e| e.to_string())?;
                    (detached, reg.grid().clone())
                };
                self.emit(RuntimeUiEvent::TerminalChanged);
                Ok(json!({
                    "detached_terminal_id": detached,
                    "grid": grid,
                }))
            }

            IpcCommand::TerminalSetBroadcast { enabled } => {
                let grid = {
                    let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    reg.set_broadcast(enabled);
                    reg.grid().clone()
                };
                self.emit(RuntimeUiEvent::TerminalChanged);
                to_json(&grid)
            }

            IpcCommand::TerminalOpenAllCloudHosts => {
                let hosts = self.remote.list_hosts();
                let count = hosts.len().min(TERMINAL_GRID_MAX_CELLS);
                if count == 0 {
                    let grid = self
                        .terminals
                        .read()
                        .unwrap_or_else(|e| e.into_inner())
                        .grid()
                        .clone();
                    return Ok(json!({
                        "grid": grid,
                        "spawned": [],
                    }));
                }

                let (rows, cols) = TerminalGridSpec::optimal_dims(count);
                let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                for h in &hosts {
                    reg.register_host_spec(h.clone());
                }
                reg.set_grid(rows, cols).map_err(|e| e.to_string())?;

                let mut spawned = Vec::with_capacity(count);
                let mut errors = Vec::new();
                for (idx, host) in hosts.into_iter().take(count).enumerate() {
                    let title = if host.name.is_empty() {
                        host.alias.clone()
                    } else {
                        host.name.clone()
                    };
                    match reg.spawn(SpawnTerminalRequest {
                        host: host.id.clone(),
                        cwd: host.default_dir.clone(),
                        title: Some(title),
                        cell_index: Some(idx),
                        ..Default::default()
                    }) {
                        Ok(summary) => spawned.push(summary),
                        Err(err) => errors.push(json!({
                            "host_id": host.id,
                            "error": err.to_string(),
                        })),
                    }
                }
                let grid = reg.grid().clone();
                drop(reg);

                self.emit(RuntimeUiEvent::TerminalChanged);
                Ok(json!({
                    "grid": grid,
                    "spawned": spawned,
                    "errors": errors,
                }))
            }

            other => Err(format!("unhandled terminal command: {other:?}")),
        }
    }

    async fn build_terminal_route_context(
        &self,
        explicit_cwd: Option<String>,
    ) -> TerminalRouteContext {
        let active_host = self
            .active_host
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let active_cloud_host = if active_host.is_local() {
            None
        } else {
            Some(active_host)
        };

        let center_sid = {
            let lg = self.layout.read().unwrap_or_else(|e| e.into_inner());
            match &lg.active_memory().active_center_view {
                CenterViewKind::Session { session_id } => Some(session_id.clone()),
                _ => self.sessions.active_ui_session().or_else(|| {
                    self.open_center_sessions
                        .read()
                        .ok()
                        .and_then(|list| list.last().cloned())
                }),
            }
        };
        let active_session_cwd = if let Some(sid) = center_sid
            && let Some(s) = self.sessions.get(&sid).await
            && !s.cwd.trim().is_empty()
        {
            Some(ResourceId::new(s.host, s.cwd))
        } else {
            self.sessions
                .list(None, None)
                .await
                .into_iter()
                .find(|s| {
                    s.state == aexus_contract::SessionState::Running && !s.cwd.trim().is_empty()
                })
                .map(|s| ResourceId::new(s.host, s.cwd))
        };

        let active_file_workspace = self
            .workspaces
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .find(|w| w.active)
            .map(|w| w.root.clone());

        let fallback_cwd = explicit_cwd.unwrap_or_else(|| {
            std::env::current_dir()
                .ok()
                .or_else(dirs::home_dir)
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| ".".to_owned())
        });

        TerminalRouteContext {
            sidebar_selected_host: None,
            active_cloud_host,
            active_session_cwd,
            active_file_workspace,
            fallback_cwd,
        }
    }
}
