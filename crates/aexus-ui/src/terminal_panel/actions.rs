//! Shell routing, spawning, splitting, killing, reconnecting, renaming, and drag-reorder
//! operations for [`TerminalGridView`].

use std::path::Path;

use aexus_contract::{
    CenterViewKind, HostId, ResourceId, TERMINAL_GRID_MAX_CELLS, TERMINAL_GRID_MAX_DIM,
    TerminalId, TerminalKind, TerminalRouteContext, WorkbenchMode,
};
use aexus_terminal::SpawnTerminalRequest;
use gpui::{Context, Window};

use crate::state::{LeftAdeView, UiRefreshEvent, WorkbenchContext};

use super::TerminalGridView;
use super::tabs_sidebar::DragTerminalItem;

impl TerminalGridView {
    pub(super) fn sync_host_specs_into_registry(&self) {
        let hosts = self.ctx.remote_service.list_hosts();
        let active_ws_remote = self
            .ctx
            .current_workspace()
            .filter(|w| !w.root.is_local())
            .map(|w| w.root.host);
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            for host in hosts {
                reg.register_host_spec(host);
            }
            if let Some(ws_host) = active_ws_remote
                && let Some(spec) = self
                    .ctx
                    .remote_service
                    .get_host(&ws_host)
                    .or_else(|| self.ctx.remote_service.resolve_host(ws_host.as_str()))
            {
                if spec.id != ws_host {
                    let mut alias_spec = spec.clone();
                    alias_spec.id = ws_host;
                    reg.register_host_spec(alias_spec);
                }
                reg.register_host_spec(spec);
            }
        }
    }

    pub(super) fn build_route_context(&self) -> TerminalRouteContext {
        build_route_context_for_ctx(&self.ctx)
    }

    pub(super) fn first_open_or_focused_cell(&self) -> usize {
        let Ok(reg) = self.ctx.terminal_registry.read() else {
            return 0;
        };
        let grid = reg.grid();
        let total = grid.cell_count();
        for idx in 0..total {
            if !grid.cells.iter().any(|a| a.cell_index == idx) {
                return idx;
            }
        }
        self.focused_cell.min(total.saturating_sub(1))
    }

    pub(super) fn spawn_terminal_in_directory(
        &mut self,
        directory: ResourceId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.sync_host_specs_into_registry();
        let target_cell = self.first_open_or_focused_cell();
        let folder_label = Path::new(&directory.path)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);

        let res = self
            .ctx
            .terminal_registry
            .write()
            .map_err(|_| "terminal registry lock poisoned".to_owned())
            .and_then(|mut reg| {
                reg.spawn(SpawnTerminalRequest {
                    host: directory.host,
                    cwd: Some(directory.path),
                    title: folder_label,
                    cols: 80,
                    rows: 24,
                    cell_index: Some(target_cell),
                    kind: TerminalKind::Shell,
                    ..Default::default()
                })
                .map_err(|e| e.to_string())
            });

        match res {
            Ok(_) => {
                self.focused_cell = target_cell;
                self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
                self.sync_projection(window, cx);
                self.focus_active_terminal(window, cx);
            }
            Err(err) => {
                self.ctx.set_status_notice(format!("Spawn failed: {err}"), true);
            }
        }
        cx.notify();
    }

    pub(super) fn spawn_smart_terminal_in_cell(
        &mut self,
        explicit_cell: Option<usize>,
        focus_after_spawn: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.sync_host_specs_into_registry();
        let route_ctx = self.build_route_context();
        let target_cell = explicit_cell.unwrap_or_else(|| self.first_open_or_focused_cell());
        let res = self
            .ctx
            .terminal_registry
            .write()
            .map_err(|_| "terminal registry lock poisoned".to_owned())
            .and_then(|mut reg| {
                reg.spawn_from_route(&route_ctx, None, 80, 24, Some(target_cell))
                    .map_err(|e| e.to_string())
            });

        match res {
            Ok(_) => {
                self.focused_cell = target_cell;
                self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
                self.sync_projection(window, cx);
                if focus_after_spawn {
                    self.focus_active_terminal(window, cx);
                }
            }
            Err(err) => {
                self.ctx.set_status_notice(format!("Spawn failed: {err}"), true);
            }
        }
        cx.notify();
    }

    pub(super) fn split_terminal_direction(
        &mut self,
        split_down: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.context_menu = None;
        self.grid_menu_open = false;
        self.sync_host_specs_into_registry();
        let route_ctx = self.build_route_context();

        let inherited = self
            .projection
            .snapshot
            .shell_at_cell(self.focused_cell)
            .cloned();

        let target_cell_opt = if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            let cur = reg.grid().clone();
            let (next_rows, next_cols) = if split_down {
                let nr = (cur.rows.saturating_add(1)).min(TERMINAL_GRID_MAX_DIM);
                if (nr as usize) * (cur.cols as usize) <= TERMINAL_GRID_MAX_CELLS {
                    (nr, cur.cols)
                } else {
                    (cur.rows, cur.cols)
                }
            } else {
                let nc = (cur.cols.saturating_add(1)).min(TERMINAL_GRID_MAX_DIM);
                if (cur.rows as usize) * (nc as usize) <= TERMINAL_GRID_MAX_CELLS {
                    (cur.rows, nc)
                } else {
                    (cur.rows, cur.cols)
                }
            };

            if (next_rows, next_cols) != (cur.rows, cur.cols) {
                let _ = reg.set_grid(next_rows, next_cols);
            }
            let spec = reg.grid();
            let total = spec.cell_count();
            let open_cell = (0..total)
                .find(|idx| !spec.cells.iter().any(|a| a.cell_index == *idx))
                .unwrap_or_else(|| total.saturating_sub(1));

            let spawn_res = if let Some(parent) = inherited {
                reg.spawn(SpawnTerminalRequest {
                    host: parent.host,
                    cwd: Some(parent.cwd),
                    cols: 80,
                    rows: 24,
                    cell_index: Some(open_cell),
                    kind: TerminalKind::Shell,
                    ..Default::default()
                })
            } else {
                reg.spawn_from_route(&route_ctx, None, 80, 24, Some(open_cell))
                    .map(|(s, _)| s)
            };

            match spawn_res {
                Ok(_) => Some(open_cell),
                Err(err) => {
                    self.ctx.set_status_notice(format!("Split failed: {err}"), true);
                    None
                }
            }
        } else {
            None
        };

        if let Some(new_cell) = target_cell_opt {
            self.focused_cell = new_cell;
            self.maximized_cell = None;
            self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
            self.sync_projection(window, cx);
            self.focus_active_terminal(window, cx);
        }
        cx.notify();
    }

    pub(super) fn clear_session(&mut self, terminal_id: &TerminalId, cx: &mut Context<Self>) {
        self.context_menu = None;
        if let Some(slot) = self.canvases.get(terminal_id) {
            slot.entity.update(cx, |c, c_cx| c.clear_scrollback(c_cx));
        } else {
            let cleared = self.ctx.terminal_registry.read()
                .is_ok_and(|reg| reg.clear(terminal_id).is_ok());
            if cleared {
                self.invalidate_find_after_clear(terminal_id, cx);
            }
        }
        cx.notify();
    }

    pub(super) fn rename_shell_terminal(
        &mut self,
        terminal_id: &TerminalId,
        new_title: String,
        cx: &mut Context<Self>,
    ) {
        if let Ok(mut reg) = self.ctx.terminal_registry.write()
            && reg.rename(terminal_id, new_title).is_ok()
        {
            self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
        }
        cx.notify();
    }

    pub(super) fn assign_session_to_focused_cell(
        &mut self,
        terminal_id: TerminalId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            let total = reg.grid().cell_count();
            if let Some(existing_cell) = reg
                .grid()
                .cells
                .iter()
                .find(|a| a.terminal_id == terminal_id && a.cell_index < total)
                .map(|a| a.cell_index)
            {
                self.focused_cell = existing_cell;
                let _ = reg.mark_seen(&terminal_id);
            } else {
                let cell = self.focused_cell.min(total.saturating_sub(1));
                self.focused_cell = cell;
                if let Err(err) = reg.assign_cell(cell, &terminal_id) {
                    self.ctx.set_status_notice(err.to_string(), true);
                } else {
                    let _ = reg.mark_seen(&terminal_id);
                    self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
                }
            }
        }
        self.sync_projection(window, cx);
        // Switching to another already assigned instance while maximized must
        // also switch the rendered pane, not focus an invisible canvas.
        if self.maximized_cell.is_some() {
            self.maximized_cell = self.projection.is_multi_pane.then_some(self.focused_cell);
        }
        self.focus_active_terminal(window, cx);
        cx.notify();
    }

    pub(super) fn kill_session(&mut self, terminal_id: TerminalId, cx: &mut Context<Self>) {
        self.context_menu = None;
        if self
            .tab_rename
            .as_ref()
            .is_some_and(|r| r.terminal_id == terminal_id)
        {
            self.tab_rename = None;
        }
        let was_focused = self.focused_terminal_id().as_ref() == Some(&terminal_id);
        let all_shells_gone = if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            if let Err(err) = reg.kill(&terminal_id) {
                self.ctx.set_status_notice(format!("Kill terminal failed: {err}"), true);
                if reg.get(&terminal_id).is_some() {
                    cx.notify();
                    return;
                }
            }
            self.terminal_order.retain(|id| id != &terminal_id);
            self.order_dirty = true;
            if was_focused {
                let grid = reg.grid();
                let total = grid.cell_count();
                let current = self.focused_cell;
                if !grid.cells.iter().any(|a| a.cell_index == current && a.cell_index < total) {
                    if let Some(next) = grid.cells.iter()
                        .filter(|a| a.cell_index < total)
                        .min_by_key(|a| (a.cell_index.abs_diff(current), a.cell_index))
                        .map(|a| a.cell_index)
                    {
                        self.focused_cell = next;
                        if self.maximized_cell.is_some() {
                            self.maximized_cell = Some(next);
                        }
                    } else {
                        self.maximized_cell = None;
                    }
                }
            }
            self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
            reg.list_shells().is_empty()
        } else {
            self.ctx.set_status_notice("Terminal registry unavailable", true);
            cx.notify();
            return;
        };
        if all_shells_gone {
            self.auto_spawned = false;
            self.close_bottom_panel(cx);
        } else {
            if was_focused
                && self.ctx.focused_target() == crate::state::FocusTarget::BottomPanel
                && self.ctx.bottom_panel_tab() == crate::state::BottomPanelTab::Terminal
            {
                // Render synchronizes the registry snapshot before restoring
                // focus, so the removed terminal entity cannot receive keys.
                self.ctx.request_terminal_focus();
            }
            cx.notify();
        }
    }

    pub(super) fn kill_focused_terminal(&mut self, cx: &mut Context<Self>) {
        self.context_menu = None;
        if let Some(tid) = self.focused_terminal_id() {
            self.kill_session(tid, cx);
        } else {
            cx.notify();
        }
    }

    pub(super) fn reconnect_exited_cell(
        &mut self,
        cell_index: usize,
        old_tid: TerminalId,
        target_host: HostId,
        target_cwd: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.sync_host_specs_into_registry();
        self.focused_cell = cell_index;
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            let _ = reg.kill(&old_tid);
            self.terminal_order.retain(|id| id != &old_tid);
            self.order_dirty = true;
            let cwd = target_cwd.filter(|c| !c.is_empty());
            match reg.spawn(SpawnTerminalRequest {
                host: target_host,
                cwd,
                cols: 80,
                rows: 24,
                cell_index: Some(cell_index),
                kind: TerminalKind::Shell,
                ..Default::default()
            }) {
                Ok(sum) => {
                    self.ctx.set_status_notice(
                        format!("Restarted {} ({})", sum.title, sum.host.as_str()),
                        false,
                    );
                }
                Err(err) => {
                    self.ctx
                        .set_status_notice(format!("Restart failed: {err}"), true);
                }
            }
            self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
        }
        self.sync_projection(window, cx);
        self.focus_active_terminal(window, cx);
        cx.notify();
    }

    pub(super) fn reorder_terminal_session(
        &mut self,
        dragged_id: &TerminalId,
        target_id: &TerminalId,
        cx: &mut Context<Self>,
    ) {
        let live_ids: Vec<TerminalId> = self
            .projection
            .snapshot
            .shells
            .iter()
            .map(|s| s.id.clone())
            .collect();
        if sync_and_reorder_terminal_order(&mut self.terminal_order, &live_ids, dragged_id, target_id)
        {
            self.order_dirty = true;
            cx.notify();
        }
    }

    pub(super) fn handle_terminal_drop_on_cell(
        &mut self,
        drag: &DragTerminalItem,
        target_cell: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.context_menu = None;
        self.grid_menu_open = false;
        let ok = if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            // The drag may outlive a grid update. Resolve the actual source
            // cell by terminal ID instead of swapping a stale payload index.
            let src_cell = reg.grid().cells.iter()
                .find(|a| a.terminal_id == drag.terminal_id)
                .map(|a| a.cell_index);
            let result = if let Some(src_cell) = src_cell {
                if src_cell == target_cell {
                    return;
                }
                reg.swap_cells(src_cell, target_cell)
            } else {
                reg.assign_cell(target_cell, &drag.terminal_id)
            };
            if let Err(err) = result {
                self.ctx.set_status_notice(format!("Move terminal failed: {err}"), true);
                false
            } else {
                true
            }
        } else {
            self.ctx.set_status_notice("Terminal registry unavailable", true);
            false
        };
        if ok {
            self.focused_cell = target_cell;
            if self.maximized_cell.is_some() {
                self.maximized_cell = Some(target_cell);
            }
            self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
            self.sync_projection(window, cx);
            self.focus_active_terminal(window, cx);
            cx.notify();
        }
    }
}

