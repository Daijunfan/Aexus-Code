//! Project / Workspace CRUD, enriched `WorkspaceListItem` snapshots, SQLite persistence,
//! transactional reordering, collapse state, and automatic scoped session discovery triggers.

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use aexus_contract::{
    HostId, OsKind, ResourceId, SessionId, WorkspaceFolder, WorkspaceId, WorkspaceListItem,
};
use aexus_remote::{is_windows_drive_path, shell_quote_posix};
use aexus_session::encode_powershell_utf16le_base64;
use aexus_store::WorkspaceRecord;
use uuid::Uuid;

use super::context::{
    ADE_CURATED_SESSIONS_PREF_KEY, FOCUSED_WORKSPACE_PREF_KEY, WORKSPACE_ORDER_PREF_KEY,
    WorkbenchContext,
};
use super::signals::UiRefreshEvent;
use super::workspace_focus::{
    canonicalize_local_fs_path, canonicalize_or_strip_private, normalize_remote_project_path,
    normalized_remote_path_eq, path_belongs_to_normalized_root, sort_workspaces_by_order,
};

impl WorkbenchContext {
    // -------------------------------------------------------------------------
    // Project / Workspace Listing & Session Matching
    // -------------------------------------------------------------------------

    /// Returns all currently added workspace folders in display order.
    pub fn workspaces(&self) -> Vec<WorkspaceFolder> {
        self.workspaces
            .read()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    /// Returns enriched [`WorkspaceListItem`] entries (with collapse state, sort order, and
    /// live visible / active / hidden session counts) for ADE Left Sidebar rendering.
    pub(crate) fn workspace_list_items(
        &self,
        active: &[aexus_contract::ActiveSessionSnapshot],
    ) -> Vec<WorkspaceListItem> {
        let folders = self.workspaces();
        let collapsed_map = self
            .ui_state
            .read()
            .map(|ui| ui.collapsed_workspaces.clone())
            .unwrap_or_default();
        let cached = self.cached_sessions();
        let active_ids: HashSet<&SessionId> = active.iter().map(|s| &s.session_id).collect();

        let mut visible_counts = vec![0usize; folders.len()];
        let mut active_counts = vec![0usize; folders.len()];
        let mut hidden_counts = vec![0usize; folders.len()];

        for sess in cached.iter() {
            if let Some(ws_idx) = Self::match_workspace_index(
                &folders,
                &sess.host,
                &sess.cwd,
                sess.workspace_id.as_ref(),
            ) {
                if sess.hidden {
                    hidden_counts[ws_idx] += 1;
                } else {
                    visible_counts[ws_idx] += 1;
                }
                if active_ids.contains(&sess.id) {
                    active_counts[ws_idx] += 1;
                }
            }
        }

        folders
            .into_iter()
            .enumerate()
            .map(|(idx, folder)| {
                let collapsed = collapsed_map.get(&folder.id).copied().unwrap_or(false);
                WorkspaceListItem {
                    folder,
                    collapsed,
                    sort_order: idx as i64,
                    session_count: visible_counts[idx],
                    active_session_count: active_counts[idx],
                    hidden_session_count: hidden_counts[idx],
                }
            })
            .collect()
    }

    pub fn active_workspace_id(&self) -> Option<WorkspaceId> {
        self.active_workspace.read().ok().and_then(|g| g.clone())
    }

    /// Selects an existing project folder (local or remote SSH) as the active workspace,
    /// immediately syncing `active_host` to that workspace's host so new terminals route
    /// to that project's host and directory.
    pub fn select_workspace(&self, id: &WorkspaceId) -> bool {
        let workspace_changed = self.active_workspace_id().as_ref() != Some(id);
        let selected_host = {
            let Ok(mut workspaces) = self.workspaces.write() else {
                return false;
            };
            let Some(host) = workspaces
                .iter()
                .find(|item| &item.id == id)
                .map(|item| item.root.host.clone())
            else {
                return false;
            };
            if workspace_changed {
                for item in workspaces.iter_mut() {
                    item.active = item.id == *id;
                }
            }
            host
        };

        if workspace_changed && let Ok(mut active) = self.active_workspace.write() {
            *active = Some(id.clone());
        }
        let host_changed = if let Ok(mut active_host) = self.active_host.write()
            && *active_host != selected_host
        {
            *active_host = selected_host;
            true
        } else {
            false
        };
        if workspace_changed {
            self.sync_git_branch_quiet();
        }
        if workspace_changed || host_changed {
            self.notify_ui(UiRefreshEvent::WorkspaceSelectionChanged);
        }
        true
    }

    pub(super) fn select_workspace_for_file(&self, resource: &ResourceId) {
        if self.focused_workspace_id().is_none()
            && let Some(workspace) = self.resolve_workspace_for_session(&resource.host, &resource.path, None)
        {
            self.select_workspace(&workspace.id);
        }
    }

    /// Resolves the best-matching project folder for a session using explicit `workspace_id`
    /// first, then longest-prefix `(host, cwd)` path match (`ux_spec.md` §5.2).
    pub fn resolve_workspace_for_session(
        &self,
        host: &HostId,
        cwd: &str,
        explicit_ws: Option<&WorkspaceId>,
    ) -> Option<WorkspaceFolder> {
        let folders = self.workspaces();
        let idx = Self::match_workspace_index(&folders, host, cwd, explicit_ws)?;
        folders.into_iter().nth(idx)
    }

    pub(crate) fn match_workspace_index(
        folders: &[WorkspaceFolder],
        host: &HostId,
        cwd: &str,
        explicit_ws: Option<&WorkspaceId>,
    ) -> Option<usize> {
        if let Some(wid) = explicit_ws
            && let Some(idx) = folders.iter().position(|w| &w.id == wid)
        {
            return Some(idx);
        }
        if cwd.trim().is_empty() {
            return None;
        }
        let is_local = host.is_local();
        let norm_cwd = canonicalize_or_strip_private(cwd, is_local);
        if let Some((idx, _)) = folders
            .iter()
            .enumerate()
            .filter(|(_, w)| &w.root.host == host)
            .filter_map(|(idx, w)| {
                let norm_root = canonicalize_or_strip_private(&w.root.path, is_local);
                path_belongs_to_normalized_root(&norm_cwd, &norm_root)
                    .then_some((idx, norm_root.len()))
            })
            .max_by_key(|(_, root_len)| *root_len)
        {
            return Some(idx);
        }

        // Local symlink fallback (e.g. arbitrary user symlink pointing into a workspace root).
        if is_local
            && let Some(canon_cwd) = canonicalize_local_fs_path(cwd)
        {
            return folders
                .iter()
                .enumerate()
                .filter(|(_, w)| w.root.host.is_local())
                .filter_map(|(idx, w)| {
                    let canon_root = canonicalize_local_fs_path(&w.root.path)
                        .unwrap_or_else(|| canonicalize_or_strip_private(&w.root.path, true));
                    path_belongs_to_normalized_root(&canon_cwd, &canon_root)
                        .then_some((idx, canon_root.len()))
                })
                .max_by_key(|(_, root_len)| *root_len)
                .map(|(idx, _)| idx);
        }
        None
    }

    // -------------------------------------------------------------------------
    // Add / Remove / Rename / Reorder / Collapse Projects
    // -------------------------------------------------------------------------

    /// Adds (or activates if already present) a local or remote SSH project folder, persists it
    /// to SQLite, triggers immediate scoped session discovery, and notifies all views.
    pub fn add_project(
        &self,
        root: ResourceId,
        name: Option<String>,
    ) -> Result<WorkspaceId, String> {
        if root.is_local() {
            self.open_workspace_folder_named(Path::new(&root.path), name)
        } else {
            self.open_remote_workspace_folder(root.host, &root.path, name)
        }
    }

    pub fn open_workspace_folder(&self, path: &Path) -> Result<WorkspaceId, String> {
        self.open_workspace_folder_named(path, None)
    }

    fn open_workspace_folder_named(
        &self,
        path: &Path,
        custom_name: Option<String>,
    ) -> Result<WorkspaceId, String> {
        let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        if !resolved.is_dir() {
            return Err(format!(
                "workspace path is not a directory: {}",
                resolved.display()
            ));
        }
        let path_str = resolved.to_string_lossy().into_owned();

        if let Ok(mut workspaces) = self.workspaces.write()
            && let Some(existing_id) = workspaces
                .iter()
                .find(|w| {
                    w.root.host.is_local()
                        && canonicalize_or_strip_private(&w.root.path, true)
                            == canonicalize_or_strip_private(&path_str, true)
                })
                .map(|w| w.id.clone())
        {
            for ws in workspaces.iter_mut() {
                ws.active = ws.id == existing_id;
            }
            drop(workspaces);
            if let Ok(mut active) = self.active_workspace.write() {
                *active = Some(existing_id.clone());
            }
            if let Ok(mut active_host) = self.active_host.write() {
                *active_host = HostId::local();
            }
            self.refresh_git_branch();
            self.trigger_scoped_discovery(HostId::local(), path_str, true);
            self.notify_ui(UiRefreshEvent::HostsChanged);
            self.notify_ui(UiRefreshEvent::LayoutChanged);
            return Ok(existing_id);
        }

        let name = custom_name
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                resolved
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_else(|| path_str.clone());
        let now_ms = chrono::Utc::now().timestamp_millis();
        let ws_id = WorkspaceId::new(format!("ws-{}", Uuid::new_v4()));
        let folder = WorkspaceFolder {
            id: ws_id.clone(),
            name,
            root: ResourceId::local(path_str.clone()),
            active: true,
            added_at_ms: now_ms,
        };

        let sort_order = self
            .workspaces
            .read()
            .map(|w| w.len() as i64)
            .unwrap_or(0);
        let record = WorkspaceRecord::from_workspace_folder(&folder, sort_order, false, now_ms);
        self.store
            .upsert_workspace_async(&record)
            .map_err(|err| err.to_string())?;

        if let Ok(mut workspaces) = self.workspaces.write() {
            for ws in workspaces.iter_mut() {
                ws.active = false;
            }
            workspaces.push(folder);
        }
        if let Ok(mut ui) = self.ui_state.write() {
            ui.collapsed_workspaces.insert(ws_id.clone(), false);
        }
        if let Ok(mut active) = self.active_workspace.write() {
            *active = Some(ws_id.clone());
        }
        if let Ok(mut active_host) = self.active_host.write() {
            *active_host = HostId::local();
        }
        self.refresh_git_branch();
        self.trigger_scoped_discovery(HostId::local(), path_str, true);
        self.notify_ui(UiRefreshEvent::HostsChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        Ok(ws_id)
    }

    pub fn open_remote_workspace_folder(
        &self,
        host_id: HostId,
        remote_path: &str,
        name: Option<String>,
    ) -> Result<WorkspaceId, String> {
        let norm_path = normalize_remote_project_path(remote_path)?;

        if let Ok(mut workspaces) = self.workspaces.write()
            && let Some(existing_id) = workspaces
                .iter()
                .find(|w| w.root.host == host_id && normalized_remote_path_eq(&w.root.path, &norm_path))
                .map(|w| w.id.clone())
        {
            for ws in workspaces.iter_mut() {
                ws.active = ws.id == existing_id;
            }
            drop(workspaces);
            if let Ok(mut active) = self.active_workspace.write() {
                *active = Some(existing_id.clone());
            }
            if let Ok(mut active_host) = self.active_host.write() {
                *active_host = host_id.clone();
            }
            self.sync_git_branch_quiet();
            self.trigger_scoped_discovery(host_id, norm_path, true);
            self.notify_ui(UiRefreshEvent::WorkspaceChanged);
            self.notify_ui(UiRefreshEvent::HostsChanged);
            self.notify_ui(UiRefreshEvent::LayoutChanged);
            return Ok(existing_id);
        }

        let display_name = name
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                norm_path
                    .split(['/', '\\'])
                    .rfind(|seg| !seg.is_empty() && *seg != "~")
                    .map(ToOwned::to_owned)
            })
            .or_else(|| {
                self.remote_service
                    .get_host(&host_id)
                    .map(|h| {
                        if !h.alias.trim().is_empty() {
                            h.alias
                        } else {
                            h.name
                        }
                    })
                    .filter(|s| !s.trim().is_empty())
            })
            .unwrap_or_else(|| host_id.as_str().to_owned());

        let now_ms = chrono::Utc::now().timestamp_millis();
        let ws_id = WorkspaceId::new(format!("ws-{}", Uuid::new_v4()));
        let folder = WorkspaceFolder {
            id: ws_id.clone(),
            name: display_name,
            root: ResourceId::remote(host_id.clone(), norm_path.clone()),
            active: true,
            added_at_ms: now_ms,
        };

        let sort_order = self
            .workspaces
            .read()
            .map(|w| w.len() as i64)
            .unwrap_or(0);
        let record = WorkspaceRecord::from_workspace_folder(&folder, sort_order, false, now_ms);
        self.store
            .upsert_workspace_async(&record)
            .map_err(|err| err.to_string())?;

        if let Ok(mut workspaces) = self.workspaces.write() {
            for ws in workspaces.iter_mut() {
                ws.active = false;
            }
            workspaces.push(folder);
        }
        if let Ok(mut ui) = self.ui_state.write() {
            ui.collapsed_workspaces.insert(ws_id.clone(), false);
        }
        if let Ok(mut active) = self.active_workspace.write() {
            *active = Some(ws_id.clone());
        }
        if let Ok(mut active_host) = self.active_host.write() {
            *active_host = host_id.clone();
        }
        self.sync_git_branch_quiet();
        self.trigger_scoped_discovery(host_id, norm_path, true);
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        self.notify_ui(UiRefreshEvent::HostsChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        Ok(ws_id)
    }

    pub(crate) fn trigger_scoped_discovery(&self, host: HostId, project_cwd: String, force: bool) {
        if !host.is_local() {
            if let Some(spec) = self.remote_service.get_host(&host) {
                self.session_manager.register_host_spec(spec);
            } else if self.session_manager.lookup_host_spec(&host).is_none() {
                return;
            }
        }
        let this = self.clone();
        self.tokio_rt.spawn(async move {
            let discovered = if host.is_local() {
                this.session_manager
                    .discover_local_sessions_cached(Some(&project_cwd), force)
                    .await
            } else {
                this.session_manager
                    .discover_remote_sessions_cached(&host, Some(&project_cwd), force)
                    .await
                    .unwrap_or(0)
            };
            if discovered > 0 {
                this.refresh_cached_sessions_async().await;
                this.notify_ui(UiRefreshEvent::SessionChanged);
                this.notify_ui(UiRefreshEvent::WorkspaceChanged);
            }
        });
    }

    /// Removes a project from SQLite and in-memory state (never deleting files or sessions on disk).
    pub fn remove_project(&self, id: &WorkspaceId) -> bool {
        let mut existed = false;
        let next_active = if let Ok(mut workspaces) = self.workspaces.write() {
            let before = workspaces.len();
            workspaces.retain(|w| &w.id != id);
            existed = workspaces.len() != before;
            let was_active = self.active_workspace_id().as_ref() == Some(id);
            if was_active {
                let first = workspaces.first().map(|w| (w.id.clone(), w.root.host.clone()));
                for (idx, ws) in workspaces.iter_mut().enumerate() {
                    ws.active = idx == 0;
                }
                Some(first)
            } else {
                None
            }
        } else {
            None
        };
        if !existed {
            return false;
        }
        let _ = self.store.delete_workspace_async(id);
        if let Some(replacement) = next_active {
            let (id, host) = match replacement {
                Some((id, host)) => (Some(id), host),
                None => (None, HostId::local()),
            };
            if let Ok(mut active) = self.active_workspace.write() {
                *active = id;
            }
            if let Ok(mut active_host) = self.active_host.write() {
                *active_host = host;
            }
        }
        let curated_persist = if let Ok(mut ui) = self.ui_state.write() {
            ui.collapsed_workspaces.remove(id);
            if ui.focused_workspace.as_ref() == Some(id) {
                ui.focused_workspace = None;
            }
            if ui.forward_workspace.as_ref() == Some(id) {
                ui.forward_workspace = None;
            }
            ui.ade_curated_sessions
                .remove(id.as_str())
                .map(|_| ui.ade_curated_sessions.clone())
        } else {
            None
        };
        if let Some(curated_map) = curated_persist {
            let _ = self
                .store
                .set_pref_async(ADE_CURATED_SESSIONS_PREF_KEY, &curated_map);
        }
        self.refresh_git_branch();
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        true
    }

    pub fn remove_workspace_folder(&self, id: &WorkspaceId) {
        let _ = self.remove_project(id);
    }

    pub(crate) async fn delete_project_from_disk(&self, project: &WorkspaceFolder) -> Result<(), String> {
        if !self.workspaces().iter().any(|ws| ws.id == project.id && ws.root == project.root) {
            return Err("The project has changed. Open its menu again.".into());
        }
        let root = &project.root;
        if root.path.trim().is_empty() {
            return Err("The project folder is missing.".into());
        }
        let windows = if root.is_local() {
            let path = root.path.clone();
            tokio::task::spawn_blocking(move || delete_local_project_directory(Path::new(&path)))
                .await
                .map_err(|err| err.to_string())??;
            cfg!(windows)
        } else {
            let host = self.remote_service.get_host(&root.host)
                .ok_or_else(|| format!("SSH host '{}' is unavailable.", root.host))?;
            let windows = host.os == OsKind::Windows || is_windows_drive_path(&root.path);
            let command = remote_project_delete_command(&root.path, windows);
            let result = self.remote_service.exec(&host.id, &command, None, Some(120_000)).await;
            self.remote_service.bump_host_generation(&host.id);
            let result = result.map_err(|err| err.to_string())?;
            if result.exit_code != 0 {
                let message = result.stderr.trim();
                return Err(if message.is_empty() {
                    format!("SSH deletion exited with status {}.", result.exit_code)
                } else {
                    message.to_owned()
                });
            }
            windows
        };

        let normalize = |path: &str| {
            let path = canonicalize_or_strip_private(path, root.is_local());
            if windows { path.to_lowercase() } else { path }
        };
        let root_path = normalize(&root.path);
        let was_deleted = |resource: &ResourceId| {
            resource.host == root.host
                && path_belongs_to_normalized_root(&normalize(&resource.path), &root_path)
        };
        for workspace in self.workspaces().into_iter().filter(|ws| was_deleted(&ws.root)) {
            self.remove_project(&workspace.id);
        }
        for tab in self.doc_store.tabs_snapshot().iter() {
            if !tab.dirty && was_deleted(&tab.resource) {
                self.close_doc_tab(&tab.document_id);
            }
        }
        Ok(())
    }

    /// Renames a project's display name in SQLite and in-memory state.
    pub fn rename_project(
        &self,
        id: &WorkspaceId,
        name: String,
    ) -> Result<WorkspaceFolder, String> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err("project name cannot be empty".to_owned());
        }
        let updated = {
            let mut workspaces = self
                .workspaces
                .write()
                .map_err(|_| "workspaces lock poisoned".to_owned())?;
            let ws = workspaces
                .iter_mut()
                .find(|w| &w.id == id)
                .ok_or_else(|| format!("workspace not found: {id}"))?;
            ws.name = trimmed.to_owned();
            ws.clone()
        };
        self.store
            .rename_workspace(id, trimmed)
            .map_err(|err| err.to_string())?;
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        Ok(updated)
    }

    /// Reorders projects to match `ordered_ids` (keeping unlisted projects afterwards), persists
    /// transactional `sort_order` + preference key to SQLite, and notifies views.
    pub fn reorder_projects(&self, ordered_ids: Vec<WorkspaceId>) -> bool {
        if ordered_ids.is_empty() {
            return false;
        }
        let (final_ids, path_order) = {
            let Ok(mut workspaces) = self.workspaces.write() else {
                return false;
            };
            if workspaces.len() < 2 {
                return false;
            }
            let before: Vec<WorkspaceId> = workspaces.iter().map(|w| w.id.clone()).collect();
            let mut seen = HashSet::new();
            let mut reordered = Vec::with_capacity(workspaces.len());
            for id in &ordered_ids {
                if seen.insert(id.clone())
                    && let Some(pos) = workspaces.iter().position(|w| &w.id == id)
                {
                    reordered.push(workspaces[pos].clone());
                }
            }
            for ws in workspaces.iter() {
                if seen.insert(ws.id.clone()) {
                    reordered.push(ws.clone());
                }
            }
            let changed = reordered.iter().map(|w| &w.id).ne(before.iter());
            if !changed {
                return false;
            }
            *workspaces = reordered;
            let final_ids: Vec<WorkspaceId> = workspaces.iter().map(|w| w.id.clone()).collect();
            let path_order: Vec<String> = workspaces.iter().map(|w| w.root.path.clone()).collect();
            (final_ids, path_order)
        };

        let store = Arc::clone(&self.store);
        self.tokio_rt.spawn_blocking(move || {
            let _ = store.reorder_workspaces(&final_ids);
            let _ = store.set_pref(WORKSPACE_ORDER_PREF_KEY, &path_order);
        });
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        true
    }

    pub fn reorder_workspace(&self, source_id: &WorkspaceId, target_id: &WorkspaceId) -> bool {
        if source_id == target_id {
            return false;
        }
        let mut ids: Vec<WorkspaceId> = self.workspaces().into_iter().map(|w| w.id).collect();
        let Some(src_idx) = ids.iter().position(|id| id == source_id) else {
            return false;
        };
        let Some(dst_idx) = ids.iter().position(|id| id == target_id) else {
            return false;
        };
        if src_idx == dst_idx {
            return false;
        }
        let moved = ids.remove(src_idx);
        ids.insert(dst_idx, moved);
        self.reorder_projects(ids)
    }

    pub fn apply_saved_workspace_order(&self) -> bool {
        let Ok(Some(order)) = self.store.get_pref::<Vec<String>>(WORKSPACE_ORDER_PREF_KEY) else {
            return false;
        };
        if order.is_empty() {
            return false;
        }
        if let Ok(mut workspaces) = self.workspaces.write() {
            sort_workspaces_by_order(&mut workspaces, &order)
        } else {
            false
        }
    }

    pub fn set_workspace_collapsed(&self, id: &WorkspaceId, collapsed: bool) -> bool {
        let changed = if let Ok(mut ui) = self.ui_state.write() {
            let prev = ui.collapsed_workspaces.insert(id.clone(), collapsed);
            prev != Some(collapsed)
        } else {
            false
        };
        let store = Arc::clone(&self.store);
        let wid = id.clone();
        self.tokio_rt.spawn_blocking(move || {
            let _ = store.set_workspace_collapsed(&wid, collapsed);
        });
        if changed {
            self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        }
        changed
    }

    pub fn is_workspace_collapsed(&self, id: &WorkspaceId) -> bool {
        self.ui_state
            .read()
            .ok()
            .and_then(|ui| ui.collapsed_workspaces.get(id).copied())
            .unwrap_or(false)
    }

    /// Reloads workspace records, collapsed flags, and focused-workspace preference from SQLite
    /// into [`WorkbenchContext`] (so external IPC commands such as `WorkspaceSetCollapsed`,
    /// `WorkspaceFocus`, `WorkspaceRename`, and `WorkspaceReorder` reflect instantaneously in UI).
    pub fn reload_workspaces_from_store(&self) {
        if let Ok(records) = self.store.list_workspace_records() {
            let active_id = self.active_workspace_id();
            if let Ok(mut ui) = self.ui_state.write() {
                ui.collapsed_workspaces.clear();
                for rec in &records {
                    ui.collapsed_workspaces.insert(rec.id.clone(), rec.collapsed);
                }
            }
            if !records.is_empty()
                && let Ok(mut workspaces) = self.workspaces.write()
            {
                *workspaces = records
                    .iter()
                    .map(|rec| {
                        let is_active = active_id.as_ref() == Some(&rec.id);
                        rec.to_workspace_folder(is_active)
                    })
                    .collect();
            }
        }

        if let Ok(Some(pref)) = self
            .store
            .get_pref::<Option<String>>(FOCUSED_WORKSPACE_PREF_KEY)
        {
            let next_focused = pref.map(WorkspaceId::new).filter(|wid| {
                self.workspaces
                    .read()
                    .ok()
                    .is_some_and(|ws| ws.iter().any(|w| &w.id == wid))
            });
            if let Ok(mut ui) = self.ui_state.write() {
                ui.focused_workspace = next_focused;
            }
        }
    }
}

