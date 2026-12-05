//! Context menu dispatcher + IDE Explorer / Open Editors / Source Control context menus
//! built cleanly on `components::ContextMenuSpec`.

use std::path::PathBuf;

use aexus_design::geometry::{ACTIVITY_BAR_WIDTH, SIDEBAR_HEADER_HEIGHT, TITLEBAR_HEIGHT};
use gpui::{AnyElement, ClipboardItem, Context, Entity, Window};

use super::SidebarView;
use super::explorer::ExplorerClipboardMode;
use super::helpers::{SidebarConfirmModal, SidebarContextMenu, SidebarMenuTarget};
use crate::assets::icon;
use crate::components::{ContextMenuSpec, render_context_menu, reveal_in_file_manager};
use crate::theme::zoom_from_window;

impl SidebarView {
    /// Resolves `left-sidebar-root` window origin `(ox, oy)` so window-global click anchors convert
    /// cleanly into container-local coordinates without `+48px` / `+38px` double-offsets (`[UI-P0-02]`).
    fn sidebar_root_origin(&self, zoom: f32) -> (f32, f32) {
        self.ctx
            .bounds_registry
            .get_bounds("left-sidebar-root")
            .or_else(|| self.ctx.bounds_registry.get_bounds("left-sidebar-container"))
            .map(|b| (b.x, b.y))
            .unwrap_or_else(|| {
                let ab_w = if self.ctx.activity_bar_visible() {
                    ACTIVITY_BAR_WIDTH * zoom
                } else {
                    0.0
                };
                let tb_h = if cfg!(target_os = "macos") {
                    (TITLEBAR_HEIGHT * zoom).clamp(34.0, 38.0)
                } else {
                    TITLEBAR_HEIGHT * zoom
                };
                (ab_w, tb_h)
            })
    }

    pub(crate) fn render_active_context_menu(
        &mut self,
        menu: SidebarContextMenu,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let zoom = zoom_from_window(window);
        let (ox, oy) = self.sidebar_root_origin(zoom);
        let (local_x, local_y, win_y) = match &menu.target {
            SidebarMenuTarget::AdeHeaderMore => {
                if let Some(btn) = self.ctx.bounds_registry.get_bounds("ade-projects-more-btn") {
                    let lx = btn.x - ox;
                    let ly = btn.y + btn.height - oy + 2.0;
                    (lx, ly, ly + oy)
                } else {
                    let ly = SIDEBAR_HEADER_HEIGHT * zoom + 2.0;
                    (menu.anchor_x, ly, ly + oy)
                }
            }
            SidebarMenuTarget::ExplorerHeaderMore | SidebarMenuTarget::ScmHeaderMore => {
                let ly = SIDEBAR_HEADER_HEIGHT * zoom + 2.0;
                (menu.anchor_x, ly, ly + oy)
            }
            _ => (menu.anchor_x - ox, menu.anchor_y - oy, menu.anchor_y),
        };

        let ent = cx.entity().clone();
        let ent_dismiss = ent.clone();
        let spec = ContextMenuSpec::new("sidebar-context-menu", local_x, local_y, move |_, _, cx| {
            ent_dismiss.update(cx, |this, cx| {
                this.context_menu = None;
                cx.notify();
            });
        })
        .restore_focus(Some(self.focus_handle.clone()));

        let spec = match menu.target {
            SidebarMenuTarget::ExplorerEntry { ws_id, ws_root, rel_path, full_path, name, is_dir, is_remote } => {
                self.build_explorer_entry_menu(spec, &ent, ws_id, ws_root, rel_path, full_path, name, is_dir, is_remote)
            }
            SidebarMenuTarget::ExplorerWorkspace { ws_id, ws_name, ws_root, is_remote } => {
                self.build_explorer_workspace_menu(spec, &ent, ws_id, ws_name, ws_root, is_remote)
            }
            SidebarMenuTarget::ExplorerHeaderMore => Self::build_explorer_header_menu(spec, &ent),
            SidebarMenuTarget::OpenEditor { doc_id, path, is_local, is_preview } => {
                Self::build_open_editor_menu(spec, &ent, doc_id, path, is_local, is_preview)
            }
            SidebarMenuTarget::ScmHeaderMore => self.build_scm_header_menu(spec, &ent),
            SidebarMenuTarget::ScmFile { repo_root, rel_path, staged, untracked } => {
                Self::build_scm_file_menu(spec, &ent, repo_root, rel_path, staged, untracked)
            }
            ade_target => self.build_ade_context_menu(spec, &ent, local_x, win_y, ade_target),
        };

        render_context_menu(spec, &t, &self.menu_nav, window, cx.entity_id())
    }

