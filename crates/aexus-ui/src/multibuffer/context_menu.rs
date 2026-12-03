//! Unified `ContextMenuSpec` overlay for `MultibufferView` file headers and code lines.

use std::path::Path;

use aexus_contract::{DiffScope, HunkId, ResourceId};
use aexus_design::ThemeTokens;
use aexus_review::FileChangeKind;
use gpui::{AnyElement, ClipboardItem, Context, Pixels, Point, Window};

use super::actions::GitFileOp;
use super::virtual_list::{EditTarget, NoteComposerTarget};
use super::{MultibufferView, PendingDiscardConfirm};
use crate::assets::icon;
use crate::components::{
    ConfirmModalSpec, ContextMenuSpec, ModalButton, ModalTone, render_confirm_modal,
    render_context_menu, reveal_in_file_manager,
};

#[derive(Clone, Debug)]
pub(crate) enum DiffContextMenuTarget {
    File {
        file_idx: Option<usize>,
        resource: ResourceId,
        rel_path: String,
        viewed: bool,
        first_line: Option<usize>,
        change_kind: Option<FileChangeKind>,
    },
    Line {
        resource: ResourceId,
        rel_path: String,
        hunk_id: Option<HunkId>,
        line_1based: usize,
        text: String,
        edit_target: Option<EditTarget>,
    },
}

#[derive(Clone, Debug)]
pub(crate) struct DiffContextMenu {
    pub(crate) position: Point<Pixels>,
    pub(crate) target: DiffContextMenuTarget,
}