fn delete_local_project_directory(path: &Path) -> Result<(), String> {
    let target = path
        .parent()
        .zip(path.file_name())
        .filter(|_| path.is_absolute())
        .map(|(parent, name)| parent.join(name))
        .ok_or("Choose a project folder with an absolute path below the filesystem root.")?;
    if !std::fs::symlink_metadata(&target).map_err(|err| err.to_string())?.is_dir() {
        return Err("The project location is not a directory.".into());
    }
    let resolved = target.canonicalize().map_err(|err| err.to_string())?;
    if resolved.parent().is_none()
        || dirs::home_dir().and_then(|home| home.canonicalize().ok()).is_some_and(|home| home.starts_with(&resolved))
    {
        return Err("The filesystem root and home directory cannot be deleted as projects.".into());
    }
    std::fs::remove_dir_all(target).map_err(|err| err.to_string())
}

fn remote_project_delete_command(path: &str, windows: bool) -> String {
    if windows {
        let path = path.strip_prefix('/').filter(|p| is_windows_drive_path(p)).unwrap_or(path);
        let literal = encode_powershell_utf16le_base64(&path.replace('/', "\\"));
        let script = format!(
            r#"$ErrorActionPreference = 'Stop'
$path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('{literal}'))
$dir = Get-Item -LiteralPath $path -Force
if (!$dir.PSIsContainer -or $dir.PSProvider.Name -ne 'FileSystem' -or !$dir.Parent -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {{
    throw 'Select a project directory below the filesystem root.'
}}
$homePath = (Get-Item -LiteralPath $HOME -Force).FullName
if ($dir.FullName -eq $homePath -or $homePath.StartsWith($dir.FullName + '\', [StringComparison]::OrdinalIgnoreCase)) {{
    throw 'The home directory cannot be deleted as a project.'
}}
[IO.Directory]::Delete($dir.FullName, $true)"#
        );
        return format!(
            "powershell -NoProfile -NonInteractive -EncodedCommand {}",
            encode_powershell_utf16le_base64(&script)
        );
    }

    let script = r#"set -eu
CDPATH=
path=$1
case "$path" in
    /*) ;;
    "~") path=$HOME ;;
    "~/"*) path="$HOME/${path#??}" ;;
    *) path="$HOME/$path" ;;
esac
name=${path##*/}
case "$name" in
    ''|.|..) printf '%s\n' 'Select a project directory below the filesystem root.' >&2; exit 1 ;;
esac
parent=$(cd -P "${path%/*}/" && pwd -P)
target=${parent%/}/$name
home=$(cd -P "$HOME" && pwd -P)
case "$home" in
    "$target"|"$target/"*) printf '%s\n' 'The home directory cannot be deleted as a project.' >&2; exit 1 ;;
esac
if [ ! -d "$target" ] || [ -L "$target" ]; then
    printf '%s\n' 'The project directory is missing or is a symbolic link.' >&2
    exit 1
fi
rm -r -- "$target""#;
    format!("sh -c {} aexus {}", shell_quote_posix(script), shell_quote_posix(path))
}