    #[allow(clippy::too_many_arguments)]
    fn build_explorer_entry_menu(
        &self,
        mut spec: ContextMenuSpec,
        ent: &Entity<Self>,
        ws_id: aexus_contract::WorkspaceId,
        ws_root: PathBuf,
        rel_path: String,
        full_path: PathBuf,
        name: String,
        is_dir: bool,
        is_remote: bool,
    ) -> ContextMenuSpec {
        let dir_rel = if is_dir {
            rel_path.clone()
        } else {
            rel_path.rsplit_once('/').map(|(p, _)| p.to_owned()).unwrap_or_default()
        };
        if !is_dir {
            let (e, wid, fp, rp) = (ent.clone(), ws_id.clone(), full_path.clone(), rel_path.clone());
            spec = spec.action_with_icon("ctx-exp-open", "Open File", icon::GO_TO_FILE, Some("Enter"), move |_, _, cx| {
                e.update(cx, |this, cx| { this.context_menu = None; this.open_explorer_file(&wid, &fp, &rp, false, cx); });
            });
        }
        if !is_remote {
            let (e1, w1, d1) = (ent.clone(), ws_id.clone(), dir_rel.clone());
            let (e2, w2, d2) = (ent.clone(), ws_id.clone(), dir_rel);
            spec = spec
                .action_with_icon("ctx-exp-new-file", "New File…", icon::NEW_FILE, Option::<&str>::None, move |_, w, cx| {
                    e1.update(cx, |this, cx| { this.context_menu = None; this.start_inline_new_entry(w1.clone(), d1.clone(), false, w, cx); });
                })
                .action_with_icon("ctx-exp-new-folder", "New Folder…", icon::NEW_FOLDER, Option::<&str>::None, move |_, w, cx| {
                    e2.update(cx, |this, cx| { this.context_menu = None; this.start_inline_new_entry(w2.clone(), d2.clone(), true, w, cx); });
                })
                .separator();

            let (e_rev, fp_rev) = (ent.clone(), full_path.clone());
            let reveal_lbl = if cfg!(target_os = "macos") { "Reveal in Finder" } else { "Reveal in File Manager" };
            spec = spec.action_with_icon("ctx-exp-reveal", reveal_lbl, icon::LINK_EXTERNAL, Option::<&str>::None, move |_, _, cx| {
                e_rev.update(cx, |this, cx| { this.context_menu = None; reveal_in_file_manager(&fp_rev); cx.notify(); });
            });

            let term_dir = if is_dir { full_path.clone() } else { full_path.parent().unwrap_or(&ws_root).to_path_buf() };
            let e_term = ent.clone();
            spec = spec.action_with_icon("ctx-exp-terminal", "Open in Integrated Terminal", icon::TERMINAL, Option::<&str>::None, move |_, _, cx| {
                e_term.update(cx, |this, cx| { this.context_menu = None; this.ctx.open_terminal_in_dir(term_dir.clone()); cx.notify(); });
            });

            if is_dir {
                let (e_f, fr) = (ent.clone(), rel_path.clone());
                spec = spec.action_with_icon("ctx-exp-find", "Find in Folder…", icon::SEARCH, Option::<&str>::None, move |_, _, cx| {
                    e_f.update(cx, |this, cx| { this.context_menu = None; this.ctx.request_find_in_folder(fr.clone()); cx.notify(); });
                });
            }

            let (e_att, fp_a, nm_a) = (ent.clone(), full_path.to_string_lossy().into_owned(), name.clone());
            spec = spec
                .action_with_icon("ctx-exp-attach", "Attach to Active Agent Session", icon::SPARK, Option::<&str>::None, move |_, _, cx| {
                    e_att.update(cx, |this, cx| { this.context_menu = None; this.ctx.attach_path_to_active_session(fp_a.clone(), nm_a.clone()); cx.notify(); });
                })
                .separator();

            let (ecut, wcut, fcut) = (ent.clone(), ws_id.clone(), full_path.clone());
            let (ecpy, wcpy, fcpy) = (ent.clone(), ws_id.clone(), full_path.clone());
            spec = spec
                .action("ctx-exp-cut", "Cut", Some(if cfg!(target_os = "macos") { "⌘X" } else { "Ctrl+X" }), move |_, _, cx| {
                    ecut.update(cx, |this, cx| { this.context_menu = None; this.set_explorer_clipboard(wcut.clone(), fcut.clone(), is_dir, ExplorerClipboardMode::Cut, cx); });
                })
                .action("ctx-exp-copy", "Copy", Some(if cfg!(target_os = "macos") { "⌘C" } else { "Ctrl+C" }), move |_, _, cx| {
                    ecpy.update(cx, |this, cx| { this.context_menu = None; this.set_explorer_clipboard(wcpy.clone(), fcpy.clone(), is_dir, ExplorerClipboardMode::Copy, cx); });
                });

            if self.explorer.clipboard.is_some() {
                let (ep, wp) = (ent.clone(), ws_id.clone());
                let dst = if is_dir { full_path.clone() } else { full_path.parent().unwrap_or(&ws_root).to_path_buf() };
                spec = spec.action("ctx-exp-paste", "Paste", Some(if cfg!(target_os = "macos") { "⌘V" } else { "Ctrl+V" }), move |_, _, cx| {
                    ep.update(cx, |this, cx| { this.context_menu = None; this.paste_explorer_clipboard(wp.clone(), dst.clone(), cx); });
                });
            }
            spec = spec.separator();
        }

        let (ecp1, p1) = (ent.clone(), full_path.to_string_lossy().into_owned());
        let (ecp2, p2) = (ent.clone(), rel_path.clone());
        spec = spec
            .action_with_icon("ctx-exp-copy-path", "Copy Path", icon::COPY, Option::<&str>::None, move |_, _, cx| {
                cx.write_to_clipboard(ClipboardItem::new_string(p1.clone()));
                ecp1.update(cx, |this, cx| { this.context_menu = None; cx.notify(); });
            })
            .action("ctx-exp-copy-rel", "Copy Relative Path", Option::<&str>::None, move |_, _, cx| {
                cx.write_to_clipboard(ClipboardItem::new_string(p2.clone()));
                ecp2.update(cx, |this, cx| { this.context_menu = None; cx.notify(); });
            });

        if !is_remote {
            let (eren, wren, rren, nren) = (ent.clone(), ws_id.clone(), rel_path, name.clone());
            let (etr, wtr, ftr) = (ent.clone(), ws_id.clone(), full_path.clone());
            let epm = ent.clone();
            spec = spec
                .separator()
                .action_with_icon("ctx-exp-rename", "Rename…", icon::EDIT, Some("F2"), move |_, w, cx| {
                    eren.update(cx, |this, cx| { this.context_menu = None; this.start_inline_rename_entry(wren.clone(), rren.clone(), nren.clone(), is_dir, w, cx); });
                })
                .action_with_icon(
                    "ctx-exp-trash",
                    if cfg!(target_os = "macos") { "Move to Trash" } else { "Delete" },
                    icon::TRASH,
                    Some(if cfg!(target_os = "macos") { "⌘⌫" } else { "Del" }),
                    move |_, _, cx| {
                        etr.update(cx, |this, cx| { this.context_menu = None; this.execute_explorer_delete(wtr.clone(), ftr.clone(), is_dir, false, cx); });
                    },
                )
                .danger_with_icon("ctx-exp-delete-perm", "Delete Permanently…", icon::TRASH, Option::<&str>::None, move |_, _, cx| {
                    epm.update(cx, |this, cx| {
                        this.context_menu = None;
                        this.confirm_modal = Some(SidebarConfirmModal::DeleteExplorerPath { ws_id: ws_id.clone(), full_path: full_path.clone(), name: name.clone(), is_dir });
                        cx.notify();
                    });
                });
        }
        spec
    }

