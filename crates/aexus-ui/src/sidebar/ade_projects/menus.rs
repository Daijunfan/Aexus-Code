//! ADE Projects, Agent Sessions, and Git Worktrees context menus via `components::ContextMenuSpec`.

use std::path::PathBuf;

use aexus_contract::{HostId, WorkbenchMode, WorkspaceId};
use gpui::{ClipboardItem, Context, Entity};

use crate::assets::icon;
use crate::components::{ContextMenuSpec, reveal_in_file_manager};
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::{
    EnginePickerPopoverState, SidebarConfirmModal, SidebarMenuTarget,
};
use crate::state::WorkbenchOverlay;

impl SidebarView {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn open_engine_picker(
        &mut self,
        workspace_id: Option<WorkspaceId>,
        host: HostId,
        cwd: String,
        title: String,
        anchor_x: f32,
        anchor_y: f32,
        cx: &mut Context<Self>,
    ) {
        self.add_project_menu = None;
        self.context_menu = None;
        self.engine_picker_popover = Some(EnginePickerPopoverState {
            workspace_id,
            host,
            cwd,
            title,
            anchor_x,
            anchor_y,
        });
        cx.notify();
    }

    /// Opens the workbench-root scrollable `Restore Hidden Sessions` modal (`C-3`),
    /// never clipped inside the 280px sidebar.
    pub(crate) fn open_restore_hidden_modal(
        &mut self,
        workspace_id: Option<WorkspaceId>,
        workspace_name: String,
        cx: &mut Context<Self>,
    ) {
        self.add_project_menu = None;
        self.context_menu = None;
        self.engine_picker_popover = None;
        let (resolved_id, resolved_name) = match workspace_id {
            Some(wid) => (wid, workspace_name),
            None => self
                .ctx
                .current_workspace()
                .or_else(|| self.ctx.workspaces().into_iter().next())
                .map(|w| (w.id, w.name))
                .unwrap_or_else(|| (WorkspaceId::new(""), "All Projects".to_owned())),
        };
        self.ctx
            .open_workbench_overlay(WorkbenchOverlay::RestoreHiddenSessionsModal {
                workspace_id: resolved_id,
                workspace_name: resolved_name,
            });
        cx.notify();
    }

