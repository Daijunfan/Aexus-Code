//! Popovers and unified `components::ConfirmModalSpec` confirmation dialogs for `SidebarView`.

use std::path::PathBuf;

use aexus_contract::EngineKind;
use gpui::prelude::*;
use gpui::{
    AnyElement, BoxShadow, Context, FontWeight, KeyDownEvent, MouseButton, SharedString, Window,
    div, hsla, point, px, rgb,
};

use super::SidebarView;
use super::helpers::{
    AddProjectMenuState, EnginePickerPopoverState, SidebarConfirmModal, bounds_canvas,
};
use crate::assets::{codicon, color_svg_icon, engine_icon_path, icon};
use crate::components::{
    ClampedMenuBox, ConfirmModalSpec, ModalButton, ModalTone, render_confirm_modal,
};
use crate::theme::{ICON_ROW_PX, hsla_color, rgba_color, sp, ui_font};

impl SidebarView {
    pub(crate) fn render_add_project_popover(
        &mut self,
        state: &AddProjectMenuState,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let hover_bg = rgba_color(t.border_focus);

        let local_kbd = if cfg!(target_os = "macos") { "⇧⌘A" } else { "Ctrl+Shift+A" };
        let remote_kbd = if cfg!(target_os = "macos") { "⌥⇧⌘A" } else { "Alt+Shift+Ctrl+A" };

        let local_row = div()
            .id("ade-add-project-local-item")
            .debug_selector(|| "ade-add-project-local-item".to_owned())
            .relative()
            .w_full()
            .h(sp(28.0))
            .px(sp(8.0))
            .rounded(px(4.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(8.0))
            .cursor_pointer()
            .text_size(sp(12.0))
            .text_color(rgba_color(t.text_primary))
            .hover(move |s| s.bg(hover_bg).text_color(rgb(0xFFFFFF)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, window, cx| {
                    cx.stop_propagation();
                    this.add_project_menu = None;
                    this.trigger_add_project_local(window, cx);
                }),
            )
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .flex()
                    .items_center()
                    .gap(sp(7.0))
                    .child(codicon(icon::FOLDER, ICON_ROW_PX, hsla_color(t.text_muted)))
                    .child(div().min_w_0().flex_1().overflow_hidden().whitespace_nowrap().child("Add Local Folder…")),
            )
            .child(div().flex_shrink_0().text_size(sp(11.0)).text_color(rgba_color(t.text_muted)).child(local_kbd))
            .child(bounds_canvas(self.ctx.bounds_registry.clone(), "ade-add-project-local-item"));

        let remote_row = div()
            .id("ade-add-project-remote-item")
            .debug_selector(|| "ade-add-project-remote-item".to_owned())
            .relative()
            .w_full()
            .h(sp(28.0))
            .px(sp(8.0))
            .rounded(px(4.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(8.0))
            .cursor_pointer()
            .text_size(sp(12.0))
            .text_color(rgba_color(t.text_primary))
            .hover(move |s| s.bg(hover_bg).text_color(rgb(0xFFFFFF)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, window, cx| {
                    cx.stop_propagation();
                    this.add_project_menu = None;
                    this.trigger_add_project_remote(window, cx);
                }),
            )
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .flex()
                    .items_center()
                    .gap(sp(7.0))
                    .child(codicon(icon::CLOUD, ICON_ROW_PX, hsla_color(t.text_muted)))
                    .child(div().min_w_0().flex_1().overflow_hidden().whitespace_nowrap().child("Add Remote SSH Project…")),
            )
            .child(div().flex_shrink_0().text_size(sp(11.0)).text_color(rgba_color(t.text_muted)).child(remote_kbd))
            .child(bounds_canvas(self.ctx.bounds_registry.clone(), "ade-add-project-remote-item"));

        let surface = div()
            .id("ade-add-project-popover")
            .debug_selector(|| "ade-add-project-popover".to_owned())
            .absolute()
            .top(sp(state.anchor_y))
            .left(px(8.0))
            .right(px(8.0))
            .p(px(4.0))
            .rounded(px(6.0))
            .bg(rgba_color(t.menu_bg))
            .border_1()
            .border_color(rgba_color(t.menu_border))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if is_dark { 0.38 } else { 0.16 }),
                offset: point(px(0.0), px(2.0)),
                blur_radius: px(8.0),
                spread_radius: px(0.0),
            }])
            .font(ui_font())
            .flex()
            .flex_col()
            .gap(px(2.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(local_row)
            .child(remote_row)
            .child(bounds_canvas(self.ctx.bounds_registry.clone(), "ade-add-project-popover"));

        div()
            .id("ade-add-project-backdrop")
            .occlude()
            .absolute()
            .inset_0()
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                if ev.keystroke.key == "escape" {
                    cx.stop_propagation();
                    this.add_project_menu = None;
                    cx.notify();
                }
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, _, cx| {
                    cx.stop_propagation();
                    this.add_project_menu = None;
                    cx.notify();
                }),
            )
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                this.add_project_menu = None;
                cx.notify();
            }))
            .child(surface)
            .into_any_element()
    }

    pub(crate) fn render_engine_picker_popover(
        &mut self,
        state: &EnginePickerPopoverState,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let hover_bg = rgba_color(t.border_focus);
        let max_w = (self.sidebar_width_px - 16.0).clamp(160.0, 224.0);

        let mut list = div()
            .id("ade-engine-picker-popover")
            .debug_selector(|| "ade-engine-picker-popover".to_owned())
            .w(px(max_w))
            .p(px(4.0))
            .rounded(px(6.0))
            .bg(rgba_color(t.menu_bg))
            .border_1()
            .border_color(rgba_color(t.menu_border))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if is_dark { 0.38 } else { 0.16 }),
                offset: point(px(0.0), px(2.0)),
                blur_radius: px(8.0),
                spread_radius: px(0.0),
            }])
            .font(ui_font())
            .flex()
            .flex_col()
            .gap(px(1.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(
                div()
                    .h(sp(22.0))
                    .px(sp(8.0))
                    .flex()
                    .items_center()
                    .text_size(sp(10.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(t.text_muted))
                    .min_w_0()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .child(format!("NEW SESSION IN {}", state.title.to_uppercase())),
            );

        for engine in EngineKind::ALL {
            let (ws_c, host_c, cwd_c) = (state.workspace_id.clone(), state.host.clone(), state.cwd.clone());
            let eng_id = format!("ade-engine-pick-{}", engine.as_str());
            let eng_sel = eng_id.clone();
            list = list.child(
                div()
                    .id(SharedString::from(eng_id))
                    .debug_selector(move || eng_sel.clone())
                    .h(sp(26.0))
                    .px(sp(8.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(sp(8.0))
                    .cursor_pointer()
                    .text_size(sp(12.0))
                    .text_color(rgba_color(t.text_primary))
                    .hover(move |s| s.bg(hover_bg).text_color(rgb(0xFFFFFF)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.engine_picker_popover = None;
                            this.launch_engine_in_target(engine, cwd_c.clone(), host_c.clone(), ws_c.clone(), cx);
                        }),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(sp(8.0))
                            .child(color_svg_icon(engine_icon_path(engine, is_dark), ICON_ROW_PX))
                            .child(engine.display_name()),
                    )
                    .child(div().text_size(sp(10.5)).text_color(rgba_color(t.text_muted)).child(engine.binary_name())),
            );
        }

        div()
            .id("ade-engine-picker-backdrop")
            .occlude()
            .absolute()
            .inset_0()
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                if ev.keystroke.key == "escape" {
                    cx.stop_propagation();
                    this.engine_picker_popover = None;
                    cx.notify();
                }
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, _, cx| {
                    cx.stop_propagation();
                    this.engine_picker_popover = None;
                    cx.notify();
                }),
            )
            .on_mouse_down_out(cx.listener(|this, _, _, cx| {
                this.engine_picker_popover = None;
                cx.notify();
            }))
            .child(ClampedMenuBox::new(state.anchor_x, state.anchor_y, list.into_any_element()))
            .into_any_element()
    }

    /// Renders any active sidebar-scoped confirmation dialog via `components::render_confirm_modal`.
    /// Session Delete, Remote SSH Project, and Restore Hidden Sessions use workbench-root `WorkbenchOverlay`.
    pub(crate) fn render_active_confirm_modal(
        &mut self,
        modal: SidebarConfirmModal,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let ent = cx.entity().clone();
        let restore_fh = Some(self.focus_handle.clone());

        let spec = match modal {
            SidebarConfirmModal::DeleteExplorerPath { ws_id, full_path, name, is_dir } => {
                let kind_lbl = if is_dir { "folder" } else { "file" };
                let (ec1, ec2, ed) = (ent.clone(), ent.clone(), ent);
                ConfirmModalSpec::new(
                    "explorer-delete-confirm-modal",
                    ModalTone::Danger,
                    format!("Delete '{name}' Permanently?"),
                    format!("This will permanently delete the {kind_lbl} '{}' from disk. This action cannot be undone.", full_path.display()),
                    move |_, cx| ec1.update(cx, |this, cx| { this.confirm_modal = None; cx.notify(); }),
                )
                .restore_focus(restore_fh)
                .button(ModalButton::secondary("explorer-delete-cancel-btn", "Cancel", move |_, cx| ec2.update(cx, |this, cx| { this.confirm_modal = None; cx.notify(); })))
                .button(ModalButton::danger("explorer-delete-confirm-btn", "Delete Permanently", move |_, cx| {
                    ed.update(cx, |this, cx| {
                        this.confirm_modal = None;
                        this.execute_explorer_delete(ws_id.clone(), full_path.clone(), is_dir, true, cx);
                    });
                }))
            }
            SidebarConfirmModal::DeleteWorktree { repo_root, wt_path, label } => {
                let (eh, wt_h, ec1, ec2, ed) = (ent.clone(), wt_path.clone(), ent.clone(), ent.clone(), ent);
                ConfirmModalSpec::new(
                    "ade-delete-worktree-modal",
                    ModalTone::Warning,
                    format!("Delete Git Worktree '{label}'?"),
                    format!("This removes the linked Git worktree at '{wt_path}' on disk (`git worktree remove --force`) and terminates any running terminals inside it."),
                    move |_, cx| ec1.update(cx, |this, cx| { this.confirm_modal = None; cx.notify(); }),
                )
                .hint("Use 'Hide Instead' to remove it only from the sidebar without touching disk.")
                .restore_focus(restore_fh)
                .button(ModalButton::secondary("modal-wt-hide-btn", "Hide Instead", move |_, cx| eh.update(cx, |this, cx| { this.confirm_modal = None; this.hide_worktree_from_list(wt_h.clone(), cx); })))
                .button(ModalButton::secondary("modal-wt-cancel-btn", "Cancel", move |_, cx| ec2.update(cx, |this, cx| { this.confirm_modal = None; cx.notify(); })))
                .button(ModalButton::danger("modal-wt-delete-btn", "Delete Worktree", move |_, cx| ed.update(cx, |this, cx| { this.confirm_modal = None; this.delete_worktree_on_disk(repo_root.clone(), wt_path.clone(), cx); })))
            }
            SidebarConfirmModal::DiscardScmSingle { repo_root, rel_path, untracked } => {
                let (ec1, ec2, ed) = (ent.clone(), ent.clone(), ent);
                ConfirmModalSpec::new(
                    "scm-discard-single-modal",
                    ModalTone::Warning,
                    if untracked { format!("Delete Untracked File '{rel_path}'?") } else { format!("Discard Changes in '{rel_path}'?") },
                    if untracked { "This untracked file will be permanently deleted from disk." } else { "All unstaged edits to this file will be permanently discarded." },
                    move |_, cx| ec1.update(cx, |this, cx| { this.confirm_modal = None; cx.notify(); }),
                )
                .restore_focus(restore_fh)
                .button(ModalButton::secondary("scm-discard-cancel-btn", "Cancel", move |_, cx| ec2.update(cx, |this, cx| { this.confirm_modal = None; cx.notify(); })))
                .button(ModalButton::danger("scm-discard-confirm-btn", if untracked { "Delete File" } else { "Discard Changes" }, move |_, cx| {
                    ed.update(cx, |this, cx| {
                        this.confirm_modal = None;
                        this.scm_discard_paths(repo_root.clone(), vec![PathBuf::from(&rel_path)], cx);
                    });
                }))
            }
            SidebarConfirmModal::DiscardScmAll { repo_root, change_count, has_untracked } => {
                let (ec1, ec2, ed) = (ent.clone(), ent.clone(), ent);
                ConfirmModalSpec::new(
                    "scm-discard-all-modal",
                    ModalTone::Danger,
                    format!("Discard All {change_count} Change(s)?"),
                    if has_untracked {
                        "This will discard all unstaged tracked edits AND delete all untracked files in this repository. This cannot be undone."
                    } else {
                        "This will discard all unstaged changes in this repository. This cannot be undone."
                    },
                    move |_, cx| ec1.update(cx, |this, cx| { this.confirm_modal = None; cx.notify(); }),
                )
                .restore_focus(restore_fh)
                .button(ModalButton::secondary("scm-discard-all-cancel-btn", "Cancel", move |_, cx| ec2.update(cx, |this, cx| { this.confirm_modal = None; cx.notify(); })))
                .button(ModalButton::danger("scm-discard-all-confirm-btn", "Discard All", move |_, cx| {
                    ed.update(cx, |this, cx| {
                        this.confirm_modal = None;
                        this.scm_discard_all(repo_root.clone(), has_untracked, cx);
                    });
                }))
            }
            SidebarConfirmModal::DeleteSessionsBatch { session_ids } => {
                let count = session_ids.len();
                let (ec1, ec2, ed) = (ent.clone(), ent.clone(), ent);
                ConfirmModalSpec::new(
                    "ade-delete-sessions-batch-modal",
                    ModalTone::Danger,
                    format!("Delete {count} Sessions Permanently?"),
                    format!("This will permanently delete {count} selected agent sessions and their local history files. This action cannot be undone."),
                    move |_, cx| ec1.update(cx, |this, cx| { this.confirm_modal = None; cx.notify(); }),
                )
                .restore_focus(restore_fh)
                .button(ModalButton::secondary("ade-delete-batch-cancel-btn", "Cancel", move |_, cx| ec2.update(cx, |this, cx| { this.confirm_modal = None; cx.notify(); })))
                .button(ModalButton::danger("ade-delete-batch-confirm-btn", format!("Delete {count} Sessions"), move |_, cx| {
                    ed.update(cx, |this, cx| {
                        this.confirm_modal = None;
                        this.delete_selected_ade_sessions_batch(session_ids.clone(), true, cx);
                    });
                }))
            }
        };

        render_confirm_modal(spec, &t, &self.modal_nav, window)
    }
}