    fn build_explorer_workspace_menu(
        &self,
        mut spec: ContextMenuSpec,
        ent: &Entity<Self>,
        ws_id: aexus_contract::WorkspaceId,
        ws_name: String,
        ws_root: PathBuf,
        is_remote: bool,
    ) -> ContextMenuSpec {
        spec = spec.header(ws_name);
        if !is_remote {
            let (e1, w1, e2, w2) = (ent.clone(), ws_id.clone(), ent.clone(), ws_id.clone());
            spec = spec
                .action_with_icon("ctx-ws-new-file", "New File…", icon::NEW_FILE, Option::<&str>::None, move |_, w, cx| {
                    e1.update(cx, |this, cx| { this.context_menu = None; this.start_inline_new_entry(w1.clone(), String::new(), false, w, cx); });
                })
                .action_with_icon("ctx-ws-new-folder", "New Folder…", icon::NEW_FOLDER, Option::<&str>::None, move |_, w, cx| {
                    e2.update(cx, |this, cx| { this.context_menu = None; this.start_inline_new_entry(w2.clone(), String::new(), true, w, cx); });
                });
        }
        let e_add = ent.clone();
        let is_focused = self.ctx.focused_workspace_id().as_ref() == Some(&ws_id);
        let (e_foc, w_foc) = (ent.clone(), ws_id.clone());
        spec = spec
            .action_with_icon("ctx-ws-add-folder", "Add Project / Folder…", icon::FOLDER_LIBRARY, Some("⇧⌘A"), move |_, w, cx| {
                e_add.update(cx, |this, cx| { this.context_menu = None; this.trigger_add_project_local(w, cx); });
            })
            .action_with_icon(
                "ctx-ws-focus",
                if is_focused { "Show All Projects" } else { "Focus Only This Project" },
                icon::TARGET,
                Option::<&str>::None,
                move |_, _, cx| {
                    e_foc.update(cx, |this, cx| {
                        this.context_menu = None;
                        if is_focused { this.ctx.unfocus_workspace(); } else { this.ctx.focus_workspace(&w_foc); }
                        this.refresh_all(cx);
                    });
                },
            );
        if !is_remote {
            let (e_rev, fp_r, e_t, fp_t) = (ent.clone(), ws_root.clone(), ent.clone(), ws_root);
            spec = spec
                .separator()
                .action_with_icon("ctx-ws-reveal", if cfg!(target_os = "macos") { "Reveal in Finder" } else { "Reveal in File Manager" }, icon::LINK_EXTERNAL, Option::<&str>::None, move |_, _, cx| {
                    e_rev.update(cx, |this, cx| { this.context_menu = None; reveal_in_file_manager(&fp_r); cx.notify(); });
                })
                .action_with_icon("ctx-ws-term", "Open in Integrated Terminal", icon::TERMINAL, Option::<&str>::None, move |_, _, cx| {
                    e_t.update(cx, |this, cx| { this.context_menu = None; this.ctx.open_terminal_in_dir(fp_t.clone()); cx.notify(); });
                });
        }
        let (e_col, w_col, e_rem, w_rem, e_del) = (ent.clone(), ws_id.clone(), ent.clone(), ws_id.clone(), ent.clone());
        spec.action_with_icon("ctx-ws-collapse", "Collapse Folders", icon::COLLAPSE_ALL, Option::<&str>::None, move |_, _, cx| {
            e_col.update(cx, |this, cx| { this.context_menu = None; this.collapse_all_dirs(Some(&w_col), cx); });
        })
        .separator()
        .action_with_icon("ctx-ws-remove", "Remove from App", icon::CLOSE, Option::<&str>::None, move |_, _, cx| {
            e_rem.update(cx, |this, cx| { this.context_menu = None; this.ctx.remove_project(&w_rem); this.refresh_all(cx); });
        })
        .danger_with_icon(
            "ctx-ws-delete",
            "Delete Permanently…",
            icon::TRASH,
            Some(if cfg!(target_os = "macos") { "⌘⌫" } else { "Del" }),
            move |_, _, cx| {
                e_del.update(cx, |this, cx| {
                    this.context_menu = None;
                    this.request_delete_project_modal(&ws_id, cx);
                });
            },
        )
    }

