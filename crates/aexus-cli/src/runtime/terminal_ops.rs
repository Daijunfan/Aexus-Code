use std::sync::Arc;

use aexus_contract::{
    IpcCommand, ResourceId, TERMINAL_GRID_MAX_CELLS, TerminalGridSpec, TerminalRouteContext,
};
use aexus_terminal::SpawnTerminalRequest;
use serde_json::{Value, json};

use super::{AexusRuntime, RuntimeUiEvent, to_json};

impl AexusRuntime {
    pub(super) async fn exec_terminal(&self, cmd: IpcCommand) -> Result<Value, String> {
        match cmd {
            IpcCommand::TerminalList { include_agents } => {
                let reg = self.terminals.read().unwrap();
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
                        .unwrap()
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
                } else {
                    // Structural Fix #4: 5-level smart terminal routing when host is omitted.
                    let route_ctx = self.build_terminal_route_context(cwd).await;
                    let (summary, _level) = self
                        .terminals
                        .write()
                        .unwrap()
                        .spawn_from_route(&route_ctx, title, cols, rows, cell_index)
                        .map_err(|e| e.to_string())?;
                    summary
                };
                self.emit(RuntimeUiEvent::TerminalChanged);
                to_json(&summary)
            }

            IpcCommand::TerminalWrite { terminal_id, data } => {
                let grid_broadcast = self.terminals.read().unwrap().grid().broadcast_input;
                if grid_broadcast {
                    let delivered = self
                        .terminals
                        .read()
                        .unwrap()
                        .broadcast(data.as_bytes())
                        .map_err(|e| e.to_string())?;
                    Ok(json!({
                        "broadcast": true,
                        "delivered": delivered,
                    }))
                } else {
                    self.terminals
                        .read()
                        .unwrap()
                        .write(&terminal_id, data.as_bytes())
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
                    .unwrap()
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
                    .unwrap()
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
                    .unwrap()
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
                let reg = self.terminals.read().unwrap();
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
                        .unwrap()
                        .register_host_spec(spec.clone());
                    spec.id
                };
                let terminals = Arc::clone(&self.terminals);
                let tid = terminal_id.clone();
                let summary = tokio::task::spawn_blocking(move || {
                    terminals
                        .write()
                        .unwrap()
                        .switch_terminal_host(&tid, resolved_host, cwd)
                })
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                to_json(&summary)
            }

            IpcCommand::TerminalKill { terminal_id } => {
                let pty = self
                    .terminals
                    .write()
                    .unwrap()
                    .take_for_termination(&terminal_id)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                tokio::task::spawn_blocking(move || pty.kill())
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                Ok(json!({
                    "killed": true,
                    "terminal_id": terminal_id,
                }))
            }

            IpcCommand::TerminalGetGrid => {
                let grid = self.terminals.read().unwrap().grid().clone();
                to_json(&grid)
            }

            IpcCommand::TerminalSetGrid { mut spec } => {
                // Structural Fix #4 & C-16: changing grid layout NEVER kills detached PTYs,
                // preserves existing live shell cell assignments when `spec.cells` is empty,
                // and keeps broadcast mode intact for layout-only resizes.
                let updated = {
                    let mut reg = self.terminals.write().unwrap();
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
                self.terminals
                    .write()
                    .unwrap()
                    .assign_cell(cell_index, &terminal_id)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                let grid = self.terminals.read().unwrap().grid().clone();
                to_json(&grid)
            }

            IpcCommand::TerminalSwapCells { cell_a, cell_b } => {
                self.terminals
                    .write()
                    .unwrap()
                    .swap_cells(cell_a, cell_b)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                let grid = self.terminals.read().unwrap().grid().clone();
                to_json(&grid)
            }

            IpcCommand::TerminalDetachCell { cell_index } => {
                let detached = self
                    .terminals
                    .write()
                    .unwrap()
                    .detach_cell(cell_index)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::TerminalChanged);
                let grid = self.terminals.read().unwrap().grid().clone();
                Ok(json!({
                    "detached_terminal_id": detached,
                    "grid": grid,
                }))
            }

            IpcCommand::TerminalSetBroadcast { enabled } => {
                self.terminals.write().unwrap().set_broadcast(enabled);
                self.emit(RuntimeUiEvent::TerminalChanged);
                let grid = self.terminals.read().unwrap().grid().clone();
                to_json(&grid)
            }

            IpcCommand::TerminalOpenAllCloudHosts => {
                let hosts = self.remote.list_hosts();
                let count = hosts.len().min(TERMINAL_GRID_MAX_CELLS);
                if count == 0 {
                    let grid = self.terminals.read().unwrap().grid().clone();
                    return Ok(json!({
                        "grid": grid,
                        "spawned": [],
                    }));
                }

                let (rows, cols) = TerminalGridSpec::optimal_dims(count);
                let mut reg = self.terminals.write().unwrap();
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
        let active_host = self.active_host.read().unwrap().clone();
        let active_cloud_host = if active_host.is_local() {
            None
        } else {
            Some(active_host)
        };

        let active_session_cwd = self
            .sessions
            .list(None, None)
            .await
            .into_iter()
            .next()
            .map(|s| ResourceId::new(s.host, s.cwd));

        let active_file_workspace = self
            .workspaces
            .read()
            .unwrap()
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
