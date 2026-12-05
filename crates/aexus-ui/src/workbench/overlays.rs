//! Workbench-root full-window overlays (`C-2`, `C-3`, `C-4`):
//! - [`WorkbenchOverlay::DeleteProjectModal`]: Confirmation for removing project files from disk.
//! - [`WorkbenchOverlay::DeleteSessionModal`]: `420px` centered confirmation dialog via
//!   `components::render_confirm_modal` with `[Hide Instead]`, `[Cancel]`, `[Delete Permanently]`.
//! - [`WorkbenchOverlay::AddRemoteProjectModal`]: `440px` centered SSH host picker + remote folder
//!   input (`NativeTextInput`, auto-focused) + `[Open Cloud Hosts Studio]` / `[Cancel]` / `[Add Project]`.
//! - [`WorkbenchOverlay::RestoreHiddenSessionsModal`]: delegated to [`super::overlays_restore`].

use std::sync::Arc;

use aexus_contract::{EngineKind, HostId, SessionId, WorkspaceFolder, WorkspaceId};
use aexus_design::{ColorRgba, Radii, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, BoxShadow, Context, Entity, FocusHandle, Focusable, FontWeight, KeyDownEvent,
    MouseButton, ScrollHandle, ScrollStrategy, SharedString, Subscription,
    UniformListScrollHandle, Window, div, hsla, point, px, rgb,
};

use super::AexusWorkbench;
use super::overlays_restore::RestoreModalRow;
use crate::assets::{codicon, color_svg_icon, engine_icon_path, icon, os_icon_path};
use crate::chrome::bounds_probe;
use crate::components::{
    ConfirmModalSpec, ModalButton, ModalCheckbox, ModalNav, ModalTone, NativeTextInput,
    TextInputEvent, TextInputOptions, render_confirm_modal, render_scrollbar_for_scroll_handle,
};
use crate::state::{WorkbenchContext, WorkbenchOverlay};
use crate::theme::{
    ICON_BADGE_PX, ICON_ROW_PX, ICON_TOOLBAR_PX, hsla_color, mono_font, rgba_color, sp, ui_font,
    zoom_from_window,
};

const OVERLAY_BOUNDS_KEYS: &[&str] = &[
    "ade-delete-project-dialog",
    "ade-delete-project-cancel",
    "ade-delete-project-confirm",
    "ade-delete-session-modal-dialog",
    "modal-hide-instead-btn",
    "modal-cancel-btn",
    "modal-delete-permanently-btn",
    "modal-delete-disk-transcript-cb",
    "ade-remote-project-modal",
    "ade-remote-project-submit-btn",
    "ade-restore-sessions-modal",
    "ade-restore-all-btn",
];

/// Persistent UI controller for full-window [`WorkbenchOverlay`] dialogs mounted at the root of
/// [`AexusWorkbench`].
pub(crate) struct WorkbenchOverlayState {
    pub active_overlay: Option<WorkbenchOverlay>,
    pub saved_focus: Option<FocusHandle>,
    pub delete_modal_nav: ModalNav,
    pub delete_disk_transcript: bool,
    project_delete_in_progress: bool,
    project_delete_error: Option<String>,
    pub remote_focus_handle: FocusHandle,
    pub remote_selected_host: Option<HostId>,
    pub remote_path_input: Entity<NativeTextInput>,
    pub remote_name_input: Entity<NativeTextInput>,
    pub remote_error: Option<String>,
    pub remote_host_scroll: ScrollHandle,
    pub restore_focus_handle: FocusHandle,
    pub restore_filter_input: Entity<NativeTextInput>,
    pub restore_engine_filter: Option<EngineKind>,
    pub restore_list_scroll: UniformListScrollHandle,
    pub restore_rows_cache: Vec<RestoreModalRow>,
    _subs: Vec<Subscription>,
}