    fn build_explorer_header_menu(spec: ContextMenuSpec, ent: &Entity<Self>) -> ContextMenuSpec {
        let (e1, e2, e3, e4) = (ent.clone(), ent.clone(), ent.clone(), ent.clone());
        spec.action_with_icon("ctx-exphdr-add-local", "Add Local Folder…", icon::FOLDER_LIBRARY, Some("⇧⌘A"), move |_, w, cx| {
            e1.update(cx, |this, cx| { this.context_menu = None; this.trigger_add_project_local(w, cx); });
        })
        .action_with_icon("ctx-exphdr-add-remote", "Add Remote SSH Project…", icon::CLOUD, Some("⌥⇧⌘A"), move |_, w, cx| {
            e2.update(cx, |this, cx| { this.context_menu = None; this.trigger_add_project_remote(w, cx); });
        })
        .separator()
        .action_with_icon("ctx-exphdr-collapse", "Collapse All Folders", icon::COLLAPSE_ALL, Option::<&str>::None, move |_, _, cx| {
            e3.update(cx, |this, cx| { this.context_menu = None; this.collapse_all_dirs(None, cx); });
        })
        .action_with_icon("ctx-exphdr-refresh", "Refresh Explorer", icon::REFRESH, Option::<&str>::None, move |_, _, cx| {
            e4.update(cx, |this, cx| { this.context_menu = None; this.refresh_tree(cx); });
        })
    }