/// Follows the focused editor in a multi-root IDE, and the selected project for other launches.
pub(crate) fn build_route_context_for_ctx(ctx: &WorkbenchContext) -> TerminalRouteContext {
    let default_home = || {
        dirs::home_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| ".".to_owned())
    };
    let active_doc = if ctx.active_center_view() == CenterViewKind::Editor {
        ctx.doc_store.active_document()
            .and_then(|id| ctx.doc_store.get(&id))
            .and_then(|buf| buf.read().ok().map(|b| b.resource().clone()))
    } else {
        None
    };
    let editor_workspace = if ctx.mode() == WorkbenchMode::Ide
        && ctx.focused_target() == crate::state::FocusTarget::Editor
        && ctx.focused_workspace_id().is_none()
    {
        active_doc.as_ref().and_then(|doc| ctx.resolve_workspace_for_session(&doc.host, &doc.path, None))
    } else {
        None
    };

    if let Some(ws) = editor_workspace.or_else(|| ctx.current_workspace()) {
        if !ws.root.is_local() {
            let remote_host = ws.root.host.clone();
            let active_file_workspace = active_doc
                .filter(|doc| {
                    !doc.is_local()
                        && doc.host == remote_host
                        && remote_path_within(&doc.path, &ws.root.path)
                })
                .map(|doc| {
                    ResourceId::remote(
                        remote_host.clone(),
                        remote_parent_dir(&doc.path, &ws.root.path),
                    )
                })
                .or_else(|| Some(ws.root.clone()));

            return TerminalRouteContext {
                sidebar_selected_host: Some(remote_host.clone()),
                active_cloud_host: Some(remote_host),
                active_session_cwd: None,
                active_file_workspace,
                fallback_cwd: default_home(),
            };
        }

        let cloud_hosts_active = ctx.active_center_view() == CenterViewKind::CloudHosts
            || (ctx.mode() == WorkbenchMode::Ade
                && ctx.ade_left_view() == LeftAdeView::CloudHosts);
        let explicit_remote = if cloud_hosts_active {
            ctx.active_host
                .read()
                .ok()
                .map(|h| h.clone())
                .filter(|h| !h.is_local())
        } else {
            None
        };
        let active_file_workspace = active_doc
            .filter(|doc| doc.is_local() && local_path_within(&doc.path, &ws.root.path))
            .map(|doc| ResourceId::local(local_parent_dir(&doc.path, &ws.root.path)))
            .or_else(|| Some(ws.root.clone()));

        return TerminalRouteContext {
            sidebar_selected_host: explicit_remote.clone(),
            active_cloud_host: explicit_remote,
            active_session_cwd: None,
            active_file_workspace,
            fallback_cwd: ws.root.path,
        };
    }

    let active_host = ctx
        .active_host
        .read()
        .ok()
        .map(|h| h.clone())
        .filter(|h| !h.is_local());
    let active_file_workspace = active_doc.map(|res| {
        if res.is_local() {
            let fallback = res.path.clone();
            ResourceId::local(local_parent_dir(&res.path, &fallback))
        } else {
            res
        }
    });

    TerminalRouteContext {
        sidebar_selected_host: active_host.clone(),
        active_cloud_host: active_host,
        active_session_cwd: None,
        active_file_workspace,
        fallback_cwd: default_home(),
    }
}