impl WorkbenchOverlayState {
    pub(crate) fn new(
        ctx: Arc<WorkbenchContext>,
        window: &mut Window,
        cx: &mut Context<AexusWorkbench>,
    ) -> Self {
        let init_theme = ctx.theme();
        let (t1, t2, t3) = (Arc::clone(&ctx), Arc::clone(&ctx), Arc::clone(&ctx));

        let remote_path_input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::new("ade-remote-project-path-input")
                    .debug_selector("ade-remote-project-path-input")
                    .placeholder("/home/user/project")
                    .monospace(true)
                    .height_px(28.0)
                    .radius_px(Radii::SM),
                init_theme,
                cx,
            )
            .with_theme_provider(Arc::new(move || t1.theme()))
        });
        let remote_name_input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::new("ade-remote-project-name-input")
                    .debug_selector("ade-remote-project-name-input")
                    .placeholder("Optional project display name")
                    .height_px(28.0)
                    .radius_px(Radii::SM),
                init_theme,
                cx,
            )
            .with_theme_provider(Arc::new(move || t2.theme()))
        });
        let restore_filter_input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::new("ade-restore-sessions-filter")
                    .debug_selector("ade-restore-sessions-filter")
                    .placeholder("Filter discovered sessions…")
                    .leading_icon(icon::SEARCH)
                    .height_px(28.0)
                    .radius_px(Radii::SM)
                    .show_clear_button(true),
                init_theme,
                cx,
            )
            .with_theme_provider(Arc::new(move || t3.theme()))
        });

        let sub_path = cx.subscribe_in(&remote_path_input, window, |wb, _, ev, window, cx| {
            match ev {
                TextInputEvent::Changed(_) => {
                    wb.overlay_state.remote_error = None;
                    cx.notify();
                }
                TextInputEvent::Submitted(_) => wb.submit_remote_project_overlay(window, cx),
                TextInputEvent::Cancelled => wb.dismiss_workbench_overlay(window, cx),
                TextInputEvent::Focused | TextInputEvent::Blurred => {}
            }
        });
        let sub_name = cx.subscribe_in(&remote_name_input, window, |wb, _, ev, window, cx| {
            match ev {
                TextInputEvent::Changed(_) => {
                    wb.overlay_state.remote_error = None;
                    cx.notify();
                }
                TextInputEvent::Submitted(_) => wb.submit_remote_project_overlay(window, cx),
                TextInputEvent::Cancelled => wb.dismiss_workbench_overlay(window, cx),
                TextInputEvent::Focused | TextInputEvent::Blurred => {}
            }
        });
        let sub_filter = cx.subscribe_in(&restore_filter_input, window, |wb, _, ev, window, cx| {
            match ev {
                TextInputEvent::Changed(_) => {
                    wb.overlay_state
                        .restore_list_scroll
                        .scroll_to_item(0, ScrollStrategy::Top);
                    cx.notify();
                }
                TextInputEvent::Cancelled => wb.dismiss_workbench_overlay(window, cx),
                TextInputEvent::Submitted(_)
                | TextInputEvent::Focused
                | TextInputEvent::Blurred => {}
            }
        });

        Self {
            active_overlay: None,
            saved_focus: None,
            delete_modal_nav: ModalNav::new(cx).with_occlusion(Arc::clone(&ctx.occlusion)),
            delete_disk_transcript: true,
            project_delete_in_progress: false,
            project_delete_error: None,
            remote_focus_handle: cx.focus_handle(),
            remote_selected_host: None,
            remote_path_input,
            remote_name_input,
            remote_error: None,
            remote_host_scroll: ScrollHandle::new(),
            restore_focus_handle: cx.focus_handle(),
            restore_filter_input,
            restore_engine_filter: None,
            restore_list_scroll: UniformListScrollHandle::new(),
            restore_rows_cache: Vec::new(),
            _subs: vec![sub_path, sub_name, sub_filter],
        }
    }

    fn is_own_focus_handle(&self, fh: &FocusHandle, cx: &gpui::App) -> bool {
        fh == &self.delete_modal_nav.focus_handle
            || fh == &self.remote_focus_handle
            || fh == &self.restore_focus_handle
            || fh == &self.remote_path_input.read(cx).focus_handle(cx)
            || fh == &self.remote_name_input.read(cx).focus_handle(cx)
            || fh == &self.restore_filter_input.read(cx).focus_handle(cx)
    }
}

impl AexusWorkbench {
    pub(crate) fn clear_overlay_bounds(&self) {
        for key in OVERLAY_BOUNDS_KEYS {
            self.ctx.bounds_registry.remove_bounds(key);
        }
    }

