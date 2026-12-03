//! IDE Source Control state & Git actions — 100% backed by `aexus_fs::git::*`
//! (ZERO raw `Command::new("git")` in UI!).

pub mod render;

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use aexus_contract::{GitFileStatus, WorkspaceId};
use aexus_fs::{
    GitStatusSummary, git_commit, git_discard_all, git_discard_paths, git_stage_all,
    git_stage_paths, git_status_summary_async, git_unstage_all, git_unstage_paths,
};
use gpui::prelude::*;
use gpui::{AsyncApp, Context, Entity, UniformListScrollHandle, Window};

use crate::components::{NativeTextInput, TextInputEvent, TextInputOptions};
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::SidebarConfirmModal;
use crate::state::{UiRefreshEvent, WorkbenchContext};

#[derive(Clone, Debug)]
pub struct ScmRepoState {
    pub ws_id: WorkspaceId,
    pub ws_name: String,
    pub root_path: PathBuf,
    pub summary: GitStatusSummary,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ScmGroupKind {
    Staged,
    Changes,
    Untracked,
}

#[derive(Clone, Debug)]
pub enum FlatScmItem {
    WorkspaceHeader {
        ws_id: WorkspaceId,
        ws_name: String,
        branch: String,
        total_changes: usize,
    },
    GroupHeader {
        ws_id: WorkspaceId,
        repo_root: PathBuf,
        kind: ScmGroupKind,
        count: usize,
        collapsed: bool,
    },
    FileRow {
        repo_root: PathBuf,
        rel_path: String,
        status: GitFileStatus,
        staged: bool,
        untracked: bool,
    },
}

pub struct ScmState {
    pub commit_input: Entity<NativeTextInput>,
    pub repos: Vec<ScmRepoState>,
    pub collapsed_groups: HashSet<(WorkspaceId, ScmGroupKind)>,
    pub selected_key: Option<String>,
    pub hovered_key: Option<String>,
    pub status_message: Option<(String, bool)>,
    pub busy: bool,
    pub flat_items: Vec<FlatScmItem>,
    pub scroll_handle: UniformListScrollHandle,
    pub viewport_height_px: Arc<Mutex<f32>>,
    pub refresh_gen: u64,
}

impl ScmState {
    pub fn new(ctx: &Arc<WorkbenchContext>, cx: &mut Context<SidebarView>) -> Self {
        let t = ctx.theme();
        let ctx_c = Arc::clone(ctx);
        let commit_input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::new("sidebar-scm-commit-input")
                    .debug_selector("sidebar-scm-commit-input")
                    .placeholder("Message (Enter to commit)")
                    .height_px(26.0)
                    .radius_px(4.0),
                t,
                cx,
            )
            .with_theme_provider(Arc::new(move || ctx_c.theme()))
        });
        Self {
            commit_input,
            repos: Vec::new(),
            collapsed_groups: HashSet::new(),
            selected_key: None,
            hovered_key: None,
            status_message: None,
            busy: false,
            flat_items: Vec::new(),
            scroll_handle: UniformListScrollHandle::new(),
            viewport_height_px: Arc::new(Mutex::new(400.0)),
            refresh_gen: 0,
        }
    }
}

impl SidebarView {
    pub(crate) fn bind_scm_input_subscription(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let inp = self.scm.commit_input.clone();
        self._subs.push(cx.subscribe_in(&inp, window, |this, _, ev: &TextInputEvent, _, cx| {
            if matches!(ev, TextInputEvent::Submitted(_)) {
                this.submit_scm_commit(cx);
            }
        }));
    }

    pub(crate) fn active_scm_repo_root(&self) -> Option<PathBuf> {
        self.active_scm_repo().map(|r| r.root_path.clone())
    }

    fn active_scm_repo(&self) -> Option<&ScmRepoState> {
        let current = self.ctx.current_workspace().map(|workspace| workspace.id);
        self.scm.repos.iter().find(|repo| current.as_ref() == Some(&repo.ws_id))
            .or_else(|| self.scm.repos.first())
    }

