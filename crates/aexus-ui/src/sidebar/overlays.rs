//! Popovers and responsive confirmation dialogs for `SidebarView`.

use std::cell::Cell;
use std::path::PathBuf;
use std::rc::Rc;

use aexus_contract::EngineKind;
use aexus_design::geometry::TITLEBAR_HEIGHT;
use aexus_design::{ColorRgba, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, BoxShadow, Context, EntityId, FontWeight, KeyDownEvent, MouseButton, SharedString,
    Window, div, hsla, point, px, rgb,
};

use super::SidebarView;
use super::helpers::{
    AddProjectMenuState, EnginePickerPopoverState, SidebarConfirmModal, bounds_canvas,
};
use crate::assets::{codicon, color_svg_icon, engine_icon_path, icon};
use crate::components::{
    ClampedMenuBox, ConfirmModalSpec, ModalButton, ModalButtonKind, ModalClickHandler, ModalNav,
    ModalTone,
};
use crate::theme::{
    ICON_BADGE_PX, ICON_ROW_PX, ICON_TOOLBAR_PX, hsla_color, mono_font, rgba_color, sp, ui_font,
};

thread_local! {
    static SIDEBAR_MODAL_ACTIVE: Cell<(Option<&'static str>, Option<usize>)> =
        const { Cell::new((None, None)) };
}

fn step_modal_button(current: Option<usize>, enabled: &[usize], delta: isize) -> Option<usize> {
    if enabled.is_empty() {
        return None;
    }
    let len = enabled.len() as isize;
    match current.and_then(|idx| enabled.iter().position(|&e| e == idx)) {
        None if delta >= 0 => enabled.first().copied(),
        None => enabled.last().copied(),
        Some(pos) => enabled
            .get((pos as isize + delta).rem_euclid(len) as usize)
            .copied(),
    }
}

impl SidebarView {
    pub(crate) fn render_add_project_popover(
        &mut self,
        state: &AddProjectMenuState,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let hover_bg = rgba_color(t.hover_bg);
        let hover_fg = rgba_color(t.text_strong);
        let active_bg = rgba_color(t.toolbar_active_bg);

        let local_kbd = if cfg!(target_os = "macos") {
            "⇧⌘A"
        } else {
            "Ctrl+Shift+A"
        };
        let remote_kbd = if cfg!(target_os = "macos") {
            "⌥⇧⌘A"
        } else {
            "Alt+Shift+Ctrl+A"
        };

        let zoom = self.ctx.zoom_level();
        let sb_bounds = self
            .ctx
            .bounds_registry
            .get_bounds("left-sidebar-root")
            .or_else(|| self.ctx.bounds_registry.get_bounds("left-sidebar-container"));
        let est_h = 68.0 * zoom;
        let (top_px, max_h_px) = match sb_bounds {
            Some(b) => {
                let max_h = (b.height - 16.0).max(72.0);
                let desired_top = state.anchor_y * zoom;
                let clamped_top = desired_top.min((b.height - est_h - 6.0).max(4.0)).max(4.0);
                (clamped_top, max_h)
            }
            None => (state.anchor_y * zoom, 320.0 * zoom),
        };

        let local_row = div()
            .id("ade-add-project-local-item")
            .debug_selector(|| "ade-add-project-local-item".to_owned())
            .relative()
            .flex_shrink_0()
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
            .hover(move |s| s.bg(hover_bg).text_color(hover_fg))
            .active(move |s| s.bg(active_bg))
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
                    .child(codicon(icon::FOLDER, ICON_ROW_PX, hsla_color(t.text_secondary)))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .truncate()
                            .child("Add Local Folder…"),
                    ),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .text_size(sp(11.0))
                    .text_color(rgba_color(t.text_muted))
                    .child(local_kbd),
            )
            .child(bounds_canvas(
                self.ctx.bounds_registry.clone(),
                "ade-add-project-local-item",
            ));

        let remote_row = div()
            .id("ade-add-project-remote-item")
            .debug_selector(|| "ade-add-project-remote-item".to_owned())
            .relative()
            .flex_shrink_0()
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
            .hover(move |s| s.bg(hover_bg).text_color(hover_fg))
            .active(move |s| s.bg(active_bg))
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
                    .child(codicon(icon::CLOUD, ICON_ROW_PX, hsla_color(t.text_secondary)))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .truncate()
                            .child("Add Remote SSH Project…"),
                    ),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .text_size(sp(11.0))
                    .text_color(rgba_color(t.text_muted))
                    .child(remote_kbd),
            )
            .child(bounds_canvas(
                self.ctx.bounds_registry.clone(),
                "ade-add-project-remote-item",
            ));

        let surface = div()
            .id("ade-add-project-popover")
            .debug_selector(|| "ade-add-project-popover".to_owned())
            .absolute()
            .top(px(top_px))
            .left(px(8.0))
            .right(px(8.0))
            .max_h(px(max_h_px))
            .overflow_y_scroll()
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
            .child(bounds_canvas(
                self.ctx.bounds_registry.clone(),
                "ade-add-project-popover",
            ));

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
        let hover_bg = rgba_color(t.hover_bg);
        let hover_fg = rgba_color(t.text_strong);
        let active_bg = rgba_color(t.toolbar_active_bg);
        let zoom = self.ctx.zoom_level();

        let sb_bounds = self
            .ctx
            .bounds_registry
            .get_bounds("left-sidebar-root")
            .or_else(|| self.ctx.bounds_registry.get_bounds("left-sidebar-container"));
        let root_y = sb_bounds.as_ref().map_or_else(
            || {
                if cfg!(target_os = "macos") {
                    (TITLEBAR_HEIGHT * zoom).clamp(34.0, 38.0)
                } else {
                    TITLEBAR_HEIGHT * zoom
                }
            },
            |b| b.y,
        );
        let local_x = state.anchor_x.max(6.0);
        let local_y = (state.anchor_y - root_y).max(4.0);
        let max_h_px = sb_bounds
            .as_ref()
            .map_or(320.0 * zoom, |b| (b.height - 16.0).max(120.0));
        let max_w_px = (256.0 * zoom).max(180.0);

        let mut list = div()
            .id("ade-engine-picker-popover")
            .debug_selector(|| "ade-engine-picker-popover".to_owned())
            .min_w(sp(188.0))
            .w(sp(220.0))
            .max_w(px(max_w_px))
            .max_h(px(max_h_px))
            .overflow_y_scroll()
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
                    .flex_shrink_0()
                    .h(sp(22.0))
                    .px(sp(8.0))
                    .flex()
                    .items_center()
                    .text_size(sp(11.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(t.text_muted))
                    .min_w_0()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .truncate()
                    .child(format!("NEW SESSION IN {}", state.title.to_uppercase())),
            );

        for engine in EngineKind::ALL {
            let (ws_c, host_c, cwd_c) = (
                state.workspace_id.clone(),
                state.host.clone(),
                state.cwd.clone(),
            );
            let eng_id = format!("ade-engine-pick-{}", engine.as_str());
            let eng_sel = eng_id.clone();
            list = list.child(
                div()
                    .id(SharedString::from(eng_id))
                    .debug_selector(move || eng_sel.clone())
                    .flex_shrink_0()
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
                    .hover(move |s| s.bg(hover_bg).text_color(hover_fg))
                    .active(move |s| s.bg(active_bg))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.engine_picker_popover = None;
                            this.launch_engine_in_target(
                                engine,
                                cwd_c.clone(),
                                host_c.clone(),
                                ws_c.clone(),
                                cx,
                            );
                        }),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .flex()
                            .items_center()
                            .gap(sp(8.0))
                            .child(color_svg_icon(engine_icon_path(engine, is_dark), ICON_ROW_PX))
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .truncate()
                                    .child(engine.display_name()),
                            ),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .text_size(sp(11.0))
                            .text_color(rgba_color(t.text_muted))
                            .child(engine.binary_name()),
                    ),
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
            .child(ClampedMenuBox::new(local_x, local_y, list.into_any_element()))
            .into_any_element()
    }

    /// Renders any active sidebar-scoped confirmation dialog with a `.flex_wrap()` button footer
    /// and narrow-sidebar-safe padding so 3-button dialogs (`DeleteWorktree`) never clip (`[UI-P0-04]`).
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

        render_sidebar_confirm_modal(
            spec.bounds_registry(self.ctx.bounds_registry.clone()),
            &t,
            &self.modal_nav,
            self.sidebar_width_px,
            cx.entity_id(),
            window,
        )
    }
}