    /// Synchronizes local overlay controller state and immediately transfers focus away from any
    /// live Agent PTY when a new [`WorkbenchOverlay`] opens.
    pub(crate) fn sync_workbench_overlay_state(
        &mut self,
        overlay: Option<&WorkbenchOverlay>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match overlay {
            None => {
                if self.overlay_state.active_overlay.take().is_some() {
                    self.overlay_state.delete_modal_nav.mark_closed();
                    self.overlay_state.restore_engine_filter = None;
                    self.overlay_state.restore_rows_cache.clear();
                    self.clear_overlay_bounds();
                }
            }
            Some(next) if self.overlay_state.active_overlay.as_ref() != Some(next) => {
                if self.overlay_state.active_overlay.is_none() {
                    self.overlay_state.saved_focus = window
                        .focused(cx)
                        .filter(|fh| !self.overlay_state.is_own_focus_handle(fh, cx));
                }
                self.tab_context_menu = None;
                self.tab_context_menu_nav.mark_closed();
                self.editor_more_menu = None;
                self.editor_more_menu_nav.mark_closed();
                self.project_switcher_open = false;
                self.overlay_state.active_overlay = Some(next.clone());

                match next {
                    WorkbenchOverlay::DeleteProjectModal { .. } | WorkbenchOverlay::DeleteSessionModal { .. } => {
                        self.overlay_state.delete_disk_transcript = true;
                        self.overlay_state.project_delete_error = None;
                        self.overlay_state.delete_modal_nav.mark_closed();
                        let fh = self.overlay_state.delete_modal_nav.focus_handle.clone();
                        window.focus(&fh);
                        window.defer(cx, move |w, _| w.focus(&fh));
                    }
                    WorkbenchOverlay::AddRemoteProjectModal => {
                        let hosts = self.ctx.remote_service.list_hosts();
                        self.overlay_state.remote_selected_host =
                            hosts.first().map(|h| h.id.clone());
                        self.overlay_state.remote_error = None;
                        self.overlay_state
                            .remote_host_scroll
                            .set_offset(point(px(0.0), px(0.0)));
                        self.overlay_state.remote_path_input.update(cx, |inp, cx| {
                            inp.set_text(String::new(), cx);
                            inp.focus(window);
                        });
                        self.overlay_state
                            .remote_name_input
                            .update(cx, |inp, cx| inp.set_text(String::new(), cx));
                        let fh = self
                            .overlay_state
                            .remote_path_input
                            .read(cx)
                            .focus_handle(cx);
                        window.focus(&fh);
                        window.defer(cx, move |w, _| w.focus(&fh));
                    }
                    WorkbenchOverlay::RestoreHiddenSessionsModal { .. } => {
                        self.overlay_state.restore_engine_filter = None;
                        self.overlay_state
                            .restore_filter_input
                            .update(cx, |inp, cx| {
                                inp.set_text(String::new(), cx);
                                inp.focus(window);
                            });
                        self.overlay_state
                            .restore_list_scroll
                            .scroll_to_item(0, ScrollStrategy::Top);
                        let fh = self
                            .overlay_state
                            .restore_filter_input
                            .read(cx)
                            .focus_handle(cx);
                        window.focus(&fh);
                        window.defer(cx, move |w, _| w.focus(&fh));
                    }
                }
            }
            Some(_) => {}
        }
    }

    pub(crate) fn dismiss_workbench_overlay(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let saved = self.overlay_state.saved_focus.take();
        self.overlay_state.active_overlay = None;
        self.overlay_state.delete_modal_nav.mark_closed();
        self.overlay_state.restore_engine_filter = None;
        self.overlay_state.restore_rows_cache.clear();
        self.clear_overlay_bounds();
        self.ctx.close_workbench_overlay();
        if let Some(prev_fh) = saved {
            window.focus(&prev_fh);
        } else {
            self.restore_primary_focus(window, cx);
        }
        cx.notify();
    }