fn local_parent_dir(path: &str, fallback: &str) -> String {
    let p = Path::new(path);
    if p.is_dir() {
        return path.to_owned();
    }
    p.parent()
        .filter(|d| !d.as_os_str().is_empty())
        .map(|d| d.to_string_lossy().into_owned())
        .unwrap_or_else(|| fallback.to_owned())
}

fn local_path_within(path: &str, root: &str) -> bool {
    fn norm(s: &str) -> &str {
        let t = s.trim();
        t.strip_prefix("/private").unwrap_or(t).trim_end_matches('/')
    }
    let p = norm(path);
    let r = norm(root);
    if r.is_empty() {
        return false;
    }
    p == r || (p.starts_with(r) && p.as_bytes().get(r.len()) == Some(&b'/'))
}

fn remote_path_within(path: &str, root: &str) -> bool {
    let p = path.trim().trim_end_matches('/');
    let r = root.trim().trim_end_matches('/');
    if r.is_empty() {
        return false;
    }
    p == r || (p.starts_with(r) && p.as_bytes().get(r.len()) == Some(&b'/'))
}

fn remote_parent_dir(path: &str, fallback: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.ends_with('/') {
        return if trimmed.is_empty() {
            fallback.to_owned()
        } else {
            trimmed.trim_end_matches('/').to_owned()
        };
    }
    match trimmed.rsplit_once('/') {
        Some(("", _)) => "/".to_owned(),
        Some((parent, _)) if !parent.is_empty() => parent.to_owned(),
        _ => fallback.to_owned(),
    }
}

