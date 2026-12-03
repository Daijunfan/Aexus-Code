use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use aexus_contract::{
    ActiveSessionActivity, HostId, IpcCommand, JumpItem, JumpItemKind, ResourceId, WorkspaceFolder,
    WorkspaceGitStatusSummary, WorkspaceId, WorkspaceListItem,
};
use aexus_design::builtin_command_entries;
use aexus_fs::git::git_status_summary_async;
use aexus_fs::{
    OmniJumpIndex, SearchOptions, WorktreeManager, list_directory, search_workspace_with_options,
};
use aexus_remote::shell_quote_posix;
use aexus_session::SessionListFilter;
use aexus_store::WorkspaceRecord;
use chrono::Utc;
use serde_json::{Value, json};

use super::{
    AexusRuntime, RuntimeUiEvent, derive_workspace_name, session_matches_workspace, to_json,
};

impl AexusRuntime {
    pub(super) async fn exec_workspace(&self, cmd: IpcCommand) -> Result<Value, String> {
        match cmd {
            IpcCommand::WorkspaceList => self.list_workspaces_enriched().await,

            IpcCommand::WorkspaceOpen { root, name } => {
                let normalized_root = normalize_workspace_root(root);
                let now = Utc::now().timestamp_millis();
                let folder = {
                    let mut list = self.workspaces.write().unwrap_or_else(|e| e.into_inner());
                    if let Some(existing_idx) = list.iter().position(|w| w.root == normalized_root)
                    {
                        for (i, ws) in list.iter_mut().enumerate() {
                            ws.active = i == existing_idx;
                        }
                        list[existing_idx].clone()
                    } else {
                        for ws in list.iter_mut() {
                            ws.active = false;
                        }
                        let derived_name = name
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| derive_workspace_name(&normalized_root.path));
                        let ws = WorkspaceFolder {
                            id: WorkspaceId::generate(),
                            name: derived_name,
                            root: normalized_root.clone(),
                            active: true,
                            added_at_ms: now,
                        };
                        let sort_order = list.len() as i64;
                        let rec =
                            WorkspaceRecord::from_workspace_folder(&ws, sort_order, false, now);
                        self.store
                            .upsert_workspace(&rec)
                            .map_err(|e| e.to_string())?;
                        list.push(ws.clone());
                        ws
                    }
                };
                *self
                    .active_workspace
                    .write()
                    .unwrap_or_else(|e| e.into_inner()) = Some(folder.id.clone());
                *self.active_host.write().unwrap_or_else(|e| e.into_inner()) =
                    folder.root.host.clone();
                self.sync_surface_context();
                self.emit(RuntimeUiEvent::WorkspaceChanged);

                // Trigger immediate scoped session discovery for newly opened workspace.
                if self.discover_on_workspace_open {
                    let sessions = Arc::clone(&self.sessions);
                    let ui_tx = self.ui_events_tx.clone();
                    let host = folder.root.host.clone();
                    let cwd = folder.root.path.clone();
                    self.runtime_handle.spawn(async move {
                        let (discovered, live_changed) = if host.is_local() {
                            let n = sessions.discover_local_sessions_cached(Some(&cwd), true).await;
                            let live = sessions.refresh_running_external_sessions().await;
                            (n, live)
                        } else {
                            let n = sessions
                                .discover_remote_sessions_cached(&host, Some(&cwd), true)
                                .await
                                .unwrap_or(0);
                            (n, false)
                        };
                        if discovered > 0 || live_changed {
                            let _ = ui_tx.send(RuntimeUiEvent::SessionChanged);
                        }
                    });
                }

                to_json(&folder)
            }

            IpcCommand::WorkspaceClose { workspace_id } => {
                let resolved = self
                    .resolve_workspace_selector(workspace_id.as_str())
                    .ok_or_else(|| format!("workspace not found: {workspace_id}"))?;
                let removed = {
                    let mut list = self.workspaces.write().unwrap_or_else(|e| e.into_inner());
                    let Some(pos) = list.iter().position(|w| w.id == resolved.id) else {
                        return Err(format!("workspace not found: {workspace_id}"));
                    };
                    let removed = list.remove(pos);
                    if removed.active
                        && let Some(first) = list.first_mut()
                    {
                        first.active = true;
                        *self
                            .active_workspace
                            .write()
                            .unwrap_or_else(|e| e.into_inner()) = Some(first.id.clone());
                        *self.active_host.write().unwrap_or_else(|e| e.into_inner()) =
                            first.root.host.clone();
                    } else if list.is_empty() {
                        *self
                            .active_workspace
                            .write()
                            .unwrap_or_else(|e| e.into_inner()) = None;
                        *self.active_host.write().unwrap_or_else(|e| e.into_inner()) =
                            aexus_contract::HostId::local();
                    }
                    removed
                };
                self.sync_surface_context();
                if let Ok(mut focused) = self.focused_workspace.write()
                    && focused.as_ref() == Some(&removed.id)
                {
                    *focused = None;
                    let _ = self
                        .store
                        .set_pref("aexus.ide.focusedWorkspace", &Option::<String>::None);
                }
                let _ = self.store.delete_workspace(&removed.id);
                self.emit(RuntimeUiEvent::WorkspaceChanged);
                to_json(&removed)
            }

            IpcCommand::WorkspaceSelect { workspace_id } => {
                let resolved = self
                    .resolve_workspace_selector(workspace_id.as_str())
                    .ok_or_else(|| format!("workspace not found: {workspace_id}"))?;
                let selected = {
                    let mut list = self.workspaces.write().unwrap_or_else(|e| e.into_inner());
                    let Some(pos) = list.iter().position(|w| w.id == resolved.id) else {
                        return Err(format!("workspace not found: {workspace_id}"));
                    };
                    for (idx, ws) in list.iter_mut().enumerate() {
                        ws.active = idx == pos;
                    }
                    list[pos].clone()
                };
                *self
                    .active_workspace
                    .write()
                    .unwrap_or_else(|e| e.into_inner()) = Some(selected.id.clone());
                *self.active_host.write().unwrap_or_else(|e| e.into_inner()) =
                    selected.root.host.clone();
                self.sync_surface_context();
                self.emit(RuntimeUiEvent::WorkspaceChanged);
                to_json(&selected)
            }

            IpcCommand::WorkspaceRename { workspace_id, name } => {
                let trimmed = name.trim();
                if trimmed.is_empty() {
                    return Err("workspace name cannot be empty".to_owned());
                }
                let resolved = self
                    .resolve_workspace_selector(workspace_id.as_str())
                    .ok_or_else(|| format!("workspace not found: {workspace_id}"))?;
                self.store
                    .rename_workspace(&resolved.id, trimmed)
                    .map_err(|e| e.to_string())?;
                let updated = {
                    let mut list = self.workspaces.write().unwrap_or_else(|e| e.into_inner());
                    let ws = list
                        .iter_mut()
                        .find(|w| w.id == resolved.id)
                        .ok_or_else(|| format!("workspace not found: {workspace_id}"))?;
                    ws.name = trimmed.to_owned();
                    ws.clone()
                };
                self.emit(RuntimeUiEvent::WorkspaceChanged);
                to_json(&updated)
            }

            IpcCommand::WorkspaceReorder { ordered_ids } => {
                let mut resolved_ids = Vec::with_capacity(ordered_ids.len());
                for sel in &ordered_ids {
                    let ws = self
                        .resolve_workspace_selector(sel.as_str())
                        .ok_or_else(|| format!("workspace not found: {sel}"))?;
                    resolved_ids.push(ws.id);
                }
                self.store
                    .reorder_workspaces(&resolved_ids)
                    .map_err(|e| e.to_string())?;
                let active_id = self
                    .active_workspace
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                let records = self
                    .store
                    .list_workspace_records()
                    .map_err(|e| e.to_string())?;
                {
                    let mut list = self.workspaces.write().unwrap_or_else(|e| e.into_inner());
                    *list = records
                        .iter()
                        .map(|rec| {
                            let is_active = active_id.as_ref() == Some(&rec.id);
                            rec.to_workspace_folder(is_active)
                        })
                        .collect();
                }
                self.emit(RuntimeUiEvent::WorkspaceChanged);
                self.list_workspaces_enriched().await
            }

            IpcCommand::WorkspaceSetCollapsed {
                workspace_id,
                collapsed,
            } => {
                let resolved = self
                    .resolve_workspace_selector(workspace_id.as_str())
                    .ok_or_else(|| format!("workspace not found: {workspace_id}"))?;
                self.store
                    .set_workspace_collapsed(&resolved.id, collapsed)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::WorkspaceChanged);
                Ok(json!({
                    "workspace_id": resolved.id,
                    "collapsed": collapsed,
                }))
            }