    /// Refreshes Git status for all visible local workspaces off-thread via `aexus_fs::git_status_summary_async`.
    pub(crate) fn refresh_scm(&mut self, cx: &mut Context<Self>) {
        self.scm.refresh_gen = self.scm.refresh_gen.wrapping_add(1);
        let generation = self.scm.refresh_gen;
        let targets: Vec<(WorkspaceId, String, PathBuf)> = self
            .ctx
            .visible_workspaces()
            .into_iter()
            .filter(|w| w.root.is_local())
            .map(|w| (w.id, w.name, PathBuf::from(w.root.path)))
            .collect();

        let tokio_rt = self.ctx.tokio_rt.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let fetched = tokio_rt
                .spawn(async move {
                    let mut out = Vec::with_capacity(targets.len());
                    for (ws_id, ws_name, root_path) in targets {
                        if let Ok(summary) = git_status_summary_async(root_path.clone()).await {
                            out.push(ScmRepoState { ws_id, ws_name, root_path, summary });
                        }
                    }
                    out
                })
                .await
                .unwrap_or_default();

            let _ = this.update(cx, |view, cx| {
                if view.scm.refresh_gen != generation {
                    return;
                }
                view.scm.repos = fetched;
                view.rebuild_scm_items();
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn rebuild_scm_items(&mut self) {
        let multi = self.scm.repos.len() > 1;
        let mut items = Vec::new();

        for repo in &self.scm.repos {
            let staged_entries: Vec<_> = repo.summary.entries.iter().filter(|e| e.staged).collect();
            let unstaged_entries: Vec<_> = repo.summary.entries.iter().filter(|e| e.unstaged).collect();
            let untracked_entries: Vec<_> = repo.summary.entries.iter().filter(|e| e.untracked).collect();
            let total = staged_entries.len() + unstaged_entries.len() + untracked_entries.len();

            if multi {
                items.push(FlatScmItem::WorkspaceHeader {
                    ws_id: repo.ws_id.clone(),
                    ws_name: repo.ws_name.clone(),
                    branch: repo.summary.branch.clone().unwrap_or_default(),
                    total_changes: total,
                });
            }

            if !staged_entries.is_empty() {
                let collapsed = self.scm.collapsed_groups.contains(&(repo.ws_id.clone(), ScmGroupKind::Staged));
                items.push(FlatScmItem::GroupHeader {
                    ws_id: repo.ws_id.clone(),
                    repo_root: repo.root_path.clone(),
                    kind: ScmGroupKind::Staged,
                    count: staged_entries.len(),
                    collapsed,
                });
                if !collapsed {
                    for e in staged_entries {
                        items.push(FlatScmItem::FileRow {
                            repo_root: repo.root_path.clone(),
                            rel_path: e.path.clone(),
                            status: e.status,
                            staged: true,
                            untracked: false,
                        });
                    }
                }
            }

            if !unstaged_entries.is_empty() {
                let collapsed = self.scm.collapsed_groups.contains(&(repo.ws_id.clone(), ScmGroupKind::Changes));
                items.push(FlatScmItem::GroupHeader {
                    ws_id: repo.ws_id.clone(),
                    repo_root: repo.root_path.clone(),
                    kind: ScmGroupKind::Changes,
                    count: unstaged_entries.len(),
                    collapsed,
                });
                if !collapsed {
                    for e in unstaged_entries {
                        items.push(FlatScmItem::FileRow {
                            repo_root: repo.root_path.clone(),
                            rel_path: e.path.clone(),
                            status: e.status,
                            staged: false,
                            untracked: false,
                        });
                    }
                }
            }

            if !untracked_entries.is_empty() {
                let collapsed = self.scm.collapsed_groups.contains(&(repo.ws_id.clone(), ScmGroupKind::Untracked));
                items.push(FlatScmItem::GroupHeader {
                    ws_id: repo.ws_id.clone(),
                    repo_root: repo.root_path.clone(),
                    kind: ScmGroupKind::Untracked,
                    count: untracked_entries.len(),
                    collapsed,
                });
                if !collapsed {
                    for e in untracked_entries {
                        items.push(FlatScmItem::FileRow {
                            repo_root: repo.root_path.clone(),
                            rel_path: e.path.clone(),
                            status: e.status,
                            staged: false,
                            untracked: true,
                        });
                    }
                }
            }
        }
        self.scm.flat_items = items;
    }

    /// Route the relative diff target through the repository that owns the row.
    pub(crate) fn open_scm_diff(&mut self, root: &std::path::Path, rel_path: String, staged: bool, cx: &mut Context<Self>) {
        let Some(ws_id) = self.scm.repos.iter().find(|repo| repo.root_path == root).map(|repo| repo.ws_id.clone()) else {
            self.scm.status_message = Some(("Repository is no longer available.".to_owned(), true));
            cx.notify();
            return;
        };
        if self.ctx.select_workspace(&ws_id) {
            self.ctx.request_diff_target(rel_path, staged);
        } else {
            self.scm.status_message = Some(("Couldn't select repository.".to_owned(), true));
        }
        cx.notify();
    }

    /// Group actions must not stage files belonging to the other group.
    pub(crate) fn scm_stage_group(&mut self, root: PathBuf, untracked: bool, cx: &mut Context<Self>) {
        let paths: Vec<PathBuf> = self.scm.repos.iter()
            .find(|repo| repo.root_path == root)
            .map(|repo| repo.summary.entries.iter()
                .filter(|entry| if untracked { entry.untracked } else { entry.unstaged && !entry.untracked })
                .map(|entry| PathBuf::from(&entry.path))
                .collect())
            .unwrap_or_default();
        if !paths.is_empty() {
            self.scm_stage_paths(root, paths, cx);
        }
    }

    pub(crate) fn scm_stage_paths(&mut self, root: PathBuf, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        self.run_scm_op(cx, move || git_stage_paths(&root, &paths).map(|_| None).map_err(|e| e.to_string()));
    }

    pub(crate) fn scm_unstage_paths(&mut self, root: PathBuf, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        self.run_scm_op(cx, move || git_unstage_paths(&root, &paths).map(|_| None).map_err(|e| e.to_string()));
    }

    pub(crate) fn scm_stage_all(&mut self, root: PathBuf, cx: &mut Context<Self>) {
        self.run_scm_op(cx, move || git_stage_all(&root).map(|_| None).map_err(|e| e.to_string()));
    }

    pub(crate) fn scm_unstage_all(&mut self, root: PathBuf, cx: &mut Context<Self>) {
        self.run_scm_op(cx, move || git_unstage_all(&root).map(|_| None).map_err(|e| e.to_string()));
    }

    pub(crate) fn scm_discard_paths(&mut self, root: PathBuf, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        self.run_scm_op(cx, move || {
            git_discard_paths(&root, &paths)
                .map(|_| Some("Discarded changes.".to_owned()))
                .map_err(|e| e.to_string())
        });
    }

    pub(crate) fn scm_discard_all(&mut self, root: PathBuf, remove_untracked: bool, cx: &mut Context<Self>) {
        self.run_scm_op(cx, move || {
            git_discard_all(&root, remove_untracked)
                .map(|_| Some("Discarded all changes.".to_owned()))
                .map_err(|e| e.to_string())
        });
    }

    pub(crate) fn request_scm_discard_all(&mut self, root: PathBuf, cx: &mut Context<Self>) {
        let (count, has_untracked) = self
            .scm
            .repos
            .iter()
            .find(|r| r.root_path == root)
            .map(|r| {
                (
                    r.summary.unstaged_files.len() + r.summary.untracked_files.len(),
                    !r.summary.untracked_files.is_empty(),
                )
            })
            .unwrap_or((0, false));
        if count == 0 {
            return;
        }
        self.confirm_modal = Some(SidebarConfirmModal::DiscardScmAll {
            repo_root: root,
            change_count: count,
            has_untracked,
        });
        cx.notify();
    }

    pub(crate) fn submit_scm_commit(&mut self, cx: &mut Context<Self>) {
        if self.scm.busy {
            return;
        }
        let Some(repo) = self.active_scm_repo().filter(|repo| !repo.summary.entries.is_empty()).cloned() else {
            return;
        };
        let msg = self.scm.commit_input.read(cx).text().trim().to_owned();
        if msg.is_empty() {
            self.scm.status_message = Some(("Enter a commit message first.".to_owned(), true));
            cx.notify();
            return;
        }
        let stage_all = repo.summary.staged_files.is_empty()
            && (!repo.summary.unstaged_files.is_empty() || !repo.summary.untracked_files.is_empty());
        let root = repo.root_path;
        let submitted_message = self.scm.commit_input.read(cx).text().to_owned();
        let commit_input = self.scm.commit_input.clone();
        self.scm.busy = true;
        self.scm.status_message = None;
        cx.notify();

        let tokio_rt = self.ctx.tokio_rt.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let res = tokio_rt
                .spawn_blocking(move || git_commit(&root, &msg, stage_all))
                .await;
            let _ = this.update(cx, |view, cx| {
                view.scm.busy = false;
                match res {
                    Ok(Ok(summary)) => {
                        if commit_input.read(cx).text() == submitted_message.as_str() {
                            commit_input.update(cx, |inp, cx| inp.clear(cx));
                        }
                        view.scm.status_message = Some((summary, false));
                        view.ctx.refresh_git_branch();
                        view.refresh_scm(cx);
                        view.refresh_tree(cx);
                        view.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
                    }
                    Ok(Err(err)) => {
                        view.scm.status_message = Some((err.to_string(), true));
                    }
                    Err(err) => {
                        view.scm.status_message = Some((err.to_string(), true));
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn run_scm_op<F>(&mut self, cx: &mut Context<Self>, op: F)
    where
        F: FnOnce() -> Result<Option<String>, String> + Send + 'static,
    {
        if self.scm.busy {
            self.scm.status_message = Some(("Another Git operation is in progress.".to_owned(), false));
            cx.notify();
            return;
        }
        self.scm.busy = true;
        self.scm.status_message = None;
        cx.notify();
        let tokio_rt = self.ctx.tokio_rt.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let res = tokio_rt.spawn_blocking(op).await;
            let _ = this.update(cx, |view, cx| {
                view.scm.busy = false;
                match res {
                    Ok(Ok(msg)) => {
                        view.scm.status_message = msg.map(|m| (m, false));
                        view.ctx.refresh_git_branch();
                        view.refresh_scm(cx);
                        view.refresh_tree(cx);
                        view.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
                    }
                    Ok(Err(err)) => view.scm.status_message = Some((err.to_string(), true)),
                    Err(err) => view.scm.status_message = Some((err.to_string(), true)),
                }
                cx.notify();
            });
        })
        .detach();
    }
}