/// Keeps a custom user-reordered terminal list synchronized with currently live shell IDs.
pub(crate) fn sync_terminal_order(order: &mut Vec<TerminalId>, live_ids: &[TerminalId]) {
    order.retain(|id| live_ids.contains(id));
    for id in live_ids {
        if !order.contains(id) {
            order.push(id.clone());
        }
    }
}

/// Synchronizes `order` with `live_ids` and moves `dragged_id` before `target_id`.
pub(crate) fn sync_and_reorder_terminal_order(
    order: &mut Vec<TerminalId>,
    live_ids: &[TerminalId],
    dragged_id: &TerminalId,
    target_id: &TerminalId,
) -> bool {
    if dragged_id == target_id {
        return false;
    }
    sync_terminal_order(order, live_ids);
    let Some(from_idx) = order.iter().position(|id| id == dragged_id) else {
        return false;
    };
    let Some(to_idx) = order.iter().position(|id| id == target_id) else {
        return false;
    };
    if from_idx == to_idx {
        return false;
    }
    let item = order.remove(from_idx);
    let insert_at = if from_idx < to_idx {
        to_idx.saturating_sub(1)
    } else {
        to_idx
    };
    order.insert(insert_at.min(order.len()), item);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_and_reorder_preserves_custom_order_across_spawns_and_kills() {
        let a = TerminalId::new("t1");
        let b = TerminalId::new("t2");
        let c = TerminalId::new("t3");
        let d = TerminalId::new("t4");

        let mut order = Vec::new();
        assert!(sync_and_reorder_terminal_order(
            &mut order,
            &[a.clone(), b.clone(), c.clone()],
            &c,
            &a
        ));
        assert_eq!(order, vec![c.clone(), a.clone(), b.clone()]);

        sync_terminal_order(&mut order, &[b.clone(), c.clone(), d.clone()]);
        assert_eq!(order, vec![c, b, d]);
    }

    #[test]
    fn route_context_follows_selected_remote_or_local_project_folder() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let ctx = WorkbenchContext::for_test(rt.handle().clone());

        let local_dir = std::env::temp_dir().join(format!(
            "aexus-route-local-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&local_dir);
        let local_ws = ctx.open_workspace_folder(&local_dir).unwrap();
        let remote_ws = ctx
            .add_project(
                ResourceId::remote(HostId::new("bupt208"), "/home/djf/develop/hacking-opensource"),
                Some("hacking-opensource".to_owned()),
            )
            .unwrap();

        // Open an unrelated local file in the editor; remote project MUST still win!
        let local_file = local_dir.join("main.rs");
        let _ = std::fs::write(&local_file, "fn main() {}\n");
        let _ = ctx.doc_store.open_local(&local_file);

        assert!(ctx.select_workspace(&remote_ws));
        let remote_route = build_route_context_for_ctx(&ctx);
        let (host, cwd, _) = aexus_terminal::resolve_terminal_target(&remote_route);
        assert_eq!(host, HostId::new("bupt208"));
        assert_eq!(cwd, "/home/djf/develop/hacking-opensource");

        // Switching back to the local project routes to local host and local dir!
        assert!(ctx.select_workspace(&local_ws));
        let local_route = build_route_context_for_ctx(&ctx);
        let (host2, cwd2, _) = aexus_terminal::resolve_terminal_target(&local_route);
        assert!(host2.is_local());
        assert_eq!(
            cwd2.strip_prefix("/private").unwrap_or(&cwd2),
            local_dir
                .to_string_lossy()
                .strip_prefix("/private")
                .unwrap_or(&local_dir.to_string_lossy())
        );
        let _ = std::fs::remove_dir_all(&local_dir);
    }
}