            IpcCommand::WorkspaceFocus { workspace_id } => {
                let resolved_id = match workspace_id {
                    Some(sel) => {
                        let ws = self
                            .resolve_workspace_selector(sel.as_str())
                            .ok_or_else(|| format!("workspace not found: {sel}"))?;
                        Some(ws.id)
                    }
                    None => None,
                };
                if let Ok(mut guard) = self.focused_workspace.write() {
                    *guard = resolved_id.clone();
                }
                let pref_val: Option<String> =
                    resolved_id.as_ref().map(|w| w.as_str().to_owned());
                let _ = self.store.set_pref("aexus.ide.focusedWorkspace", &pref_val);
                self.emit(RuntimeUiEvent::WorkspaceChanged);
                Ok(json!({
                    "focused_workspace_id": resolved_id,
                }))
            }

            IpcCommand::WorkspaceGitStatus { workspace_id, dir } => {
                let target_path = if let Some(d) = dir {
                    PathBuf::from(d)
                } else if let Some(ws_sel) = workspace_id {
                    let ws = self
                        .resolve_workspace_selector(ws_sel.as_str())
                        .ok_or_else(|| format!("workspace not found: {ws_sel}"))?;
                    if !ws.root.is_local() {
                        return Err(format!(
                            "git status is only supported for local workspaces: {}",
                            ws.root.to_uri()
                        ));
                    }
                    PathBuf::from(ws.root.path)
                } else {
                    let active_local = {
                        let list = self.workspaces.read().unwrap_or_else(|e| e.into_inner());
                        list.iter()
                            .find(|w| w.active && w.root.is_local())
                            .or_else(|| list.iter().find(|w| w.root.is_local()))
                            .map(|w| PathBuf::from(&w.root.path))
                    };
                    active_local.unwrap_or_else(|| {
                        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
                    })
                };
                let summary = git_status_summary_async(target_path)
                    .await
                    .map_err(|e| e.to_string())?;
                let contract = WorkspaceGitStatusSummary {
                    branch: summary.branch,
                    ahead: summary.ahead,
                    behind: summary.behind,
                    staged: summary.staged_files.len(),
                    unstaged: summary.unstaged_files.len(),
                    untracked: summary.untracked_files.len(),
                };
                to_json(&contract)
            }