/// Sidebar-responsive confirmation dialog renderer with `.flex_wrap()` action buttons,
/// adaptive compact margins for narrow (`160px–300px`) sidebars, and vertical scroll clamping.
fn render_sidebar_confirm_modal(
    spec: ConfirmModalSpec,
    theme: &ThemeTokens,
    nav: &ModalNav,
    sidebar_width_px: f32,
    entity_id: EntityId,
    window: &mut Window,
) -> AnyElement {
    let ConfirmModalSpec {
        id,
        width_px,
        tone,
        title,
        preview_row,
        body,
        hint,
        checkbox,
        buttons,
        restore_focus,
        bounds_registry,
        on_cancel,
        on_enter,
    } = spec;

    let default_active_btn = buttons
        .iter()
        .position(|b| !b.disabled && b.kind == ModalButtonKind::Primary);
    let active_btn_idx = SIDEBAR_MODAL_ACTIVE.with(|cell| {
        let (last_id, cur) = cell.get();
        if last_id != Some(id) || !nav.focus_handle.is_focused(window) {
            cell.set((Some(id), default_active_btn));
            window.focus(&nav.focus_handle);
            default_active_btn
        } else {
            cur
        }
    });

    let is_dark = theme.appearance.is_dark();
    let compact = sidebar_width_px < 300.0;
    let max_dialog_h = (f32::from(window.viewport_size().height) - 24.0).max(120.0);
    let backdrop_col = rgba_color(ColorRgba::from_rgba(0, 0, 0, 115));
    let (tone_icon, tone_color) = match tone {
        ModalTone::Warning => (icon::WARNING, theme.status_waiting),
        ModalTone::Info => (icon::INFO, theme.info),
        ModalTone::Danger => (icon::ERROR, theme.status_error),
    };
    let sec_base_bg = if theme.button_sec_bg.a() == 0 {
        rgba_color(ColorRgba::from_rgb(0x313131))
    } else {
        rgba_color(theme.button_sec_bg)
    };
    let sec_hover_bg = if is_dark {
        rgba_color(ColorRgba::from_rgb(0x3C3C3C))
    } else {
        rgba_color(ColorRgba::from_rgb(0xCCCCCC))
    };
    let sec_active_bg = rgba_color(theme.toolbar_active_bg);
    let danger_hover_bg = if is_dark {
        rgba_color(ColorRgba::from_rgb(0xD93838))
    } else {
        rgba_color(ColorRgba::from_rgb(0xB92529))
    };

    let dialog_selector = format!("{id}-dialog");
    let mut dialog = div()
        .id(SharedString::from(dialog_selector.clone()))
        .debug_selector(move || format!("{id}-dialog"))
        .relative()
        .w(sp(width_px))
        .max_w_full()
        .max_h(px(max_dialog_h))
        .overflow_y_scroll()
        .p(sp(if compact { 12.0 } else { 16.0 }))
        .rounded(px(6.0))
        .bg(rgba_color(theme.menu_bg))
        .border_1()
        .border_color(rgba_color(theme.menu_border))
        .shadow(vec![BoxShadow {
            color: hsla(0.0, 0.0, 0.0, if is_dark { 0.48 } else { 0.22 }),
            offset: point(px(0.0), px(4.0)),
            blur_radius: px(16.0),
            spread_radius: px(0.0),
        }])
        .font(ui_font())
        .flex()
        .flex_col()
        .gap(sp(8.0))
        .on_mouse_down(MouseButton::Left, |_ev, _w, cx| cx.stop_propagation())
        .when_some(bounds_registry.as_ref(), |el, reg| {
            el.child(bounds_canvas(reg.clone(), dialog_selector.clone()))
        })
        .child(
            div()
                .flex()
                .items_center()
                .gap(sp(8.0))
                .child(codicon(tone_icon, ICON_TOOLBAR_PX, hsla_color(tone_color)))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .text_size(sp(13.5))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgba_color(theme.text_strong))
                        .child(title),
                ),
        );

    if let Some(preview) = preview_row {
        dialog = dialog.child(
            div()
                .w_full()
                .px(sp(10.0))
                .py(sp(6.0))
                .rounded(px(4.0))
                .bg(rgba_color(theme.surface_2))
                .border_1()
                .border_color(rgba_color(theme.border_subtle))
                .child(preview),
        );
    }

    dialog = dialog.child(
        div()
            .text_size(sp(12.0))
            .line_height(sp(17.0))
            .text_color(rgba_color(theme.text_primary))
            .child(body),
    );

    if let Some(hint_text) = hint {
        dialog = dialog.child(
            div()
                .text_size(sp(11.5))
                .line_height(sp(16.0))
                .text_color(rgba_color(theme.text_muted))
                .child(hint_text),
        );
    }

    if let Some(cb) = checkbox {
        let cb_selector = cb.id.to_string();
        let cb_bounds_key = cb_selector.clone();
        let checked = cb.checked;
        let on_toggle = cb.on_toggle;
        let cb_hover_bg = rgba_color(theme.list_hover_bg);
        let mut cb_row = div()
            .id(cb.id)
            .debug_selector(move || cb_selector.clone())
            .relative()
            .pt(sp(2.0))
            .rounded(px(4.0))
            .flex()
            .items_start()
            .gap(sp(8.0))
            .cursor_pointer()
            .hover(move |s| s.bg(cb_hover_bg))
            .active(move |s| s.bg(sec_active_bg))
            .when_some(bounds_registry.as_ref(), |el, reg| {
                el.child(bounds_canvas(reg.clone(), cb_bounds_key.clone()))
            })
            .on_mouse_down(MouseButton::Left, move |_ev, window, cx| {
                cx.stop_propagation();
                (on_toggle)(window, cx);
            })
            .child(
                div()
                    .mt(sp(2.0))
                    .size(sp(15.0))
                    .rounded(px(2.0))
                    .flex_shrink_0()
                    .bg(if checked {
                        rgba_color(theme.button_bg)
                    } else {
                        rgba_color(theme.input_bg)
                    })
                    .border_1()
                    .border_color(if checked {
                        rgba_color(theme.button_bg)
                    } else {
                        rgba_color(theme.input_border)
                    })
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(checked, |el| {
                        el.child(codicon(
                            icon::CHECK,
                            ICON_BADGE_PX,
                            hsla_color(ColorRgba::from_rgb(0xFFFFFF)),
                        ))
                    }),
            );

        let mut cb_labels = div().min_w_0().flex_1().flex().flex_col().gap(sp(2.0)).child(
            div()
                .text_size(sp(12.0))
                .text_color(rgba_color(theme.text_primary))
                .child(cb.label),
        );
        if let Some(detail) = cb.detail {
            cb_labels = cb_labels.child(
                div()
                    .min_w_0()
                    .font(mono_font())
                    .text_size(sp(11.0))
                    .text_color(rgba_color(theme.text_muted))
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .truncate()
                    .child(detail),
            );
        }
        cb_row = cb_row.child(cb_labels);
        dialog = dialog.child(cb_row);
    }

    let mut footer = div()
        .pt(sp(4.0))
        .flex()
        .flex_wrap()
        .items_center()
        .justify_end()
        .gap(sp(6.0));

    let focus_ring_col = rgba_color(theme.border_focus);
    let mut enabled_buttons: Vec<(usize, ModalClickHandler)> = Vec::new();
    for (idx, btn) in buttons.into_iter().enumerate() {
        let btn_selector = btn.id.to_string();
        let btn_bounds_key = btn_selector.clone();
        let is_active = !btn.disabled && active_btn_idx == Some(idx);
        let (base_bg, hover_bg, fg, border) = match btn.kind {
            ModalButtonKind::Primary => (
                rgba_color(theme.button_bg),
                rgba_color(theme.button_hover_bg),
                rgb(0xFFFFFF),
                is_active.then_some(focus_ring_col),
            ),
            ModalButtonKind::Danger => (
                rgba_color(theme.button_danger_bg),
                danger_hover_bg,
                rgb(0xFFFFFF),
                is_active.then_some(focus_ring_col),
            ),
            ModalButtonKind::Secondary => (
                sec_base_bg,
                sec_hover_bg,
                rgba_color(theme.text_primary),
                Some(if is_active {
                    focus_ring_col
                } else {
                    rgba_color(theme.menu_border)
                }),
            ),
        };
        let bg = if is_active { hover_bg } else { base_bg };
        let nav_btn = nav.clone();
        let restore_btn = restore_focus.clone();
        let on_click = btn.on_click;
        let disabled = btn.disabled;
        let kind = btn.kind;
        if !disabled {
            enabled_buttons.push((idx, Rc::clone(&on_click)));
        }

        let mut el = div()
            .id(btn.id)
            .debug_selector(move || btn_selector.clone())
            .relative()
            .max_w_full()
            .min_w_0()
            .px(sp(if compact { 10.0 } else { 12.0 }))
            .h(sp(27.0))
            .rounded(px(4.0))
            .bg(bg)
            .when_some(border, |d, b| d.border_1().border_color(b))
            .flex()
            .items_center()
            .justify_center()
            .whitespace_nowrap()
            .text_size(sp(12.0))
            .when(
                matches!(kind, ModalButtonKind::Primary | ModalButtonKind::Danger),
                |d| d.font_weight(FontWeight::MEDIUM),
            )
            .text_color(fg)
            .when(disabled, |d| d.opacity(0.5).cursor_default())
            .when(!disabled, |d| {
                d.cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .active(move |s| {
                        if matches!(kind, ModalButtonKind::Secondary) {
                            s.bg(sec_active_bg)
                        } else {
                            s.opacity(0.88)
                        }
                    })
                    .on_hover(move |hovered: &bool, window, cx| {
                        let changed = SIDEBAR_MODAL_ACTIVE.with(|cell| {
                            let (cur_id, cur_btn) = cell.get();
                            let next = if *hovered {
                                Some(idx)
                            } else if cur_btn == Some(idx) {
                                None
                            } else {
                                cur_btn
                            };
                            if cur_btn != next {
                                cell.set((cur_id, next));
                                true
                            } else {
                                false
                            }
                        });
                        if changed {
                            cx.notify(entity_id);
                            window.refresh();
                        }
                    })
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(move |_ev, window, cx| {
                        cx.stop_propagation();
                        SIDEBAR_MODAL_ACTIVE.with(|cell| cell.set((None, None)));
                        nav_btn.mark_closed();
                        (on_click)(window, cx);
                        if nav_btn.focus_handle.is_focused(window)
                            && let Some(ref fh) = restore_btn
                        {
                            window.focus(fh);
                        }
                    })
            })
            .when_some(bounds_registry.as_ref(), |d, reg| {
                d.child(bounds_canvas(reg.clone(), btn_bounds_key.clone()))
            })
            .child(div().min_w_0().truncate().child(btn.label));
        if matches!(kind, ModalButtonKind::Primary) && !compact {
            el = el.px(sp(14.0));
        }
        footer = footer.child(el);
    }

    dialog = dialog.child(footer);

    let enabled_indices: Vec<usize> = enabled_buttons.iter().map(|(i, _)| *i).collect();
    let nav_key = nav.clone();
    let restore_key = restore_focus.clone();
    let cancel_key = Rc::clone(&on_cancel);

    let nav_bg = nav.clone();
    let restore_bg = restore_focus;
    let cancel_bg = on_cancel;

    div()
        .id(id)
        .debug_selector(move || format!("{id}-backdrop"))
        .occlude()
        .track_focus(&nav.focus_handle)
        .absolute()
        .inset_0()
        .px(sp(if compact { 8.0 } else { 14.0 }))
        .bg(backdrop_col)
        .flex()
        .items_center()
        .justify_center()
        .on_key_down(move |ev: &KeyDownEvent, window, cx| {
            let key = ev.keystroke.key.as_str();
            let mods = ev.keystroke.modifiers;
            if mods.platform || mods.control {
                return;
            }
            match key {
                "tab" | "left" | "right" | "up" | "down" => {
                    cx.stop_propagation();
                    let delta = if key == "left" || key == "up" || (key == "tab" && mods.shift) {
                        -1
                    } else {
                        1
                    };
                    let changed = SIDEBAR_MODAL_ACTIVE.with(|cell| {
                        let (cur_id, cur_btn) = cell.get();
                        let next = step_modal_button(cur_btn, &enabled_indices, delta);
                        if cur_btn != next {
                            cell.set((cur_id, next));
                            true
                        } else {
                            false
                        }
                    });
                    if changed {
                        cx.notify(entity_id);
                        window.refresh();
                    }
                }
                "escape" => {
                    cx.stop_propagation();
                    SIDEBAR_MODAL_ACTIVE.with(|cell| cell.set((None, None)));
                    nav_key.mark_closed();
                    (cancel_key)(window, cx);
                    if nav_key.focus_handle.is_focused(window)
                        && let Some(ref fh) = restore_key
                    {
                        window.focus(fh);
                    }
                }
                "space" => {
                    cx.stop_propagation();
                    let active_idx = SIDEBAR_MODAL_ACTIVE.with(|cell| cell.get().1);
                    if let Some(idx) = active_idx
                        && let Some((_, cb)) = enabled_buttons.iter().find(|(i, _)| *i == idx)
                    {
                        SIDEBAR_MODAL_ACTIVE.with(|cell| cell.set((None, None)));
                        nav_key.mark_closed();
                        (cb)(window, cx);
                        if nav_key.focus_handle.is_focused(window)
                            && let Some(ref fh) = restore_key
                        {
                            window.focus(fh);
                        }
                    }
                }
                "enter" => {
                    cx.stop_propagation();
                    let active_idx = SIDEBAR_MODAL_ACTIVE.with(|cell| cell.get().1);
                    if let Some(idx) = active_idx
                        && let Some((_, cb)) = enabled_buttons.iter().find(|(i, _)| *i == idx)
                    {
                        SIDEBAR_MODAL_ACTIVE.with(|cell| cell.set((None, None)));
                        nav_key.mark_closed();
                        (cb)(window, cx);
                        if nav_key.focus_handle.is_focused(window)
                            && let Some(ref fh) = restore_key
                        {
                            window.focus(fh);
                        }
                    } else if let Some(ref enter_cb) = on_enter {
                        SIDEBAR_MODAL_ACTIVE.with(|cell| cell.set((None, None)));
                        nav_key.mark_closed();
                        (enter_cb)(window, cx);
                        if nav_key.focus_handle.is_focused(window)
                            && let Some(ref fh) = restore_key
                        {
                            window.focus(fh);
                        }
                    }
                }
                _ => {
                    cx.stop_propagation();
                }
            }
        })
        .on_mouse_down(MouseButton::Left, move |_ev, window, cx| {
            cx.stop_propagation();
            SIDEBAR_MODAL_ACTIVE.with(|cell| cell.set((None, None)));
            nav_bg.mark_closed();
            (cancel_bg)(window, cx);
            if nav_bg.focus_handle.is_focused(window)
                && let Some(ref fh) = restore_bg
            {
                window.focus(fh);
            }
        })
        .child(dialog)
        .into_any_element()
}