    pub(crate) fn build_ade_context_menu(
        &self,
        mut spec: ContextMenuSpec,
        ent: &Entity<Self>,
        ax: f32,
        ay: f32,
        target: SidebarMenuTarget,
    ) -> ContextMenuSpec {
        match target {
            SidebarMenuTarget::AdeHeaderMore => {
                let (e1, e2, e3, e4, e5) = (ent.clone(), ent.clone(), ent.clone(), ent.clone(), ent.clone());
                spec.action_with_icon("ctx-adehdr-add-local", "Add Local Project…", icon::FOLDER_LIBRARY, Some("⇧⌘A"), move |_, w, cx| {
                    e1.update(cx, |this, cx| { this.context_menu = None; this.trigger_add_project_local(w, cx); });
                })
                .action_with_icon("ctx-adehdr-add-remote", "Add Remote SSH Project…", icon::CLOUD, Some("⌥⇧⌘A"), move |_, w, cx| {
                    e2.update(cx, |this, cx| { this.context_menu = None; this.trigger_add_project_remote(w, cx); });
                })
                .separator()
                .action_with_icon("ctx-adehdr-restore-all", "Add Existing Sessions…", icon::HISTORY, Option::<&str>::None, move |_, w, cx| {
                    e3.update(cx, |this, cx| { this.context_menu = None; this.trigger_restore_hidden_modal(w, cx); });
                })
                .action_with_icon("ctx-adehdr-collapse-all", "Collapse All Projects", icon::COLLAPSE_ALL, Option::<&str>::None, move |_, _, cx| {
                    e4.update(cx, |this, cx| { this.context_menu = None; this.collapse_all_ade_projects(cx); });
                })
                .action_with_icon("ctx-adehdr-refresh", "Refresh Projects & Sessions", icon::REFRESH, Option::<&str>::None, move |_, _, cx| {
                    e5.update(cx, |this, cx| { this.context_menu = None; this.refresh_all(cx); });
                })
            }
            SidebarMenuTarget::AdeProject { ws_id, ws_name, host, root_path, hidden_wt_count } => {
                let hidden_sess_count = self.ctx.hidden_cached_sessions(Some(&ws_id)).len();
                let (e_new, w_new, h_new, p_new, n_new) = (ent.clone(), ws_id.clone(), host.clone(), root_path.clone(), ws_name.clone());
                let (e_res, w_res, n_res) = (ent.clone(), ws_id.clone(), ws_name.clone());
                spec = spec
                    .header(ws_name.clone())
                    .action_with_icon("ctx-adep-new-session", "New Session…", icon::ADD, Option::<&str>::None, move |_, _, cx| {
                        e_new.update(cx, |this, cx| {
                            this.context_menu = None;
                            this.open_engine_picker(Some(w_new.clone()), h_new.clone(), p_new.clone(), n_new.clone(), ax, ay, cx);
                        });
                    })
                    .action_with_icon("ctx-adep-restore", "Add Existing Sessions…", icon::HISTORY, Option::<&str>::None, move |_, _, cx| {
                        e_res.update(cx, |this, cx| {
                            this.context_menu = None;
                            this.open_restore_hidden_modal(Some(w_res.clone()), n_res.clone(), cx);
                        });
                    });
                if hidden_sess_count > 0 {
                    let (e_rh, w_rh) = (ent.clone(), ws_id.clone());
                    spec = spec.action_with_icon(
                        "ctx-adep-restore-hidden",
                        format!("Restore Hidden Sessions ({hidden_sess_count})"),
                        icon::EYE,
                        Option::<&str>::None,
                        move |_, _, cx| {
                            e_rh.update(cx, |this, cx| {
                                this.context_menu = None;
                                if let Err(err) = this.ctx.restore_all_hidden(Some(w_rh.clone())) {
                                    this.ctx.set_status_notice(format!("Restore failed: {err}"), true);
                                }
                                this.refresh_ade_data(cx);
                                this.rebuild_ade_items_with_cx(cx);
                                cx.notify();
                            });
                        },
                    );
                }

                if host.is_local() {
                    let (e_wt, w_wt, p_wt) = (ent.clone(), ws_id.clone(), PathBuf::from(&root_path));
                    spec = spec.action_with_icon("ctx-adep-new-wt", "Create Git Worktree…", icon::GIT_BRANCH, Option::<&str>::None, move |_, w, cx| {
                        e_wt.update(cx, |this, cx| { this.context_menu = None; this.start_create_worktree(w_wt.clone(), p_wt.clone(), w, cx); });
                    });
                    if hidden_wt_count > 0 {
                        let (e_rwt, w_rwt) = (ent.clone(), ws_id.clone());
                        spec = spec.action_with_icon("ctx-adep-restore-wt", format!("Restore Hidden Worktrees ({hidden_wt_count})"), icon::EYE, Option::<&str>::None, move |_, _, cx| {
                            e_rwt.update(cx, |this, cx| { this.context_menu = None; this.restore_hidden_worktrees_for_workspace(&w_rwt, cx); });
                        });
                    }
                }
                let (e_ide, w_ide) = (ent.clone(), ws_id.clone());
                spec = spec.separator().action_with_icon("ctx-adep-open-ide", "Open in IDE", icon::FILES, Option::<&str>::None, move |_, _, cx| {
                    e_ide.update(cx, |this, cx| { this.context_menu = None; this.ctx.focus_workspace(&w_ide); this.ctx.set_mode(WorkbenchMode::Ide); cx.notify(); });
                });
                if host.is_local() {
                    let (e_t, p_t, e_r, p_r) = (ent.clone(), PathBuf::from(&root_path), ent.clone(), PathBuf::from(&root_path));
                    spec = spec
                        .action_with_icon("ctx-adep-terminal", "Open Shell Terminal", icon::TERMINAL, Option::<&str>::None, move |_, _, cx| {
                            e_t.update(cx, |this, cx| { this.context_menu = None; this.ctx.open_terminal_in_dir(p_t.clone()); cx.notify(); });
                        })
                        .action_with_icon("ctx-adep-reveal", if cfg!(target_os = "macos") { "Reveal in Finder" } else { "Reveal in File Manager" }, icon::LINK_EXTERNAL, Option::<&str>::None, move |_, _, cx| {
                            e_r.update(cx, |this, cx| { this.context_menu = None; reveal_in_file_manager(&p_r); cx.notify(); });
                        });
                }
                let (e_ren, w_ren, e_rem, w_rem, e_del) = (ent.clone(), ws_id.clone(), ent.clone(), ws_id.clone(), ent.clone());
                spec.separator()
                    .action_with_icon("ctx-adep-rename", "Rename Project", icon::EDIT, Option::<&str>::None, move |_, w, cx| {
                        e_ren.update(cx, |this, cx| { this.context_menu = None; this.start_ade_project_rename(w_ren.clone(), ws_name.clone(), w, cx); });
                    })
                    .action_with_icon("ctx-adep-remove", "Remove Project", icon::CLOSE, Option::<&str>::None, move |_, _, cx| {
                        e_rem.update(cx, |this, cx| { this.context_menu = None; this.ctx.remove_project(&w_rem); this.refresh_all(cx); });
                    })
                    .danger_with_icon(
                        "ctx-adep-delete",
                        "Delete Project…",
                        icon::TRASH,
                        Some(if cfg!(target_os = "macos") { "⌘⌫" } else { "Del" }),
                        move |_, _, cx| {
                            e_del.update(cx, |this, cx| this.request_delete_project_modal(&ws_id, cx));
                        },
                    )
            }
            SidebarMenuTarget::AdeSession { session, workspace_id, is_active } => {
                let (e_o, s_o) = (ent.clone(), session.id.clone());
                let (e_r, s_r, t_r) = (ent.clone(), session.id.clone(), session.effective_title().to_owned());
                let (e_h, s_h, w_h) = (ent.clone(), session.id.clone(), workspace_id.clone());
                spec = spec
                    .action_with_icon("ctx-ades-open", "Open in Main Area", icon::TERMINAL, Some("Enter"), move |_, _, cx| {
                        e_o.update(cx, |this, cx| {
                            this.context_menu = None;
                            if let Err(err) = this.ctx.open_or_focus_agent_session_tab(s_o.clone()) {
                                this.ctx.set_status_notice(format!("Failed to open session: {err}"), true);
                            }
                            cx.notify();
                        });
                    })
                    .action_with_icon("ctx-ades-rename", "Rename Session", icon::EDIT, Some("F2"), move |_, w, cx| {
                        e_r.update(cx, |this, cx| { this.context_menu = None; this.start_ade_session_rename(s_r.clone(), t_r.clone(), w, cx); });
                    })
                    .action_with_icon(
                        "ctx-ades-hide",
                        "Remove from Project",
                        icon::CLOSE,
                        Some(if cfg!(target_os = "macos") { "⌫" } else { "Backspace" }),
                        move |_, _, cx| {
                            e_h.update(cx, |this, cx| { this.context_menu = None; this.remove_ade_session_from_folder(w_h.clone(), s_h.clone(), cx); });
                        },
                    );
                let external_running = self.ctx.session_manager.external_session_running(&session);
                let has_local_pty = session.pty_terminal_id.is_some()
                    || self
                        .ctx
                        .terminal_registry
                        .read()
                        .ok()
                        .and_then(|r| r.terminal_for_session(&session.id))
                        .is_some();
                let is_pure_webview = !has_local_pty && self.ctx.is_session_using_webview(&session.id);
                let show_interrupt = !external_running && is_active && has_local_pty;
                let show_restart = !external_running && !is_pure_webview && (is_active || has_local_pty);
                if show_interrupt || show_restart {
                    spec = spec.separator();
                    if show_interrupt {
                        let (e_i, s_i) = (ent.clone(), session.id.clone());
                        spec = spec.action_with_icon("ctx-ades-interrupt", "Interrupt (Ctrl+C)", icon::DEBUG_STOP, Option::<&str>::None, move |_, _, cx| {
                            e_i.update(cx, |this, cx| {
                                this.context_menu = None;
                                if let Err(err) = this.ctx.interrupt_session(&s_i) {
                                    this.ctx.set_status_notice(format!("Interrupt failed: {err}"), true);
                                }
                                cx.notify();
                            });
                        });
                    }
                    if show_restart {
                        let (e_rs, s_rs) = (ent.clone(), session.id.clone());
                        spec = spec.action_with_icon("ctx-ades-restart", "Restart / Resume Session", icon::DEBUG_RESTART, Option::<&str>::None, move |_, _, cx| {
                            e_rs.update(cx, |this, cx| {
                                this.context_menu = None;
                                if let Err(err) = this.ctx.restart_session_pty(&s_rs) {
                                    this.ctx.set_status_notice(format!("Restart failed: {err}"), true);
                                }
                                cx.notify();
                            });
                        });
                    }
                }
                let (e_cp, s_cp, e_del) = (ent.clone(), session.id.as_str().to_owned(), ent.clone());
                spec.separator()
                    .action_with_icon("ctx-ades-copy-id", "Copy Session ID", icon::COPY, Option::<&str>::None, move |_, _, cx| {
                        cx.write_to_clipboard(ClipboardItem::new_string(s_cp.clone()));
                        e_cp.update(cx, |this, cx| { this.context_menu = None; cx.notify(); });
                    })
                    .separator()
                    .danger_with_icon(
                        "ctx-ades-delete-perm",
                        "Delete Permanently…",
                        icon::TRASH,
                        Some(if cfg!(target_os = "macos") { "⌘⌫" } else { "Del" }),
                        move |_, _, cx| {
                            e_del.update(cx, |this, cx| {
                                this.context_menu = None;
                                this.request_delete_session_modal((*session).clone(), Some(workspace_id.clone()), cx);
                            });
                        },
                    )
            }
            SidebarMenuTarget::AdeSessionsBatch { session_ids, workspace_id } => {
                let n = session_ids.len();
                let (e_o, ids_o) = (ent.clone(), session_ids.clone());
                let (e_h, ids_h, w_h) = (ent.clone(), session_ids.clone(), workspace_id);
                let (e_d, ids_d) = (ent.clone(), session_ids);
                spec.header(format!("{n} Sessions Selected"))
                    .action_with_icon("ctx-adesb-open", format!("Open {n} Sessions"), icon::TERMINAL, Option::<&str>::None, move |_, _, cx| {
                        e_o.update(cx, |this, cx| {
                            this.context_menu = None;
                            for sid in &ids_o {
                                if let Err(err) = this.ctx.open_or_focus_agent_session_tab(sid.clone()) {
                                    this.ctx.set_status_notice(format!("Failed to open session: {err}"), true);
                                }
                            }
                            cx.notify();
                        });
                    })
                    .action_with_icon(
                        "ctx-adesb-hide",
                        format!("Remove {n} Selected from Project"),
                        icon::CLOSE,
                        Some(if cfg!(target_os = "macos") { "⌫" } else { "Backspace" }),
                        move |_, _, cx| {
                            e_h.update(cx, |this, cx| {
                                this.context_menu = None;
                                this.remove_selected_ade_sessions_batch(ids_h.clone(), w_h.clone(), cx);
                            });
                        },
                    )
                    .separator()
                    .danger_with_icon(
                        "ctx-adesb-delete",
                        format!("Delete {n} Selected Permanently…"),
                        icon::TRASH,
                        Some(if cfg!(target_os = "macos") { "⌘⌫" } else { "Del" }),
                        move |_, _, cx| {
                            e_d.update(cx, |this, cx| {
                                this.context_menu = None;
                                this.confirm_modal = Some(SidebarConfirmModal::DeleteSessionsBatch {
                                    session_ids: ids_d.clone(),
                                });
                                cx.notify();
                            });
                        },
                    )
            }
            SidebarMenuTarget::AdeWorktree { ws_id, repo_root, wt_path, branch_label } => {
                let (e_s, w_s, p_s, b_s) = (ent.clone(), ws_id, wt_path.clone(), branch_label.clone());
                let (e_t, b_t, p_t) = (ent.clone(), branch_label.clone(), wt_path.clone());
                let (e_p, p_p, e_r, p_r) = (ent.clone(), PathBuf::from(&wt_path), ent.clone(), PathBuf::from(&wt_path));
                let (e_h, p_h, e_d) = (ent.clone(), wt_path.clone(), ent.clone());
                spec.header(format!("Worktree: {branch_label}"))
                    .action_with_icon("ctx-wt-new-session", "New Agent Session in Worktree…", icon::ADD, Option::<&str>::None, move |_, _, cx| {
                        e_s.update(cx, |this, cx| { this.context_menu = None; this.open_engine_picker(Some(w_s.clone()), HostId::local(), p_s.clone(), b_s.clone(), ax, ay, cx); });
                    })
                    .action_with_icon("ctx-wt-terminal", "Open Worktree Terminal", icon::TERMINAL, Option::<&str>::None, move |_, _, cx| {
                        e_t.update(cx, |this, cx| { this.context_menu = None; this.open_or_focus_worktree_terminal(&b_t, &p_t, cx); });
                    })
                    .action_with_icon("ctx-wt-open-project", "Open Worktree as Project", icon::FOLDER_LIBRARY, Option::<&str>::None, move |_, _, cx| {
                        e_p.update(cx, |this, cx| {
                            this.context_menu = None;
                            if let Err(err) = this.ctx.open_workspace_folder(&p_p) {
                                this.ctx.set_status_notice(format!("Open worktree project failed: {err}"), true);
                            }
                            this.refresh_all(cx);
                        });
                    })
                    .action_with_icon("ctx-wt-reveal", "Reveal in Finder", icon::LINK_EXTERNAL, Option::<&str>::None, move |_, _, cx| {
                        e_r.update(cx, |this, cx| { this.context_menu = None; reveal_in_file_manager(&p_r); cx.notify(); });
                    })
                    .separator()
                    .action_with_icon("ctx-wt-hide", "Hide Worktree from List", icon::EYE_CLOSED, Option::<&str>::None, move |_, _, cx| {
                        e_h.update(cx, |this, cx| { this.context_menu = None; this.hide_worktree_from_list(p_h.clone(), cx); });
                    })
                    .danger_with_icon("ctx-wt-delete", "Delete Worktree on Disk…", icon::TRASH, Option::<&str>::None, move |_, _, cx| {
                        e_d.update(cx, |this, cx| {
                            this.context_menu = None;
                            this.confirm_modal = Some(SidebarConfirmModal::DeleteWorktree { repo_root: repo_root.clone(), wt_path: wt_path.clone(), label: branch_label.clone() });
                            cx.notify();
                        });
                    })
            }
            _ => spec,
        }
    }
}