            IpcCommand::WorkspaceFsMutate {
                op,
                path,
                new_path,
                content,
            } => self.exec_fs_mutate(&op, &path, new_path.as_deref(), content.as_deref()).await,

            IpcCommand::WorkspaceListFiles { root, max_depth } => {
                let depth = max_depth.unwrap_or(1);
                if root.is_local() {
                    let path = root.path.clone();
                    let entries = tokio::task::spawn_blocking(move || {
                        list_directory(&path, None, depth)
                    })
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
                    to_json(&entries)
                } else {
                    let entries = self.remote.ls(&root).await.map_err(|e| e.to_string())?;
                    to_json(&entries)
                }
            }

            IpcCommand::WorkspaceSearch {
                root,
                query,
                case_sensitive,
                regex,
                max_results,
            } => {
                if !root.is_local() {
                    return Err(format!(
                        "remote workspace search not yet supported for {}",
                        root.to_uri()
                    ));
                }
                let path = root.path.clone();
                let mut opts = SearchOptions::new(query, regex, max_results.unwrap_or(200));
                if case_sensitive {
                    opts.case_sensitive = Some(true);
                }
                let matches = tokio::task::spawn_blocking(move || {
                    search_workspace_with_options(&path, &opts)
                })
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
                to_json(&matches)
            }