    fn submit_remote_project_overlay(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let hosts = self.ctx.remote_service.list_hosts();
        // Never silently route a project to another host if its selected host
        // was removed while this overlay was open. Require a new selection.
        let selected_host = match self.overlay_state.remote_selected_host.as_ref() {
            Some(id) => hosts.iter().find(|host| &host.id == id).map(|host| host.id.clone()),
            None => hosts.first().map(|host| host.id.clone()),
        };
        let Some(host_id) = selected_host else {
            self.overlay_state.remote_error =
                Some("Select or configure an SSH host first.".to_owned());
            cx.notify();
            return;
        };
        let path = self
            .overlay_state
            .remote_path_input
            .read(cx)
            .text()
            .trim()
            .to_owned();
        let name = self
            .overlay_state
            .remote_name_input
            .read(cx)
            .text()
            .trim()
            .to_owned();
        let name_opt = (!name.is_empty()).then_some(name);
        match self.ctx.open_remote_workspace_folder(host_id, &path, name_opt) {
            Ok(_) => {
                self.overlay_state.remote_error = None;
                self.sidebar.update(cx, |s, cx| s.refresh_all(cx));
                self.dismiss_workbench_overlay(window, cx);
            }
            Err(err) => {
                self.overlay_state.remote_error = Some(err);
                cx.notify();
            }
        }
    }

    /// Renders the active root-level [`WorkbenchOverlay`] over the full workbench window (`inset_0()`).
    pub(crate) fn render_workbench_overlay(
        &mut self,
        overlay: WorkbenchOverlay,
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        match overlay {
            WorkbenchOverlay::DeleteProjectModal { project } => {
                self.render_delete_project_overlay(project, theme, window, cx)
            }
            WorkbenchOverlay::DeleteSessionModal {
                session_id,
                title,
                engine,
                project_name,
                source_path,
                workspace_id,
            } => self.render_delete_session_overlay(
                session_id,
                title,
                engine,
                project_name,
                source_path,
                workspace_id,
                theme,
                window,
                cx,
            ),
            WorkbenchOverlay::AddRemoteProjectModal => {
                self.render_add_remote_project_overlay(theme, window, cx)
            }
            WorkbenchOverlay::RestoreHiddenSessionsModal {
                workspace_id,
                workspace_name,
            } => self.render_restore_hidden_sessions_overlay(
                workspace_id,
                workspace_name,
                theme,
                window,
                cx,
            ),
        }
    }

    fn render_delete_project_overlay(
        &self,
        project: WorkspaceFolder,
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let location = if project.root.is_local() {
            "Local disk".to_owned()
        } else {
            let label = self.ctx.remote_service.get_host(&project.root.host)
                .map(|host| host.alias)
                .filter(|alias| !alias.is_empty())
                .unwrap_or_else(|| project.root.host.to_string());
            format!("SSH host {label}")
        };
        let target = div()
            .flex()
            .flex_col()
            .gap(sp(3.0))
            .text_size(sp(12.0))
            .text_color(rgba_color(theme.text_secondary))
            .child(location)
            .child(
                div()
                    .min_w_0()
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .truncate()
                    .font(mono_font())
                    .text_color(rgba_color(theme.text_primary))
                    .child(project.root.path.clone()),
            )
            .into_any_element();

        let pending = self.overlay_state.project_delete_in_progress;
        let cancel_view = cx.entity();
        let cancel = move |window: &mut Window, cx: &mut gpui::App| {
            cancel_view.update(cx, |wb, cx| {
                if !wb.overlay_state.project_delete_in_progress {
                    wb.dismiss_workbench_overlay(window, cx);
                }
            });
        };
        let mut remove_only_button = ModalButton::secondary(
            "ade-remove-project-only",
            "Remove from App",
            {
                let view = cx.entity();
                let ws_id = project.id.clone();
                move |window, cx| {
                    view.update(cx, |wb, cx| {
                        wb.ctx.remove_project(&ws_id);
                        wb.dismiss_workbench_overlay(window, cx);
                    });
                }
            },
        );
        remove_only_button.disabled = pending;
        let mut cancel_button = ModalButton::secondary("ade-delete-project-cancel", "Cancel", cancel.clone());
        cancel_button.disabled = pending;
        let mut delete_button = ModalButton::danger(
            "ade-delete-project-confirm",
            if pending { "Deleting…" } else { "Delete Permanently" },
            {
                let view = cx.entity();
                let project = project.clone();
                move |window, cx| view.update(cx, |wb, cx| wb.delete_ade_project(project.clone(), window, cx))
            },
        );
        delete_button.disabled = pending;

        let mut spec = ConfirmModalSpec::new(
            "ade-delete-project",
            ModalTone::Danger,
            format!("Delete ‘{}’ Permanently?", project.name),
            "This permanently deletes the folder and all its files from disk. Use 'Remove from App' to only remove it from Aexus Code so you can re-add it later.",
            cancel,
        )
        .preview_row(target)
        .button(remove_only_button)
        .button(cancel_button)
        .button(delete_button)
        .bounds_registry(self.ctx.bounds_registry.clone());
        if let Some(error) = &self.overlay_state.project_delete_error {
            spec = spec.hint(error.clone());
        }
        render_confirm_modal(spec, theme, &self.overlay_state.delete_modal_nav, window)
    }