impl MultibufferView {
    pub(crate) fn render_context_menu_overlay(
        &self,
        menu: &DiffContextMenu,
        window: &mut Window,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (ox, oy) = self
            .root_origin
            .lock()
            .ok()
            .map(|g| *g)
            .unwrap_or((0.0, 0.0));
        let anchor_x = (f32::from(menu.position.x) - ox).max(6.0);
        let anchor_y = (f32::from(menu.position.y) - oy).max(6.0);
        let is_mac = cfg!(target_os = "macos");

        let mut spec = ContextMenuSpec::new(
            "diff-context-menu",
            anchor_x,
            anchor_y,
            cx.listener(|this, _ev, _w, cx| {
                this.context_menu = None;
                cx.notify();
            }),
        )
        .min_width(224.0)
        .max_width(Some(260.0))
        .restore_focus(Some(self.focus_handle.clone()));

        match &menu.target {
            DiffContextMenuTarget::File {
                file_idx,
                resource,
                rel_path,
                viewed,
                first_line,
                change_kind,
            } => {
                if *change_kind != Some(FileChangeKind::Deleted) {
                    let open_res = resource.clone();
                    let open_ln = *first_line;
                    spec = spec.action_with_icon(
                        "ctx-open-file",
                        "Open File",
                        icon::GO_TO_FILE,
                        Some("↵"),
                        cx.listener(move |this, _ev, _w, cx| {
                            this.context_menu = None;
                            this.open_diff_resource(&open_res, open_ln, cx);
                        }),
                    );
                }

                if let Some(fi) = *file_idx {
                    let v_label = if *viewed {
                        "Unmark File as Viewed"
                    } else {
                        "Mark File as Viewed"
                    };
                    spec = spec.action_with_icon(
                        "ctx-toggle-viewed",
                        v_label,
                        icon::CHECK,
                        Some("⌥⇧V"),
                        cx.listener(move |this, _ev, _w, cx| {
                            this.context_menu = None;
                            this.toggle_file_viewed(fi, cx);
                        }),
                    );
                }

                if resource.is_local() {
                    spec = spec.separator();
                    if self.scope != DiffScope::Staged {
                        let stg_path = resource.path.clone();
                        let stg_rel = rel_path.clone();
                        spec = spec.action_with_icon(
                            "ctx-stage-file",
                            "Stage Changes",
                            icon::PLUS,
                            Option::<&str>::None,
                            cx.listener(move |this, _ev, _w, cx| {
                                this.context_menu = None;
                                this.run_git_file_op(
                                    GitFileOp::Stage,
                                    stg_path.clone(),
                                    format!("Staged {stg_rel}"),
                                    false,
                                    cx,
                                );
                            }),
                        );
                    }
                    if self.scope == DiffScope::Staged || self.scope == DiffScope::All {
                        let unst_path = resource.path.clone();
                        let unst_rel = rel_path.clone();
                        spec = spec.action_with_icon(
                            "ctx-unstage-file",
                            "Unstage Changes",
                            icon::MINUS,
                            Option::<&str>::None,
                            cx.listener(move |this, _ev, _w, cx| {
                                this.context_menu = None;
                                this.run_git_file_op(
                                    GitFileOp::Unstage,
                                    unst_path.clone(),
                                    format!("Unstaged {unst_rel}"),
                                    false,
                                    cx,
                                );
                            }),
                        );
                    }
                    if self.scope != DiffScope::Staged {
                        let disc_path = resource.path.clone();
                        let disc_rel = rel_path.clone();
                        let untracked = *change_kind == Some(FileChangeKind::Untracked);
                        spec = spec.danger_with_icon(
                            "ctx-discard-file",
                            "Discard Changes",
                            icon::DISCARD,
                            Option::<&str>::None,
                            cx.listener(move |this, _ev, _w, cx| {
                                this.context_menu = None;
                                this.discard_confirm = Some(PendingDiscardConfirm {
                                    full_path: disc_path.clone(),
                                    rel_path: disc_rel.clone(),
                                    untracked,
                                });
                                cx.notify();
                            }),
                        );
                    }
                }

                let attach_p = resource.path.clone();
                let attach_lbl = Self::split_dir_and_name(rel_path).1;
                let rel_copy = rel_path.clone();
                let abs_copy = resource.path.clone();
                spec = spec
                    .separator()
                    .action(
                        "ctx-attach-file",
                        "Attach File to Agent Session",
                        Option::<&str>::None,
                        cx.listener(move |this, _ev, _w, cx| {
                            this.context_menu = None;
                            this.ctx.attach_path_to_active_session(
                                attach_p.clone(),
                                attach_lbl.clone(),
                            );
                            this.status_banner =
                                Some("Attached file chip to active Agent session.".to_owned());
                            cx.notify();
                        }),
                    )
                    .action_with_icon(
                        "ctx-copy-rel",
                        "Copy Relative Path",
                        icon::COPY,
                        Option::<&str>::None,
                        cx.listener(move |this, _ev, _w, cx| {
                            this.context_menu = None;
                            cx.write_to_clipboard(ClipboardItem::new_string(rel_copy.clone()));
                            cx.notify();
                        }),
                    )
                    .action(
                        "ctx-copy-abs",
                        "Copy Path",
                        Option::<&str>::None,
                        cx.listener(move |this, _ev, _w, cx| {
                            this.context_menu = None;
                            cx.write_to_clipboard(ClipboardItem::new_string(abs_copy.clone()));
                            cx.notify();
                        }),
                    );

                if resource.is_local() && *change_kind != Some(FileChangeKind::Deleted) {
                    let reveal_p = resource.path.clone();
                    spec = spec.action(
                        "ctx-reveal-finder",
                        if is_mac {
                            "Reveal in Finder"
                        } else {
                            "Reveal in File Explorer"
                        },
                        Option::<&str>::None,
                        cx.listener(move |this, _ev, _w, cx| {
                            this.context_menu = None;
                            reveal_in_file_manager(Path::new(&reveal_p));
                            cx.notify();
                        }),
                    );
                }
            }
            DiffContextMenuTarget::Line {
                resource,
                rel_path,
                hunk_id,
                line_1based,
                text,
                edit_target,
            } => {
                let note_res = resource.clone();
                let note_hid = hunk_id.clone();
                let ln = *line_1based;
                spec = spec.action_with_icon(
                    "ctx-line-note",
                    format!("Add Review Note on Line {ln}…"),
                    icon::ADD,
                    Some("⇧⌥⌘C"),
                    cx.listener(move |this, _ev, window, cx| {
                        this.context_menu = None;
                        this.open_note_composer_target(
                            NoteComposerTarget {
                                resource: note_res.clone(),
                                hunk_id: note_hid.clone(),
                                line_1based: ln,
                            },
                            Some(window),
                            cx,
                        );
                    }),
                );

                if let Some(et) = edit_target.clone() {
                    let init_txt = text.clone();
                    spec = spec.action_with_icon(
                        "ctx-line-edit",
                        "Edit Line Inline",
                        icon::EDIT,
                        Some("2×Click"),
                        cx.listener(move |this, _ev, window, cx| {
                            this.context_menu = None;
                            this.start_row_edit(et.clone(), init_txt.clone(), Some(window), cx);
                        }),
                    );
                }

                let open_res = resource.clone();
                let ref_copy = format!("{rel_path}:{ln}");
                let line_copy = text.clone();
                spec = spec
                    .action_with_icon(
                        "ctx-line-open",
                        format!("Open File at Line {ln}"),
                        icon::GO_TO_FILE,
                        Some("O"),
                        cx.listener(move |this, _ev, _w, cx| {
                            this.context_menu = None;
                            this.open_diff_resource(&open_res, Some(ln), cx);
                        }),
                    )
                    .separator()
                    .action_with_icon(
                        "ctx-copy-ref",
                        "Copy file:line Reference",
                        icon::COPY,
                        Option::<&str>::None,
                        cx.listener(move |this, _ev, _w, cx| {
                            this.context_menu = None;
                            cx.write_to_clipboard(ClipboardItem::new_string(ref_copy.clone()));
                            cx.notify();
                        }),
                    )
                    .action(
                        "ctx-copy-line",
                        "Copy Line Text",
                        Option::<&str>::None,
                        cx.listener(move |this, _ev, _w, cx| {
                            this.context_menu = None;
                            cx.write_to_clipboard(ClipboardItem::new_string(line_copy.clone()));
                            cx.notify();
                        }),
                    )
                    .separator()
                    .action_with_icon(
                        "ctx-send-basket",
                        "Send Review Basket to Agent",
                        icon::SEND,
                        Some("⇧⌥⌘↵"),
                        cx.listener(|this, _ev, _w, cx| {
                            this.context_menu = None;
                            this.send_basket_to_ai(cx);
                        }),
                    );
            }
        }

        render_context_menu(spec, theme, &self.context_menu_nav, window, cx.entity_id())
    }

