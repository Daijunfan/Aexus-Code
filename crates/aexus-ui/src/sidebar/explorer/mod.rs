//! IDE Explorer state, concurrent local/remote directory listing (PERF-07 `JoinSet`),
//! O(1) async Outline symbol reading (PERF-01), and flattened virtual tree model.

pub mod actions;
pub mod render;
pub mod sections;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aexus_contract::{DocumentId, FileEntry, GitFileStatus, ResourceId, WorkspaceFolder, WorkspaceId};
use aexus_design::OsIconKind;
use aexus_doc::DocumentSymbol;
use gpui::{AsyncApp, Context, Entity, ScrollStrategy, Subscription, UniformListScrollHandle};

use super::SidebarView;
use super::helpers::{join_remote_dir_path, normalize_path_fast, normalize_remote_entries};
use crate::components::NativeTextInput;

const REMOTE_LS_TIMEOUT_SECS: u64 = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExplorerClipboardMode {
    Copy,
    Cut,
}

#[derive(Clone, Debug)]
pub struct ExplorerFileClipboard {
    pub ws_id: WorkspaceId,
    pub source_path: PathBuf,
    pub is_dir: bool,
    pub mode: ExplorerClipboardMode,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InlineEditKind {
    NewFile,
    NewFolder,
    Rename,
}

pub struct InlineEditState {
    pub kind: InlineEditKind,
    pub ws_id: WorkspaceId,
    pub parent_rel: String,
    pub target_rel: Option<String>,
    pub is_dir: bool,
    pub input: Entity<NativeTextInput>,
    pub _sub: Subscription,
}

#[derive(Clone, Debug)]
pub enum FlatExplorerItem {
    WorkspaceRoot {
        ws_id: WorkspaceId,
        name: String,
        root_path: PathBuf,
        is_remote: bool,
        os_kind: OsIconKind,
        host_label: Option<String>,
        expanded: bool,
    },
    InlineInput {
        ws_id: WorkspaceId,
        depth: usize,
        is_dir: bool,
    },
    Entry {
        ws_id: WorkspaceId,
        ws_root: PathBuf,
        rel_path: String,
        full_path: PathBuf,
        name: String,
        is_dir: bool,
        is_remote: bool,
        depth: usize,
        expanded: bool,
        git_status: Option<GitFileStatus>,
    },
}

pub struct ExplorerState {
    pub dir_cache: HashMap<(WorkspaceId, String), Vec<FileEntry>>,
    pending_dirs: HashSet<(WorkspaceId, String)>,
    pub expanded_dirs: HashSet<(WorkspaceId, String)>,
    pub collapsed_roots: HashSet<WorkspaceId>,
    pub workspace_section_expanded: bool,
    pub open_editors_expanded: bool,
    pub outline_expanded: bool,
    pub selected_key: Option<(WorkspaceId, String)>,
    pub hovered_key: Option<String>,
    pub inline_edit: Option<InlineEditState>,
    pub pending_focus_inline: bool,
    pub inline_focus_acquired: bool,
    pub clipboard: Option<ExplorerFileClipboard>,
    pub flat_items: Vec<FlatExplorerItem>,
    pub scroll_handle: UniformListScrollHandle,
    pub viewport_height_px: Arc<Mutex<f32>>,
    pub outline_doc_id: Option<DocumentId>,
    pub outline_symbols: Arc<[DocumentSymbol]>,
    pub refresh_gen: u64,
}

impl Default for ExplorerState {
    fn default() -> Self {
        Self {
            dir_cache: HashMap::new(),
            pending_dirs: HashSet::new(),
            expanded_dirs: HashSet::new(),
            collapsed_roots: HashSet::new(),
            workspace_section_expanded: true,
            open_editors_expanded: true,
            outline_expanded: false,
            selected_key: None,
            hovered_key: None,
            inline_edit: None,
            pending_focus_inline: false,
            inline_focus_acquired: false,
            clipboard: None,
            flat_items: Vec::new(),
            scroll_handle: UniformListScrollHandle::new(),
            viewport_height_px: Arc::new(Mutex::new(400.0)),
            outline_doc_id: None,
            outline_symbols: Arc::from([]),
            refresh_gen: 0,
        }
    }
}

impl SidebarView {
    pub(crate) fn workspace_by_id(&self, ws_id: &WorkspaceId) -> Option<WorkspaceFolder> {
        self.ctx.workspaces().into_iter().find(|w| &w.id == ws_id)
    }

