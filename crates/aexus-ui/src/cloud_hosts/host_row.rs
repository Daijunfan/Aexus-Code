//! List rows and the context menu shared by both host layouts.

use aexus_contract::HostSpec;
use aexus_design::ThemeTokens;
use gpui::prelude::*;
use gpui::{AnyElement, Context, MouseButton, MouseDownEvent, SharedString, Window, canvas, div, px};

use super::CloudHostsView;
use crate::assets::icon;
use crate::components::ContextMenuSpec;
use crate::theme::{rgba_color, sp};

impl CloudHostsView {
    pub(crate) fn render_host_list_row(
        &self,
        host: &HostSpec,
        projects: &[String],
        logical_width: f32,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let selected = self.selected_host_id.as_ref() == Some(&host.id);
        let host_id = host.id.clone();
        let context_host_id = host.id.clone();
        let bounds_reg = self.ctx.bounds_registry.clone();
        let selector = format!("cloud-host-card-{}", host.id.as_str());

        div()
            .id(SharedString::from(format!("list-{selector}")))
            .relative()
            .cursor_pointer()
            .size_full()
            .min_w_0()
            .px(sp(8.0))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .when(selected, |el| {
                el.bg(rgba_color(theme.mode_ade_active_bg.with_alpha(
                    if theme.appearance.is_dark() { 0.16 } else { 0.10 },
                )))
                .child(
                    div()
                        .absolute()
                        .left_0()
                        .top_0()
                        .bottom_0()
                        .w(px(2.0))
                        .bg(rgba_color(theme.border_focus)),
                )
            })
            .when(!selected, |el| {
                el.hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
            })
            .flex()
            .items_center()
            .gap(sp(8.0))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    this.select_host(host_id.clone(), None, window, cx);
                    if ev.click_count == 2 {
                        this.open_ssh_terminal(host_id.clone(), None, cx);
                    }
                }),
            )
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    this.select_host(context_host_id.clone(), Some(ev.position), window, cx);
                }),
            )
            .child(self.render_host_identity(host, theme, cx))
            .when(!projects.is_empty() && logical_width >= 455.0, |el| {
                el.child(self.render_mounted_projects(host, projects, false, theme))
            })
            .child(self.render_host_status(&host.id, logical_width >= 390.0, theme))
            .child(self.render_host_actions(&host.id, false, theme, cx))
            .child(
                canvas(
                    move |bounds, _, _| bounds_reg.record_bounds(selector.clone(), bounds),
                    |_, _, _, _| {},
                )
                .absolute()
                .inset_0(),
            )
            .into_any_element()
    }

    pub(crate) fn render_host_context_menu(
        &self,
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let menu = self.context_menu.as_ref()?;
        let host_id = menu.host_id.clone();
        let (ox, oy) = self.root_origin.lock().map(|g| *g).unwrap_or((0.0, 0.0));
        let anchor_x = (f32::from(menu.position.x) - ox).max(4.0);
        let anchor_y = (f32::from(menu.position.y) - oy).max(4.0);
        let view = cx.entity().downgrade();

        let dismiss_view = view.clone();
        let spec = ContextMenuSpec::new(
            "cloud-host-context-menu",
            anchor_x,
            anchor_y,
            move |_ev, _w, cx| {
                let _ = dismiss_view.update(cx, |this, cx| {
                    this.context_menu = None;
                    cx.notify();
                });
            },
        )
        .min_width(210.0)
        .max_width(Some(250.0))
        .restore_focus(Some(self.focus_handle.clone()))
        .action_with_icon(
            "ctx-ssh-term",
            "Open SSH Terminal",
            icon::TERMINAL,
            Option::<&str>::None,
            {
                let v = view.clone();
                let id = host_id.clone();
                move |_ev, _w, cx| {
                    let _ = v.update(cx, |this, cx| {
                        this.context_menu = None;
                        this.open_ssh_terminal(id.clone(), None, cx);
                    });
                }
            },
        )
        .action_with_icon(
            "ctx-add-proj",
            "Add Remote Project…",
            icon::ADD,
            Option::<&str>::None,
            {
                let v = view.clone();
                let id = host_id.clone();
                move |_ev, w, cx| {
                    let _ = v.update(cx, |this, cx| {
                        this.context_menu = None;
                        this.open_add_project_for_host(id.clone(), Some(w), cx);
                    });
                }
            },
        )
        .action_with_icon(
            "ctx-browse-sftp",
            "Browse SFTP",
            icon::FOLDER_OPENED,
            Option::<&str>::None,
            {
                let v = view.clone();
                let id = host_id.clone();
                move |_ev, w, cx| {
                    let _ = v.update(cx, |this, cx| {
                        this.context_menu = None;
                        this.open_sftp_browser(id.clone(), None, Some(w), cx);
                    });
                }
            },
        )
        .separator()
        .action_with_icon(
            "ctx-edit-host",
            "Edit Host…",
            icon::EDIT,
            Option::<&str>::None,
            {
                let v = view.clone();
                let id = host_id.clone();
                move |_ev, w, cx| {
                    let _ = v.update(cx, |this, cx| this.open_edit_host_drawer(id.clone(), w, cx));
                }
            },
        )
        .action_with_icon(
            "ctx-dup-host",
            "Duplicate Host",
            icon::COPY,
            Option::<&str>::None,
            {
                let v = view.clone();
                let id = host_id.clone();
                move |_ev, w, cx| {
                    let _ = v.update(cx, |this, cx| {
                        this.open_duplicate_host_drawer(id.clone(), w, cx);
                    });
                }
            },
        )
        .action_with_icon(
            "ctx-copy-ssh",
            "Copy ssh Command",
            icon::TERMINAL,
            Option::<&str>::None,
            {
                let v = view.clone();
                let id = host_id.clone();
                move |_ev, _w, cx| {
                    let _ = v.update(cx, |this, cx| {
                        this.context_menu = None;
                        this.copy_ssh_command(&id, cx);
                    });
                }
            },
        )
        .action_with_icon(
            "ctx-probe-host",
            "Probe Connection",
            icon::PULSE,
            Option::<&str>::None,
            {
                let v = view.clone();
                let id = host_id.clone();
                move |_ev, _w, cx| {
                    let _ = v.update(cx, |this, cx| {
                        this.context_menu = None;
                        this.probe_single_host(id.clone(), cx);
                    });
                }
            },
        )
        .separator()
        .danger_with_icon(
            "ctx-delete-host",
            "Delete Host…",
            icon::TRASH,
            Option::<&str>::None,
            {
                let v = view;
                move |_ev, _w, cx| {
                    let _ = v.update(cx, |this, cx| this.request_delete_host(host_id.clone(), cx));
                }
            },
        );

        Some(self.render_catalog_menu(spec, theme, window, cx))
    }
}