    pub(crate) fn render_discard_confirm_modal(
        &self,
        pending: &PendingDiscardConfirm,
        window: &mut Window,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let ent = cx.entity().clone();
        let (ec_esc, ec_cancel, ec_confirm) = (ent.clone(), ent.clone(), ent);
        let full_path = pending.full_path.clone();
        let rel_path = pending.rel_path.clone();
        let untracked = pending.untracked;

        let title = if untracked {
            format!("Delete Untracked File '{rel_path}'?")
        } else {
            format!("Discard Changes in '{rel_path}'?")
        };
        let body = if untracked {
            "This untracked file will be permanently deleted from disk. This action cannot be undone."
        } else {
            "All unstaged edits to this file will be permanently discarded. This action cannot be undone."
        };
        let confirm_label = if untracked {
            "Delete File"
        } else {
            "Discard Changes"
        };

        let spec = ConfirmModalSpec::new(
            "multibuffer-discard-confirm-modal",
            ModalTone::Warning,
            title,
            body,
            move |_, cx| {
                ec_esc.update(cx, |this, cx| {
                    this.discard_confirm = None;
                    cx.notify();
                });
            },
        )
        .bounds_registry(self.ctx.bounds_registry.clone())
        .restore_focus(Some(self.focus_handle.clone()))
        .button(ModalButton::secondary(
            "multibuffer-discard-cancel-btn",
            "Cancel",
            move |_, cx| {
                ec_cancel.update(cx, |this, cx| {
                    this.discard_confirm = None;
                    cx.notify();
                });
            },
        ))
        .button(ModalButton::danger(
            "multibuffer-discard-confirm-btn",
            confirm_label,
            move |_, cx| {
                ec_confirm.update(cx, |this, cx| {
                    this.discard_confirm = None;
                    this.run_git_file_op(
                        GitFileOp::Discard,
                        full_path.clone(),
                        format!("Discarded changes in {rel_path}"),
                        true,
                        cx,
                    );
                });
            },
        ));

        render_confirm_modal(spec, theme, &self.modal_nav, window)
    }
}