    /// Reads O(1) background-computed symbols from `DocumentStore::symbols_for_document`
    /// without EVER calling `buf.text()` on the UI thread (PERF-01 fixed!).
    pub(crate) fn sync_outline_symbols(&mut self) {
        let active = self.ctx.doc_store.active_document();
        self.explorer.outline_doc_id = active.clone();
        self.explorer.outline_symbols = match active {
            Some(ref doc_id) => self.ctx.doc_store.symbols_for_document(doc_id),
            None => Arc::from([]),
        };
    }

    /// Refreshes every visible workspace root + all currently expanded subdirectories off-thread.
    /// Remote SSH directories run **concurrently via `tokio::task::JoinSet`** (PERF-07 fixed!).
    pub(crate) fn refresh_tree(&mut self, cx: &mut Context<Self>) {
        self.rebuild_explorer_items();
        self.explorer.refresh_gen = self.explorer.refresh_gen.wrapping_add(1);
        let generation = self.explorer.refresh_gen;
        let workspaces = self.ctx.visible_workspaces();
        let expanded = self.explorer.expanded_dirs.clone();
        let collapsed_roots = self.explorer.collapsed_roots.clone();

        let mut local_targets: Vec<(WorkspaceId, PathBuf, String)> = Vec::new();
        let mut remote_targets: Vec<(WorkspaceId, ResourceId, String)> = Vec::new();

        for ws in workspaces {
            if collapsed_roots.contains(&ws.id) {
                continue;
            }
            if ws.root.is_local() {
                let root_pb = PathBuf::from(&ws.root.path);
                local_targets.push((ws.id.clone(), root_pb.clone(), String::new()));
                for (eid, rel) in &expanded {
                    if eid == &ws.id && !rel.is_empty() {
                        local_targets.push((ws.id.clone(), root_pb.clone(), rel.clone()));
                    }
                }
            } else {
                remote_targets.push((ws.id.clone(), ws.root.clone(), String::new()));
                for (eid, rel) in &expanded {
                    if eid == &ws.id && !rel.is_empty() {
                        let joined = join_remote_dir_path(&ws.root.path, rel);
                        remote_targets.push((
                            ws.id.clone(),
                            ResourceId::remote(ws.root.host.clone(), joined),
                            rel.clone(),
                        ));
                    }
                }
            }
        }

        let tokio_rt = self.ctx.tokio_rt.clone();
        let remote_svc = Arc::clone(&self.ctx.remote_service);

        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let local_handle = tokio_rt.spawn_blocking(move || {
                let mut results: Vec<((WorkspaceId, String), Vec<FileEntry>)> =
                    Vec::with_capacity(local_targets.len());
                for (ws_id, root_pb, rel) in local_targets {
                    let rel_opt = (!rel.is_empty()).then_some(rel.as_str());
                    if let Ok(entries) = aexus_fs::list_directory_with_git(&root_pb, rel_opt, 1, true) {
                        results.push(((ws_id, rel), entries));
                    }
                }
                results
            });

            // PERF-07: Concurrent Tokio `JoinSet` for all remote SFTP `ls` requests!
            let remote_handle = tokio_rt.spawn(async move {
                let mut join_set = tokio::task::JoinSet::new();
                for (ws_id, res_id, rel) in remote_targets {
                    let svc = Arc::clone(&remote_svc);
                    join_set.spawn(async move {
                        let listed = tokio::time::timeout(
                            Duration::from_secs(REMOTE_LS_TIMEOUT_SECS),
                            svc.ls(&res_id),
                        )
                        .await;
                        match listed {
                            Ok(Ok(entries)) => Some(((ws_id, rel.clone()), normalize_remote_entries(&rel, entries))),
                            _ => None,
                        }
                    });
                }
                let mut out = Vec::new();
                while let Some(res) = join_set.join_next().await {
                    if let Ok(Some(item)) = res {
                        out.push(item);
                    }
                }
                out
            });

            let local = local_handle.await.unwrap_or_default();
            if !local.is_empty() {
                let _ = this.update(cx, |view, cx| {
                    if view.explorer.refresh_gen == generation {
                        view.apply_explorer_listings(local, cx);
                    }
                });
            }
            let remote = remote_handle.await.unwrap_or_default();
            if !remote.is_empty() {
                let _ = this.update(cx, |view, cx| {
                    if view.explorer.refresh_gen == generation {
                        view.apply_explorer_listings(remote, cx);
                    }
                });
            }
        })
        .detach();
    }

    fn apply_explorer_listings(
        &mut self,
        listings: impl IntoIterator<Item = ((WorkspaceId, String), Vec<FileEntry>)>,
        cx: &mut Context<Self>,
    ) {
        let mut changed = false;
        for (key, entries) in listings {
            if self.explorer.dir_cache.get(&key) != Some(&entries) {
                changed |= !self.explorer.collapsed_roots.contains(&key.0)
                    && (key.1.is_empty() || self.explorer.expanded_dirs.contains(&key));
                self.explorer.dir_cache.insert(key, entries);
            }
        }
        if changed {
            self.rebuild_explorer_items();
            cx.notify();
        }
    }

    pub(crate) fn toggle_workspace_root(&mut self, ws_id: &WorkspaceId, cx: &mut Context<Self>) {
        if self.explorer.collapsed_roots.remove(ws_id) {
            self.request_explorer_directory(ws_id, "", cx);
            let expanded: Vec<_> = self.explorer.expanded_dirs.iter()
                .filter_map(|(id, path)| (id == ws_id).then(|| path.clone()))
                .collect();
            for path in expanded {
                self.request_explorer_directory(ws_id, &path, cx);
            }
        } else {
            self.explorer.collapsed_roots.insert(ws_id.clone());
        }
        self.rebuild_explorer_items();
        cx.notify();
    }

    pub(crate) fn toggle_dir(
        &mut self,
        ws_id: &WorkspaceId,
        rel_path: &str,
        cx: &mut Context<Self>,
    ) {
        let key = (ws_id.clone(), rel_path.to_owned());
        if !self.explorer.expanded_dirs.remove(&key) {
            self.explorer.expanded_dirs.insert(key);
            self.request_explorer_directory(ws_id, rel_path, cx);
        }
        self.rebuild_explorer_items();
        cx.notify();
    }

    fn request_explorer_directory(&mut self, ws_id: &WorkspaceId, rel_path: &str, cx: &mut Context<Self>) {
        let Some(ws) = self.workspace_by_id(ws_id) else {
            return;
        };
        let key = (ws_id.clone(), rel_path.to_owned());
        if !self.explorer.pending_dirs.insert(key.clone()) {
            return;
        }
        let remote = Arc::clone(&self.ctx.remote_service);
        let tokio_rt = self.ctx.tokio_rt.clone();
        let rel = rel_path.to_owned();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let listed = tokio_rt
                .spawn(async move {
                    if ws.root.is_local() {
                        let relative = (!rel.is_empty()).then_some(rel);
                        aexus_fs::tree::list_directory_async(PathBuf::from(ws.root.path), relative, 1, true).await.ok()
                    } else {
                        let path = join_remote_dir_path(&ws.root.path, &rel);
                        let resource = ResourceId::remote(ws.root.host, path);
                        tokio::time::timeout(Duration::from_secs(REMOTE_LS_TIMEOUT_SECS), remote.ls(&resource))
                            .await.ok()?.ok().map(|entries| normalize_remote_entries(&rel, entries))
                    }
                })
                .await.ok().flatten();
            let _ = this.update(cx, |view, cx| {
                view.explorer.pending_dirs.remove(&key);
                if let Some(entries) = listed {
                    view.apply_explorer_listings([(key, entries)], cx);
                }
            });
        })
        .detach();
    }

    pub(crate) fn collapse_all_dirs(&mut self, ws_id: Option<&WorkspaceId>, cx: &mut Context<Self>) {
        match ws_id {
            Some(target) => self.explorer.expanded_dirs.retain(|(id, _)| id != target),
            None => {
                self.explorer.expanded_dirs.clear();
                let workspaces = self.ctx.visible_workspaces();
                if workspaces.len() > 1 {
                    for ws in &workspaces {
                        self.explorer.collapsed_roots.insert(ws.id.clone());
                    }
                }
            }
        }
        self.rebuild_explorer_items();
        cx.notify();
    }

    pub(crate) fn reveal_path_in_explorer(&mut self, full_path_str: &str, cx: &mut Context<Self>) -> bool {
        let norm_target = normalize_path_fast(full_path_str);
        let workspaces = self.ctx.visible_workspaces();
        let Some(ws) = workspaces
            .iter()
            .filter(|w| {
                let wr = normalize_path_fast(&w.root.path);
                norm_target == wr || norm_target.starts_with(&format!("{wr}/"))
            })
            .max_by_key(|w| w.root.path.len())
            .cloned()
        else {
            return false;
        };

        let wr = normalize_path_fast(&ws.root.path);
        let rel = norm_target
            .strip_prefix(&wr)
            .unwrap_or("")
            .trim_start_matches('/')
            .to_owned();

        self.explorer.workspace_section_expanded = true;
        self.explorer.collapsed_roots.remove(&ws.id);
        let mut acc = String::new();
        let parts: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
        if parts.len() > 1 {
            for seg in &parts[..parts.len() - 1] {
                if !acc.is_empty() {
                    acc.push('/');
                }
                acc.push_str(seg);
                self.explorer.expanded_dirs.insert((ws.id.clone(), acc.clone()));
            }
        }
        self.explorer.selected_key = Some((ws.id.clone(), rel.clone()));
        self.refresh_tree(cx);
        self.rebuild_explorer_items();
        if let Some(idx) = self.explorer.flat_items.iter().position(|item| {
            matches!(item, FlatExplorerItem::Entry { ws_id, rel_path, .. } if ws_id == &ws.id && rel_path == &rel)
        }) {
            self.explorer.scroll_handle.scroll_to_item(idx, ScrollStrategy::Center);
        }
        cx.notify();
        true
    }

    /// Rebuilds the flattened Explorer virtual list from `dir_cache` + `expanded_dirs` + active `inline_edit`.
    pub(crate) fn rebuild_explorer_items(&mut self) {
        let workspaces = self.ctx.visible_workspaces();
        let multi_root = workspaces.len() > 1;
        if multi_root && !self.explorer.workspace_section_expanded {
            self.explorer.flat_items.clear();
            return;
        }
        let mut items = Vec::with_capacity(64);

        for ws in &workspaces {
            let root_expanded = !self.explorer.collapsed_roots.contains(&ws.id);
            let is_remote = !ws.root.is_local();
            let os_kind = self.ctx.resolve_os_icon_for_host(&ws.root.host);
            let host_label = if is_remote {
                self.ctx
                    .remote_service
                    .get_host(&ws.root.host)
                    .map(|h| if !h.alias.trim().is_empty() { h.alias } else { h.name })
                    .or_else(|| Some(ws.root.host.as_str().to_owned()))
            } else {
                None
            };

            items.push(FlatExplorerItem::WorkspaceRoot {
                ws_id: ws.id.clone(),
                name: ws.name.clone(),
                root_path: PathBuf::from(&ws.root.path),
                is_remote,
                os_kind,
                host_label,
                expanded: root_expanded,
            });

            if root_expanded {
                let base_depth = if multi_root { 1 } else { 0 };
                self.push_inline_new_if_parent(&mut items, &ws.id, "", base_depth);
                self.append_dir_entries(
                    &mut items,
                    &ws.id,
                    Path::new(&ws.root.path),
                    is_remote,
                    "",
                    base_depth,
                );
            }
        }
        self.explorer.flat_items = items;
    }

    fn push_inline_new_if_parent(
        &self,
        items: &mut Vec<FlatExplorerItem>,
        ws_id: &WorkspaceId,
        parent_rel: &str,
        depth: usize,
    ) {
        if let Some(ref edit) = self.explorer.inline_edit
            && edit.ws_id == *ws_id
            && matches!(edit.kind, InlineEditKind::NewFile | InlineEditKind::NewFolder)
            && edit.parent_rel == parent_rel
        {
            items.push(FlatExplorerItem::InlineInput {
                ws_id: ws_id.clone(),
                depth,
                is_dir: edit.is_dir,
            });
        }
    }

    fn append_dir_entries(
        &self,
        items: &mut Vec<FlatExplorerItem>,
        ws_id: &WorkspaceId,
        ws_root: &Path,
        is_remote: bool,
        parent_rel: &str,
        depth: usize,
    ) {
        let Some(entries) = self.explorer.dir_cache.get(&(ws_id.clone(), parent_rel.to_owned())) else {
            return;
        };
        for entry in entries {
            let is_renaming = self.explorer.inline_edit.as_ref().is_some_and(|e| {
                e.kind == InlineEditKind::Rename
                    && e.ws_id == *ws_id
                    && e.target_rel.as_deref() == Some(entry.path.as_str())
            });
            if is_renaming {
                items.push(FlatExplorerItem::InlineInput {
                    ws_id: ws_id.clone(),
                    depth,
                    is_dir: entry.is_dir,
                });
                continue;
            }
            let expanded = entry.is_dir && self.explorer.expanded_dirs.contains(&(ws_id.clone(), entry.path.clone()));
            let full_path = if is_remote {
                PathBuf::from(join_remote_dir_path(&ws_root.to_string_lossy(), &entry.path))
            } else {
                ws_root.join(&entry.path)
            };
            items.push(FlatExplorerItem::Entry {
                ws_id: ws_id.clone(),
                ws_root: ws_root.to_path_buf(),
                rel_path: entry.path.clone(),
                full_path,
                name: entry.name.clone(),
                is_dir: entry.is_dir,
                is_remote,
                depth,
                expanded,
                git_status: entry.git_status,
            });
            if expanded {
                self.push_inline_new_if_parent(items, ws_id, &entry.path, depth + 1);
                self.append_dir_entries(items, ws_id, ws_root, is_remote, &entry.path, depth + 1);
            }
        }
    }
}
