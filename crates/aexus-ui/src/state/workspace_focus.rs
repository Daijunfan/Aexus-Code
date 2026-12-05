//! Single-project Focus Mode, host OS brand icon resolution, and Git branch detection
//! delegating cleanly to `aexus_fs::git::detect_git_branch` (zero raw Git code in `aexus-ui`).

use std::path::Path;

use aexus_contract::{HostId, OsKind, ResourceId, WorkspaceFolder, WorkspaceId};
use aexus_design::OsIconKind;

use super::context::{FOCUSED_WORKSPACE_PREF_KEY, WorkbenchContext};
use super::signals::UiRefreshEvent;

/// Detects the current Git branch for `workspace_root` by delegating to `aexus_fs::git`
/// (zero raw Git subprocesses or `.git/HEAD` parsing inside `aexus-ui`).
pub fn detect_git_branch(workspace_root: &Path) -> String {
    aexus_fs::git::detect_git_branch(workspace_root).unwrap_or_default()
}

/// Normalizes a remote project path for consistent storage and deduplication.
pub(super) fn normalize_remote_project_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("remote project path cannot be empty".to_owned());
    }
    if trimmed == "/" {
        return Ok("/".to_owned());
    }
    if trimmed == "~" || trimmed == "~/" || trimmed == "~\\" {
        return Ok("~".to_owned());
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() == 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        return Ok(trimmed.to_owned());
    }
    let stripped = trimmed.trim_end_matches(['/', '\\']);
    if stripped.is_empty() {
        return Ok("/".to_owned());
    }
    let sbytes = stripped.as_bytes();
    if sbytes.len() == 2 && sbytes[0].is_ascii_alphabetic() && sbytes[1] == b':' {
        let sep = if bytes.get(2) == Some(&b'/') { '/' } else { '\\' };
        return Ok(format!("{stripped}{sep}"));
    }
    Ok(stripped.to_owned())
}

pub(super) fn normalized_remote_path_eq(a: &str, b: &str) -> bool {
    let na = normalize_remote_project_path(a).unwrap_or_else(|_| a.trim().to_owned());
    let nb = normalize_remote_project_path(b).unwrap_or_else(|_| b.trim().to_owned());
    na == nb
}