    fn delete_ade_project(
        &mut self,
        project: WorkspaceFolder,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.overlay_state.project_delete_in_progress {
            return;
        }
        self.overlay_state.project_delete_in_progress = true;
        self.overlay_state.project_delete_error = None;
        let ctx = self.ctx.clone();
        let name = project.name.clone();
        let task = ctx.tokio_rt.clone().spawn(async move { ctx.delete_project_from_disk(&project).await });
        cx.spawn_in(window, async move |this, cx| {
            let result = task.await.map_err(|err| err.to_string()).and_then(|result| result);
            let _ = this.update_in(cx, |wb, window, cx| {
                wb.overlay_state.project_delete_in_progress = false;
                match result {
                    Ok(()) => {
                        wb.dismiss_workbench_overlay(window, cx);
                        wb.ctx.set_status_notice(format!("Deleted project ‘{name}’."), false);
                    }
                    Err(error) => {
                        wb.overlay_state.project_delete_error = Some(format!("Delete failed. {error}"));
                        cx.notify();
                    }
                }
            });
        })
        .detach();
        cx.notify();
    }

    #[allow(clippy::too_many_arguments)]
    fn render_delete_session_overlay(
        &self,
        session_id: SessionId,
        title: String,
        engine: EngineKind,
        project_name: String,
        source_path: Option<String>,
        workspace_id: Option<WorkspaceId>,
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_dark = theme.appearance.is_dark();
        let preview = div()
            .flex().items_center().gap(sp(8.0))
            .child(color_svg_icon(engine_icon_path(engine, is_dark), ICON_ROW_PX))
            .child(
                div().min_w_0().flex_1().overflow_hidden().whitespace_nowrap().truncate().text_size(sp(12.5))
                    .font_weight(FontWeight::MEDIUM).text_color(rgba_color(theme.text_strong))
                    .child(title),
            )
            .when(!project_name.trim().is_empty(), |el| {
                el.child(div().flex_shrink_0().max_w(sp(150.0)).overflow_hidden().whitespace_nowrap().truncate().text_size(sp(11.0)).text_color(rgba_color(theme.text_muted)).child(project_name))
            })
            .into_any_element();

        let ent = cx.entity();
        let ent_cb = ent.clone();
        let checkbox = Some(ModalCheckbox::new(
            "modal-delete-disk-transcript-cb",
            "Also permanently delete session transcript file on disk / remote host",
            source_path,
            self.overlay_state.delete_disk_transcript,
            move |_w, cx| {
                ent_cb.update(cx, |wb, cx| {
                    wb.overlay_state.delete_disk_transcript =
                        !wb.overlay_state.delete_disk_transcript;
                    cx.notify();
                });
            },
        ));

        let (ent_h, sid_h, ws_h) = (ent.clone(), session_id.clone(), workspace_id);
        let (ent_c, ent_d, sid_d) = (ent.clone(), ent, session_id);
        let restore_fh = self
            .overlay_state
            .saved_focus
            .clone()
            .or_else(|| Some(self.primary_focus_handle(cx)));

        let spec = ConfirmModalSpec::delete_session(
            preview,
            checkbox,
            restore_fh,
            move |w, cx| {
                ent_h.update(cx, |wb, cx| {
                    let _ = wb.ctx.hide_session(&sid_h, ws_h.clone());
                    wb.dismiss_workbench_overlay(w, cx);
                });
            },
            move |w, cx| ent_c.update(cx, |wb, cx| wb.dismiss_workbench_overlay(w, cx)),
            move |w, cx| {
                ent_d.update(cx, |wb, cx| {
                    let delete_disk = wb.overlay_state.delete_disk_transcript;
                    wb.agent_pty_host
                        .update(cx, |host, cx| host.close_session_tab_view(&sid_d, cx));
                    if let Err(err) = wb.ctx.delete_session_permanently(&sid_d, delete_disk) {
                        wb.ctx
                            .set_status_notice(format!("Delete failed: {err}"), true);
                    }
                    wb.dismiss_workbench_overlay(w, cx);
                });
            },
        )
        .bounds_registry(self.ctx.bounds_registry.clone());

        render_confirm_modal(spec, theme, &self.overlay_state.delete_modal_nav, window)
    }