            IpcCommand::WorkspaceListWorktrees { root } => {
                if !root.is_local() {
                    return Err(format!(
                        "worktrees are only supported for local repositories: {}",
                        root.to_uri()
                    ));
                }
                let path = root.path.clone();
                let worktrees = tokio::task::spawn_blocking(move || {
                    WorktreeManager::new(&path).list_worktrees()
                })
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
                to_json(&worktrees)
            }

            IpcCommand::WorkspaceOmniJump { query, limit } => {
                let workspaces = self
                    .workspaces
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                let hosts = self.remote.list_hosts();
                let terminals = self
                    .terminals
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .list();
                let sessions = self.sessions.list(None, None).await;
                let active_local_root = workspaces
                    .iter()
                    .find(|w| w.active && w.root.is_local())
                    .or_else(|| workspaces.iter().find(|w| w.root.is_local()))
                    .map(|w| w.root.path.clone());

                let max_items = limit.unwrap_or(25);
                let results = tokio::task::spawn_blocking(move || {
                    let mut idx = OmniJumpIndex::new();
                    let commands: Vec<JumpItem> = builtin_command_entries()
                        .iter()
                        .map(|entry| JumpItem {
                            kind: JumpItemKind::Command,
                            title: entry.title.to_owned(),
                            subtitle: Some(entry.subtitle.to_owned()),
                            target_uri: entry.uri.to_owned(),
                            score: 0,
                        })
                        .collect();
                    idx.set_commands(commands);
                    idx.set_workspaces(&workspaces);
                    idx.set_hosts(&hosts);
                    idx.set_terminals(&terminals);
                    idx.set_sessions(&sessions);
                    if let Some(root) = active_local_root {
                        let _ = idx.index_workspace(root);
                    }
                    idx.query(&query, max_items)
                })
                .await
                .map_err(|e| e.to_string())?;
                to_json(&results)
            }