    fn build_open_editor_menu(
        mut spec: ContextMenuSpec,
        ent: &Entity<Self>,
        doc_id: aexus_contract::DocumentId,
        path: String,
        is_local: bool,
        is_preview: bool,
    ) -> ContextMenuSpec {
        if is_preview {
            let (e_pin, d_pin) = (ent.clone(), doc_id.clone());
            spec = spec.action_with_icon("ctx-oe-pin", "Keep Open (Pin)", icon::PIN, Option::<&str>::None, move |_, _, cx| {
                e_pin.update(cx, |this, cx| { this.context_menu = None; this.ctx.pin_tab(&d_pin); cx.notify(); });
            });
        }
        let (e_cp, p_cp) = (ent.clone(), path.clone());
        spec = spec.action_with_icon("ctx-oe-copy", "Copy Path", icon::COPY, Option::<&str>::None, move |_, _, cx| {
            cx.write_to_clipboard(ClipboardItem::new_string(p_cp.clone()));
            e_cp.update(cx, |this, cx| { this.context_menu = None; cx.notify(); });
        });
        if is_local && !path.is_empty() {
            let (e_r, p_r) = (ent.clone(), PathBuf::from(&path));
            spec = spec.action_with_icon("ctx-oe-reveal", "Reveal in Finder", icon::LINK_EXTERNAL, Option::<&str>::None, move |_, _, cx| {
                e_r.update(cx, |this, cx| { this.context_menu = None; reveal_in_file_manager(&p_r); cx.notify(); });
            });
        }
        let e_cl = ent.clone();
        spec.separator().action_with_icon("ctx-oe-close", "Close", icon::CLOSE, Some("⌘W"), move |_, window, cx| {
            e_cl.update(cx, |this, cx| { this.context_menu = None; cx.notify(); });
            window.dispatch_action(Box::new(crate::actions::CloseEditorTab(doc_id.clone())), cx);
        })
    }