    fn render_add_remote_project_overlay(
        &self,
        theme: &ThemeTokens,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_dark = theme.appearance.is_dark();
        let zoom = zoom_from_window(window).clamp(0.5, 3.0);
        let dialog_h = (f32::from(window.viewport_size().height) / zoom - 32.0).max(1.0);
        let host_list_h = (dialog_h - 252.0).clamp(56.0, 176.0);
        let hosts = self.ctx.remote_service.list_hosts();
        // Never silently route a project to another host if its selected host
        // was removed while this overlay was open. Require a new selection.
        let selected_host = match self.overlay_state.remote_selected_host.as_ref() {
            Some(id) => hosts.iter().find(|host| &host.id == id).map(|host| host.id.clone()),
            None => hosts.first().map(|host| host.id.clone()),
        };

        let mut host_list = div()
            .id("ade-remote-project-host-list")
            .w_full().max_h(sp(host_list_h)).overflow_y_scroll()
            .track_scroll(&self.overlay_state.remote_host_scroll)
            .rounded(px(Radii::SM)).bg(rgba_color(theme.surface_2))
            .border_1().border_color(rgba_color(theme.border_subtle))
            .p(px(3.0)).pr(sp(12.0)).flex().flex_col().gap(px(2.0));

        if hosts.is_empty() {
            host_list = host_list.child(
                div().p(sp(10.0)).text_size(sp(12.0)).text_color(rgba_color(theme.text_muted))
                    .child("No SSH hosts configured yet. Open Cloud Hosts Studio to add or import ~/.ssh/config hosts."),
            );
        } else {
            let hover_bg = rgba_color(theme.list_hover_bg);
            let sel_bg = rgba_color(theme.list_active_selection_bg);
            let sel_sub_fg = if is_dark {
                ColorRgba::from_rgb(0xDCEBFA)
            } else {
                theme.text_secondary.ensure_min_contrast(theme.list_active_selection_bg, 4.8)
            };
            for host in &hosts {
                let is_sel = selected_host.as_ref() == Some(&host.id);
                let hid = host.id.clone();
                let os_kind = self.ctx.resolve_os_icon_for_host(&host.id);
                let title = if !host.alias.trim().is_empty() { host.alias.clone() } else { host.name.clone() };
                let subtitle = match host.user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
                    Some(user) => format!("{user}@{}:{}", host.hostname, host.port),
                    None => format!("{}:{}", host.hostname, host.port),
                };
                host_list = host_list.child(
                    div()
                        .id(SharedString::from(format!("ade-remote-host-{}", host.id.as_str())))
                        .h(sp(28.0)).px(sp(8.0)).rounded(px(Radii::SM))
                        .flex().items_center().justify_between().gap(sp(8.0)).cursor_pointer()
                        .when(is_sel, |el| {
                            el.bg(sel_bg).when(!is_dark, |el| {
                                el.border_1().border_color(rgba_color(theme.border_focus))
                            })
                        })
                        .when(!is_sel, |el| el.hover(move |s| s.bg(hover_bg)))
                        .on_mouse_down(MouseButton::Left, cx.listener(move |wb, _, _, cx| {
                            cx.stop_propagation();
                            wb.overlay_state.remote_selected_host = Some(hid.clone());
                            wb.overlay_state.remote_error = None;
                            cx.notify();
                        }))
                        .child(
                            div().min_w_0().flex_1().flex().items_center().gap(sp(6.0))
                                .child(color_svg_icon(os_icon_path(os_kind, is_dark), ICON_ROW_PX))
                                .child(
                                    div().min_w_0().overflow_hidden().whitespace_nowrap().truncate().text_size(sp(12.5)).font_weight(FontWeight::MEDIUM)
                                        .text_color(if is_sel { rgba_color(theme.list_active_selection_fg) } else { rgba_color(theme.text_strong) })
                                        .child(title),
                                ),
                        )
                        .child(
                            div().flex_shrink_0().max_w(sp(180.0)).overflow_hidden().whitespace_nowrap().truncate().text_size(sp(11.0))
                                .text_color(if is_sel { rgba_color(sel_sub_fg) } else { rgba_color(theme.text_muted) })
                                .child(subtitle),
                        ),
                );
            }
        }