pub(crate) fn normalize_match_path(raw: &str) -> String {
    let s = raw.trim().replace('\\', "/");
    let trimmed = s.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Strips macOS `/private` symlink prefixes (`/private/tmp` <-> `/tmp`, `/private/var` <-> `/var`,
/// `/private/etc` <-> `/etc`) so local paths always match canonicalized workspace roots without
/// requiring filesystem syscalls (`C-11`).
pub(crate) fn strip_macos_private_prefix(norm: &str) -> String {
    for alias in ["/tmp", "/var", "/etc"] {
        let prefixed = format!("/private{alias}");
        if norm == prefixed {
            return alias.to_owned();
        }
        if let Some(rest) = norm.strip_prefix(&prefixed)
            && rest.starts_with('/')
        {
            return format!("{alias}{rest}");
        }
    }
    norm.to_owned()
}

pub(crate) fn canonicalize_or_strip_private(raw: &str, is_local: bool) -> String {
    let norm = normalize_match_path(raw);
    if !is_local {
        return norm;
    }
    strip_macos_private_prefix(&norm)
}

pub(super) fn canonicalize_local_fs_path(raw: &str) -> Option<String> {
    let canon = std::fs::canonicalize(raw).ok()?;
    let norm = normalize_match_path(&canon.to_string_lossy());
    Some(strip_macos_private_prefix(&norm))
}

pub(super) fn path_belongs_to_normalized_root(norm_cwd: &str, norm_root: &str) -> bool {
    if norm_cwd == norm_root {
        return true;
    }
    if norm_root == "/" {
        return norm_cwd.starts_with('/');
    }
    norm_cwd
        .strip_prefix(norm_root)
        .is_some_and(|rest| rest.starts_with('/'))
}

#[cfg(test)]
pub(crate) fn cwd_belongs_to_root(cwd: &str, root: &str) -> bool {
    let norm_cwd = strip_macos_private_prefix(&normalize_match_path(cwd));
    let norm_root = strip_macos_private_prefix(&normalize_match_path(root));
    path_belongs_to_normalized_root(&norm_cwd, &norm_root)
}

pub(super) fn sort_workspaces_by_order(workspaces: &mut [WorkspaceFolder], order: &[String]) -> bool {
    if workspaces.len() < 2 || order.is_empty() {
        return false;
    }
    let before: Vec<WorkspaceId> = workspaces.iter().map(|w| w.id.clone()).collect();
    workspaces.sort_by_key(|ws| {
        order
            .iter()
            .position(|p| p == &ws.root.path)
            .unwrap_or(usize::MAX)
    });
    workspaces.iter().map(|w| &w.id).ne(before.iter())
}

impl WorkbenchContext {
    /// Compact file location used when a filename alone is ambiguous.
    pub(crate) fn resource_parent_label(&self, resource: &ResourceId, show_workspace: bool) -> String {
        let is_local = resource.is_local();
        let path = canonicalize_or_strip_private(&resource.path, is_local);
        let Some(workspace) = self.resolve_workspace_for_session(&resource.host, &path, None) else {
            return path.rsplit_once('/').map_or(String::new(), |(parent, _)| parent.to_owned());
        };
        let root = canonicalize_or_strip_private(&workspace.root.path, is_local);
        let relative = path.strip_prefix(&root).unwrap_or(&path).trim_start_matches('/');
        let directory = relative.rsplit_once('/').map_or("", |(dir, _)| dir);
        match (show_workspace, directory.is_empty()) {
            (true, true) => workspace.name,
            (true, false) => format!("{}/{directory}", workspace.name),
            _ => directory.to_owned(),
        }
    }

    // -------------------------------------------------------------------------
    // Single-Project Focus Mode & Navigation
    // -------------------------------------------------------------------------

    pub fn focused_workspace_id(&self) -> Option<WorkspaceId> {
        self.ui_state
            .read()
            .ok()
            .and_then(|ui| ui.focused_workspace.clone())
    }

    pub fn focused_workspace(&self) -> Option<WorkspaceFolder> {
        let fid = self.focused_workspace_id()?;
        self.workspaces
            .read()
            .ok()?
            .iter()
            .find(|w| w.id == fid)
            .cloned()
    }

    pub fn set_focused_workspace(&self, id: Option<WorkspaceId>) -> bool {
        match id {
            Some(wid) => self.focus_workspace(&wid),
            None => self.unfocus_workspace(),
        }
    }

    pub fn forward_workspace(&self) -> Option<WorkspaceFolder> {
        if self.focused_workspace_id().is_some() {
            return None;
        }
        let fwd_id = self
            .ui_state
            .read()
            .ok()
            .and_then(|ui| ui.forward_workspace.clone())?;
        self.workspaces
            .read()
            .ok()?
            .iter()
            .find(|w| w.id == fwd_id)
            .cloned()
    }

    pub fn can_go_forward_workspace(&self) -> bool {
        self.forward_workspace().is_some()
    }

    pub fn focus_workspace(&self, id: &WorkspaceId) -> bool {
        let target = self
            .workspaces
            .read()
            .ok()
            .and_then(|ws| ws.iter().find(|w| &w.id == id).cloned());
        let Some(ws) = target else {
            return false;
        };
        if let Ok(mut ui) = self.ui_state.write() {
            ui.focused_workspace = Some(ws.id.clone());
            ui.forward_workspace = None;
        }
        if let Ok(mut active) = self.active_workspace.write() {
            *active = Some(ws.id.clone());
        }
        if let Ok(mut ws_list) = self.workspaces.write() {
            for item in ws_list.iter_mut() {
                item.active = item.id == ws.id;
            }
        }
        if let Ok(mut active_host) = self.active_host.write() {
            *active_host = ws.root.host.clone();
        }
        let _ = self
            .store
            .set_pref_async(FOCUSED_WORKSPACE_PREF_KEY, &Some(ws.id.0.clone()));
        self.refresh_git_branch();
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        true
    }

    pub fn unfocus_workspace(&self) -> bool {
        let prev_id = self.ui_state.write().ok().and_then(|mut ui| {
            let prev = ui.focused_workspace.take();
            if let Some(ref pid) = prev {
                ui.forward_workspace = Some(pid.clone());
            }
            prev
        });
        if prev_id.is_none() {
            return false;
        }
        let _ = self
            .store
            .set_pref_async(FOCUSED_WORKSPACE_PREF_KEY, &Option::<String>::None);
        self.refresh_git_branch();
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        true
    }

    pub fn go_forward_workspace(&self) -> bool {
        let Some(fwd) = self.forward_workspace() else {
            return false;
        };
        self.focus_workspace(&fwd.id)
    }

    pub fn visible_workspaces(&self) -> Vec<WorkspaceFolder> {
        if let Some(focused) = self.focused_workspace() {
            return vec![focused];
        }
        self.workspaces()
    }

    pub fn current_workspace(&self) -> Option<WorkspaceFolder> {
        if let Some(focused) = self.focused_workspace() {
            return Some(focused);
        }
        let active_id = self.active_workspace_id();
        let workspaces = self.workspaces.read().ok()?;
        if let Some(id) = active_id
            && let Some(found) = workspaces.iter().find(|w| w.id == id)
        {
            return Some(found.clone());
        }
        workspaces.first().cloned()
    }

    // -------------------------------------------------------------------------
    // OS Brand Icon Resolution & Git Branch Sync
    // -------------------------------------------------------------------------

    /// Resolves the colored [`OsIconKind`] for any local or remote [`HostId`] consistently.
    pub fn resolve_os_icon_for_host(&self, host_id: &HostId) -> OsIconKind {
        if host_id.is_local() {
            if cfg!(target_os = "macos") {
                return OsIconKind::MacOs;
            } else if cfg!(target_os = "windows") {
                return OsIconKind::Windows;
            } else {
                return OsIconKind::Ubuntu;
            }
        }
        let spec = self.remote_service.get_host(host_id).or_else(|| {
            let needle = host_id.as_str();
            self.remote_service.list_hosts().into_iter().find(|h| {
                h.id == *host_id
                    || h.alias.eq_ignore_ascii_case(needle)
                    || h.hostname.eq_ignore_ascii_case(needle)
                    || h.name.eq_ignore_ascii_case(needle)
            })
        });
        if let Some(spec) = spec {
            match spec.os {
                OsKind::MacOs => OsIconKind::MacOs,
                OsKind::Windows => OsIconKind::Windows,
                OsKind::Kali => OsIconKind::Kali,
                OsKind::Debian => OsIconKind::Debian,
                OsKind::Ubuntu => OsIconKind::Ubuntu,
                OsKind::Linux | OsKind::Unknown => {
                    let hint = format!("{} {} {}", spec.alias, spec.name, spec.hostname);
                    match OsIconKind::resolve("linux", Some(&hint)) {
                        OsIconKind::Linux => OsIconKind::Ubuntu,
                        other => other,
                    }
                }
            }
        } else {
            match OsIconKind::resolve("linux", Some(host_id.as_str())) {
                OsIconKind::Linux => OsIconKind::Ubuntu,
                other => other,
            }
        }
    }

    /// Updates `cursor_status.git_branch` quietly without re-broadcasting `WorkspaceChanged`.
    pub fn sync_git_branch_quiet(&self) {
        let branch = self
            .current_workspace()
            .filter(|ws| ws.root.is_local())
            .map(|ws| detect_git_branch(Path::new(&ws.root.path)))
            .unwrap_or_default();
        let changed = if let Ok(mut ui) = self.ui_state.write() {
            if ui.cursor_status.git_branch != branch {
                ui.cursor_status.git_branch = branch;
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            self.cursor_signal.notify();
        }
    }

    /// Detects and updates `cursor_status.git_branch` from the active workspace via `aexus_fs::git`.
    pub fn refresh_git_branch(&self) {
        self.sync_git_branch_quiet();
        self.notify_ui(UiRefreshEvent::WorkspaceChanged);
    }
}