            other => Err(format!("unhandled workspace command: {other:?}")),
        }
    }

    async fn list_workspaces_enriched(&self) -> Result<Value, String> {
        self.wait_for_initial_discovery().await;
        let folders = self
            .workspaces
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let records_map: HashMap<WorkspaceId, WorkspaceRecord> = self
            .store
            .list_workspace_records()
            .unwrap_or_default()
            .into_iter()
            .map(|r| (r.id.clone(), r))
            .collect();
        let all_sessions = self
            .sessions
            .list_filtered(SessionListFilter {
                include_hidden: true,
                ..Default::default()
            })
            .await;
        let active_ids: HashSet<aexus_contract::SessionId> = self
            .list_active_sessions(None, None, None)
            .await
            .into_iter()
            .filter(|a| a.activity != ActiveSessionActivity::Exited)
            .map(|a| a.session_id)
            .collect();

        let items: Vec<WorkspaceListItem> = folders
            .into_iter()
            .enumerate()
            .map(|(idx, folder)| {
                let rec = records_map.get(&folder.id);
                let mut item = WorkspaceListItem {
                    collapsed: rec.map(|r| r.collapsed).unwrap_or(false),
                    sort_order: rec.map(|r| r.sort_order).unwrap_or(idx as i64),
                    session_count: 0,
                    active_session_count: 0,
                    hidden_session_count: 0,
                    folder,
                };
                for sess in &all_sessions {
                    if session_matches_workspace(
                        sess.workspace_id.as_ref(),
                        &sess.host,
                        &sess.cwd,
                        &item.folder,
                    ) {
                        if sess.hidden {
                            item.hidden_session_count += 1;
                        } else {
                            item.session_count += 1;
                        }
                        if active_ids.contains(&sess.id) {
                            item.active_session_count += 1;
                        }
                    }
                }
                item
            })
            .collect();

        to_json(&items)
    }

    async fn exec_fs_mutate(
        &self,
        op: &str,
        raw_path: &str,
        new_path: Option<&str>,
        content: Option<&str>,
    ) -> Result<Value, String> {
        let action = op.trim().to_ascii_lowercase();
        let resource = parse_mutate_resource(raw_path)?;

        if resource.is_local() {
            let local_path = PathBuf::from(&resource.path);
            match action.as_str() {
                "create" | "write" | "touch" => {
                    if let Some(parent) = local_path.parent()
                        && !parent.as_os_str().is_empty()
                    {
                        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    }
                    std::fs::write(&local_path, content.unwrap_or(""))
                        .map_err(|e| e.to_string())?;
                    self.emit(RuntimeUiEvent::WorkspaceChanged);
                    Ok(json!({ "ok": true, "action": "create", "path": resource.path }))
                }
                "mkdir" | "create_dir" => {
                    std::fs::create_dir_all(&local_path).map_err(|e| e.to_string())?;
                    self.emit(RuntimeUiEvent::WorkspaceChanged);
                    Ok(json!({ "ok": true, "action": "mkdir", "path": resource.path }))
                }
                "rename" | "move" => {
                    let dst_raw = new_path.ok_or_else(|| {
                        "rename requires new_path target".to_owned()
                    })?;
                    let dst_res = parse_mutate_resource(dst_raw)?;
                    if !dst_res.is_local() {
                        return Err("cannot rename local path to remote URI".to_owned());
                    }
                    let dst_path = PathBuf::from(&dst_res.path);
                    if let Some(parent) = dst_path.parent()
                        && !parent.as_os_str().is_empty()
                    {
                        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    }
                    std::fs::rename(&local_path, &dst_path).map_err(|e| e.to_string())?;
                    let rebound = self.docs.rename_local_path(&local_path, &dst_path);
                    self.emit(RuntimeUiEvent::WorkspaceChanged);
                    if !rebound.is_empty() {
                        self.emit(RuntimeUiEvent::EditorChanged);
                    }
                    Ok(json!({
                        "ok": true,
                        "action": "rename",
                        "path": resource.path,
                        "new_path": dst_res.path,
                    }))
                }
                "delete" | "remove" | "rm" => {
                    let meta = std::fs::symlink_metadata(&local_path)
                        .map_err(|_| format!("path not found: {}", resource.path))?;
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        std::fs::remove_file(&local_path).map_err(|e| e.to_string())?;
                    } else {
                        std::fs::remove_dir_all(&local_path).map_err(|e| e.to_string())?;
                    }
                    self.emit(RuntimeUiEvent::WorkspaceChanged);
                    Ok(json!({ "ok": true, "action": "delete", "path": resource.path }))
                }
                _ => Err(format!(
                    "unsupported fs action '{op}' (expected create, mkdir, rename, or delete)"
                )),
            }
        } else {
            let host = self.resolve_host_id_or_alias(&resource.host)?;
            let remote_res = ResourceId::remote(host.id.clone(), resource.path.clone());
            match action.as_str() {
                "create" | "write" | "touch" => {
                    self.remote
                        .write_text(&remote_res, content.unwrap_or(""))
                        .await
                        .map_err(|e| e.to_string())?;
                    self.emit(RuntimeUiEvent::WorkspaceChanged);
                    Ok(json!({ "ok": true, "action": "create", "path": remote_res.to_uri() }))
                }
                "mkdir" | "create_dir" => {
                    let cmd = format!("mkdir -p -- {}", shell_quote_posix(&remote_res.path));
                    let res = self
                        .remote
                        .exec(&host.id, &cmd, None, None)
                        .await
                        .map_err(|e| e.to_string())?;
                    if res.exit_code != 0 {
                        return Err(format!("remote mkdir failed: {}", res.stderr.trim()));
                    }
                    self.remote.invalidate_path(&host.id, &remote_res.path);
                    self.emit(RuntimeUiEvent::WorkspaceChanged);
                    Ok(json!({ "ok": true, "action": "mkdir", "path": remote_res.to_uri() }))
                }
                "rename" | "move" => {
                    let dst_raw = new_path.ok_or_else(|| {
                        "rename requires new_path target".to_owned()
                    })?;
                    if dst_raw.trim().starts_with("file://") {
                        return Err("cannot rename remote resource to a local file:// URI".to_owned());
                    }
                    let dst_res = parse_mutate_resource(dst_raw)?;
                    if !dst_res.is_local() {
                        let dst_host = self.resolve_host_id_or_alias(&dst_res.host)?;
                        if dst_host.id != host.id {
                            return Err(format!(
                                "cross-host rename is not supported ({} -> {})",
                                host.id, dst_host.id
                            ));
                        }
                    }
                    let dst_path = dst_res.path;
                    let cmd = format!(
                        "mv -- {} {}",
                        shell_quote_posix(&remote_res.path),
                        shell_quote_posix(&dst_path)
                    );
                    let res = self
                        .remote
                        .exec(&host.id, &cmd, None, None)
                        .await
                        .map_err(|e| e.to_string())?;
                    if res.exit_code != 0 {
                        return Err(format!("remote rename failed: {}", res.stderr.trim()));
                    }
                    self.remote.invalidate_path(&host.id, &remote_res.path);
                    self.remote.invalidate_path(&host.id, &dst_path);
                    self.emit(RuntimeUiEvent::WorkspaceChanged);
                    Ok(json!({
                        "ok": true,
                        "action": "rename",
                        "path": remote_res.to_uri(),
                        "new_path": ResourceId::remote(host.id, dst_path).to_uri(),
                    }))
                }
                "delete" | "remove" | "rm" => {
                    let trimmed_remote = remote_res.path.trim().trim_end_matches('/');
                    if matches!(trimmed_remote, "" | "." | ".." | "~") {
                        return Err(format!(
                            "refusing to delete unsafe remote root path: '{}'",
                            remote_res.path
                        ));
                    }
                    let cmd = format!("rm -rf -- {}", shell_quote_posix(&remote_res.path));
                    let res = self
                        .remote
                        .exec(&host.id, &cmd, None, None)
                        .await
                        .map_err(|e| e.to_string())?;
                    if res.exit_code != 0 {
                        return Err(format!("remote delete failed: {}", res.stderr.trim()));
                    }
                    self.remote.invalidate_path(&host.id, &remote_res.path);
                    self.emit(RuntimeUiEvent::WorkspaceChanged);
                    Ok(json!({ "ok": true, "action": "delete", "path": remote_res.to_uri() }))
                }
                _ => Err(format!(
                    "unsupported fs action '{op}' (expected create, mkdir, rename, or delete)"
                )),
            }
        }
    }
}

fn normalize_workspace_root(root: ResourceId) -> ResourceId {
    if root.is_local()
        && Path::new(&root.path).exists()
        && let Ok(canon) = std::fs::canonicalize(&root.path)
    {
        return ResourceId::local(canon.to_string_lossy().into_owned());
    }
    root
}

fn parse_mutate_resource(raw: &str) -> Result<ResourceId, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("path cannot be empty".to_owned());
    }
    if trimmed.starts_with("file://") || trimmed.starts_with("aexus-ssh://") {
        ResourceId::from_uri(trimmed).map_err(|e| format!("invalid URI '{trimmed}': {e}"))
    } else if let Some((host, path)) = trimmed.split_once(':')
        && !host.is_empty()
        && host.len() > 1
        && !host.contains('/')
        && !host.contains('\\')
        && path.starts_with('/')
    {
        Ok(ResourceId::remote(HostId::new(host), path))
    } else {
        Ok(ResourceId::local(trimmed))
    }
}