    fn build_scm_header_menu(&self, mut spec: ContextMenuSpec, ent: &Entity<Self>) -> ContextMenuSpec {
        let e_diff = ent.clone();
        spec = spec.action_with_icon("ctx-scm-diff", "Open Multi-Diff Review", icon::GIT_COMPARE, Option::<&str>::None, move |_, _, cx| {
            e_diff.update(cx, |this, cx| { this.context_menu = None; this.ctx.open_diff_tab(); cx.notify(); });
        });
        if let Some(root) = self.active_scm_repo_root() {
            let (e1, r1, e2, r2, e3, r3) = (ent.clone(), root.clone(), ent.clone(), root.clone(), ent.clone(), root);
            spec = spec
                .separator()
                .action_with_icon("ctx-scm-stage-all", "Stage All Changes", icon::ADD, Option::<&str>::None, move |_, _, cx| {
                    e1.update(cx, |this, cx| { this.context_menu = None; this.scm_stage_all(r1.clone(), cx); });
                })
                .action_with_icon("ctx-scm-unstage-all", "Unstage All Changes", icon::MINUS, Option::<&str>::None, move |_, _, cx| {
                    e2.update(cx, |this, cx| { this.context_menu = None; this.scm_unstage_all(r2.clone(), cx); });
                })
                .separator()
                .danger_with_icon("ctx-scm-discard-all", "Discard All Changes…", icon::DISCARD, Option::<&str>::None, move |_, _, cx| {
                    e3.update(cx, |this, cx| { this.context_menu = None; this.request_scm_discard_all(r3.clone(), cx); });
                });
        }
        let e_ref = ent.clone();
        spec.separator().action_with_icon("ctx-scm-refresh", "Refresh", icon::REFRESH, Option::<&str>::None, move |_, _, cx| {
            e_ref.update(cx, |this, cx| { this.context_menu = None; this.refresh_scm(cx); });
        })
    }

    fn build_scm_file_menu(
        mut spec: ContextMenuSpec,
        ent: &Entity<Self>,
        repo_root: PathBuf,
        rel_path: String,
        staged: bool,
        untracked: bool,
    ) -> ContextMenuSpec {
        let (e_o, fp_o, e_d, rp_d) = (ent.clone(), repo_root.join(&rel_path), ent.clone(), rel_path.clone());
        let rr_d = repo_root.clone();
        spec = spec
            .action_with_icon("ctx-scmf-open", "Open File", icon::GO_TO_FILE, Option::<&str>::None, move |_, _, cx| {
                e_o.update(cx, |this, cx| { this.context_menu = None; let _ = this.ctx.open_file(&fp_o); cx.notify(); });
            })
            .action_with_icon("ctx-scmf-diff", "Open Changes (Multi-Diff)", icon::GIT_COMPARE, Option::<&str>::None, move |_, _, cx| {
                e_d.update(cx, |this, cx| { this.context_menu = None; this.open_scm_diff(&rr_d, rp_d.clone(), staged, cx); });
            })
            .separator();

        let (e_st, rr1, rp1) = (ent.clone(), repo_root.clone(), rel_path.clone());
        if staged {
            spec.action_with_icon("ctx-scmf-unstage", "Unstage Changes", icon::MINUS, Option::<&str>::None, move |_, _, cx| {
                e_st.update(cx, |this, cx| { this.context_menu = None; this.scm_unstage_paths(rr1.clone(), vec![PathBuf::from(&rp1)], cx); });
            })
        } else {
            let e_disc = ent.clone();
            spec.action_with_icon("ctx-scmf-stage", "Stage Changes", icon::ADD, Option::<&str>::None, move |_, _, cx| {
                e_st.update(cx, |this, cx| { this.context_menu = None; this.scm_stage_paths(rr1.clone(), vec![PathBuf::from(&rp1)], cx); });
            })
            .danger_with_icon(
                "ctx-scmf-discard",
                if untracked { "Delete Untracked File…" } else { "Discard Changes…" },
                icon::DISCARD,
                Option::<&str>::None,
                move |_, _, cx| {
                    e_disc.update(cx, |this, cx| {
                        this.context_menu = None;
                        this.confirm_modal = Some(SidebarConfirmModal::DiscardScmSingle {
                            repo_root: repo_root.clone(),
                            rel_path: rel_path.clone(),
                            untracked,
                        });
                        cx.notify();
                    });
                },
            )
        }
    }
}