        let can_submit = selected_host.is_some();
        let sec_btn_bg = rgba_color(if is_dark {
            ColorRgba::from_rgb(0x313131)
        } else {
            theme.button_sec_bg
        });
        let sec_btn_hover = rgba_color(if is_dark {
            ColorRgba::from_rgb(0x3C3C3C)
        } else {
            ColorRgba::from_rgb(0xCCCCCC)
        });
        let studio_btn = div()
            .id("ade-remote-project-studio-btn")
            .px(sp(10.0)).h(sp(28.0)).rounded(px(Radii::SM))
            .bg(sec_btn_bg).border_1().border_color(rgba_color(theme.border_subtle))
            .flex().items_center().gap(sp(5.0)).whitespace_nowrap().cursor_pointer()
            .text_size(sp(12.0)).text_color(rgba_color(theme.text_primary))
            .hover(move |s| s.bg(sec_btn_hover))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(|wb, _, window, cx| {
                cx.stop_propagation();
                wb.dismiss_workbench_overlay(window, cx);
                wb.ctx.open_cloud_hosts_tab();
                wb.cloud_hosts_view.update(cx, |c, cx| c.refresh(cx));
                let fh = wb.cloud_hosts_view.read(cx).focus_handle();
                window.focus(&fh);
                cx.notify();
            }))
            .child(codicon(icon::SERVER, ICON_BADGE_PX, hsla_color(theme.text_secondary)))
            .child("Open Cloud Hosts Studio");

        let cancel_btn = div()
            .id("ade-remote-project-cancel-btn")
            .px(sp(12.0)).h(sp(28.0)).rounded(px(Radii::SM))
            .bg(sec_btn_bg).border_1().border_color(rgba_color(theme.border_subtle))
            .flex().items_center().whitespace_nowrap().cursor_pointer()
            .text_size(sp(12.0)).text_color(rgba_color(theme.text_primary))
            .hover(move |s| s.bg(sec_btn_hover))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(|wb, _, window, cx| {
                cx.stop_propagation();
                wb.dismiss_workbench_overlay(window, cx);
            }))
            .child("Cancel");

        let submit_btn = div()
            .id("ade-remote-project-submit-btn")
            .debug_selector(|| "ade-remote-project-submit-btn".to_owned())
            .relative().px(sp(14.0)).h(sp(28.0)).rounded(px(Radii::SM))
            .bg(rgba_color(theme.button_bg)).flex().items_center().whitespace_nowrap()
            .text_size(sp(12.0)).font_weight(FontWeight::MEDIUM).text_color(rgb(0xFFFFFF))
            .when(!can_submit, |el| el.opacity(0.5))
            .when(can_submit, |el| {
                el.cursor_pointer()
                    .hover(|s| s.bg(rgba_color(theme.button_hover_bg)))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|wb, _, window, cx| {
                        cx.stop_propagation();
                        wb.submit_remote_project_overlay(window, cx);
                    }))
            })
            .child(bounds_probe("ade-remote-project-submit-btn", &self.ctx.bounds_registry))
            .child("Add Project");

        let dialog = div()
            .id("ade-remote-project-modal")
            .debug_selector(|| "ade-remote-project-modal".to_owned())
            .relative().track_focus(&self.overlay_state.remote_focus_handle)
            .w(sp(440.0)).max_w_full().max_h(sp(dialog_h)).overflow_y_scroll()
            .p(sp(16.0)).rounded(px(Radii::MD))
            .bg(rgba_color(theme.menu_bg)).border_1().border_color(rgba_color(theme.menu_border))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if is_dark { 0.48 } else { 0.22 }),
                offset: point(px(0.0), px(4.0)),
                blur_radius: px(16.0),
                spread_radius: px(0.0),
            }])
            .font(ui_font()).flex().flex_col().gap(sp(10.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_key_down(cx.listener(|wb, ev: &KeyDownEvent, window, cx| {
                if ev.keystroke.key == "escape" {
                    cx.stop_propagation();
                    wb.dismiss_workbench_overlay(window, cx);
                }
            }))
            .child(bounds_probe("ade-remote-project-modal", &self.ctx.bounds_registry))
            .child(div().w_full().flex_shrink_0().flex().flex_col().gap(sp(10.0))
            .child(
                div().flex().items_center().justify_between().gap(sp(8.0))
                    .child(
                        div().flex().items_center().gap(sp(8.0))
                            .child(codicon(icon::CLOUD, ICON_TOOLBAR_PX, hsla_color(theme.accent)))
                            .child(div().text_size(sp(14.0)).font_weight(FontWeight::SEMIBOLD).text_color(rgba_color(theme.text_strong)).child("Add Remote SSH Project")),
                    )
                    .child(
                        div().id("ade-remote-project-close").size(sp(22.0)).rounded(px(Radii::SM))
                            .flex().items_center().justify_center().cursor_pointer()
                            .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                            .on_mouse_down(MouseButton::Left, cx.listener(|wb, _, window, cx| {
                                cx.stop_propagation();
                                wb.dismiss_workbench_overlay(window, cx);
                            }))
                            .child(codicon(icon::CLOSE, ICON_ROW_PX, hsla_color(theme.text_muted))),
                    ),
            )
            .child(div().text_size(sp(11.0)).font_weight(FontWeight::SEMIBOLD).text_color(rgba_color(theme.text_muted)).child("SSH HOST"))
            .child(div().relative().w_full().child(host_list).child(render_scrollbar_for_scroll_handle(*theme, &self.overlay_state.remote_host_scroll)))
            .child(
                div().flex().flex_col().gap(sp(4.0))
                    .child(div().text_size(sp(11.0)).font_weight(FontWeight::SEMIBOLD).text_color(rgba_color(theme.text_muted)).child("REMOTE FOLDER PATH"))
                    .child(self.overlay_state.remote_path_input.clone()),
            )
            .child(
                div().flex().flex_col().gap(sp(4.0))
                    .child(div().text_size(sp(11.0)).font_weight(FontWeight::SEMIBOLD).text_color(rgba_color(theme.text_muted)).child("PROJECT NAME (OPTIONAL)"))
                    .child(self.overlay_state.remote_name_input.clone()),
            )
            .when_some(self.overlay_state.remote_error.clone(), |el, err| {
                el.child(div().text_size(sp(11.5)).text_color(rgba_color(theme.status_error)).child(err))
            })
            .child(
                div().pt(sp(4.0)).flex().flex_wrap().items_center().justify_between().gap(sp(8.0))
                    .child(studio_btn)
                    .child(div().flex().flex_shrink_0().items_center().gap(sp(8.0)).child(cancel_btn).child(submit_btn)),
            ));

        div()
            .id("ade-remote-project-modal-backdrop")
            .occlude().absolute().inset_0().px(sp(16.0))
            .bg(rgba_color(ColorRgba::from_rgba(0, 0, 0, 115)))
            .flex().items_center().justify_center()
            .on_mouse_down(MouseButton::Left, cx.listener(|wb, _, window, cx| {
                cx.stop_propagation();
                wb.dismiss_workbench_overlay(window, cx);
            }))
            .child(dialog)
            .into_any_element()
    }
}
