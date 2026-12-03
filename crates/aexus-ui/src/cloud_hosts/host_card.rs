//! Grid cards and shared host identity, connection status, and actions.

use aexus_contract::{HostId, HostSpec};
use aexus_design::{Radii, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, FontWeight, MouseButton, MouseDownEvent, Pixels, Point, SharedString,
    Window, canvas, div, px,
};

use super::CloudHostsView;
use super::model::{
    GRID_CARD_HEIGHT_PX, HostContextMenu, LatencyTier, classify_latency_tier, format_auth_label,
    format_checked_ago, parse_proxy_jump_hops, resolve_host_os_visuals_pure,
};
use crate::assets::{chrome_tooltip_live, codicon, color_svg_icon, icon, os_icon_path};
use crate::theme::{ICON_ROW_PX, hsla_color, mono_font, rgba_color, sp};

impl CloudHostsView {
    pub(crate) fn render_host_card(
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

        let card_bg = if selected {
            theme
                .mode_ade_active_bg
                .with_alpha(if theme.appearance.is_dark() { 0.14 } else { 0.08 })
                .blend_over(theme.sidebar_bg)
        } else {
            theme.sidebar_bg
        };

        div()
            .id(SharedString::from(selector.clone()))
            .relative()
            .cursor_pointer()
            .flex_1()
            .min_w_0()
            .h(sp(GRID_CARD_HEIGHT_PX))
            .px(sp(10.0))
            .py(sp(8.0))
            .rounded(px(Radii::SM))
            .bg(rgba_color(card_bg))
            .border_1()
            .border_color(rgba_color(if selected {
                theme.border_focus
            } else {
                theme.border_subtle
            }))
            .when(!selected, |el| {
                el.hover(|s| s.border_color(rgba_color(theme.text_muted)))
            })
            .flex()
            .flex_col()
            .justify_between()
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
            .child(
                div()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(sp(8.0))
                    .child(self.render_host_identity(host, theme, cx))
                    .child(self.render_host_status(&host.id, logical_width >= 240.0, theme)),
            )
            .when(!projects.is_empty(), |el| {
                el.child(self.render_mounted_projects(host, projects, true, theme))
            })
            .child(
                div()
                    .border_t_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .pt(sp(4.0))
                    .child(self.render_host_actions(&host.id, logical_width >= 268.0, theme, cx)),
            )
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

    pub(crate) fn select_host(
        &mut self,
        host_id: HostId,
        menu_position: Option<Point<Pixels>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        window.focus(&self.focus_handle);
        self.selected_host_id = Some(host_id.clone());
        self.toolbar_menu = None;
        self.context_menu = menu_position.map(|position| HostContextMenu { host_id, position });
        cx.notify();
    }

    pub(crate) fn render_host_identity(
        &self,
        host: &HostSpec,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let probe = self.probes.get(&host.id).map(|probe| &probe.result);
        let os =
            resolve_host_os_visuals_pure(host, probe, self.distro_overrides.get(&host.id).copied());
        let name = if host.alias.trim().is_empty() {
            &host.name
        } else {
            &host.alias
        };
        let endpoint = format_endpoint(host);
        let mut details = vec![os.label.to_owned(), format_auth_label(host)];
        let hops = parse_proxy_jump_hops(host.proxy_jump.as_deref());
        if !hops.is_empty() {
            details.push(format!("via {}", hops.join(" → ")));
        }
        if let Some(dir) = host.default_dir.as_deref().filter(|dir| !dir.is_empty()) {
            details.push(dir.to_owned());
        }
        let copy_host = host.clone();
        let copy_tip = format!("{endpoint} · Click to copy");
        let show_tip = !self.tooltips_suppressed();
        let os_path = os_icon_path(os.os_icon, theme.appearance.is_dark());

        div()
            .min_w_0()
            .flex_1()
            .flex()
            .items_center()
            .gap(sp(8.0))
            .child(
                div()
                    .id(SharedString::from(format!("host-os-{}", host.id.as_str())))
                    .flex_shrink_0()
                    .when(show_tip, |el| {
                        el.tooltip(chrome_tooltip_live(
                            details.join(" · "),
                            None,
                            self.ctx.clone(),
                        ))
                    })
                    .child(color_svg_icon(os_path, 20.0)),
            )
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .id(SharedString::from(format!(
                                "host-name-{}",
                                host.id.as_str()
                            )))
                            .overflow_hidden()
                            .text_size(sp(13.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(rgba_color(theme.text_primary))
                            .when(show_tip, |el| {
                                el.tooltip(chrome_tooltip_live(name, None, self.ctx.clone()))
                            })
                            .child(elided_label(name.clone(), 18.0)),
                    )
                    .when(name != &endpoint, |el| {
                        el.child(
                            div()
                                .id(SharedString::from(format!(
                                    "host-endpoint-{}",
                                    host.id.as_str()
                                )))
                                .cursor_pointer()
                                .overflow_hidden()
                                .font(mono_font())
                                .text_size(sp(11.0))
                                .text_color(rgba_color(theme.text_muted))
                                .hover(|s| s.text_color(rgba_color(theme.text_primary)))
                                .when(show_tip, |el| {
                                    el.tooltip(chrome_tooltip_live(
                                        copy_tip,
                                        None,
                                        self.ctx.clone(),
                                    ))
                                })
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.copy_host_endpoint(&copy_host, cx);
                                    }),
                                )
                                .child(elided_label(endpoint, 16.0)),
                        )
                    }),
            )
            .into_any_element()
    }

    pub(crate) fn render_host_status(
        &self,
        host_id: &HostId,
        show_label: bool,
        theme: &ThemeTokens,
    ) -> AnyElement {
        let timed = self.probes.get(host_id);
        let probe = timed.map(|probe| &probe.result);
        let (color, label, is_live_state) = if self.probing_hosts.contains(host_id) {
            (theme.status_running, "Checking…".to_owned(), true)
        } else {
            match classify_latency_tier(probe) {
                tier @ (LatencyTier::Fast | LatencyTier::Medium | LatencyTier::Slow) => (
                    if tier == LatencyTier::Fast {
                        theme.status_idle
                    } else {
                        theme.status_waiting
                    },
                    probe
                        .and_then(|probe| probe.latency_ms)
                        .map(|ms| format!("{ms} ms"))
                        .unwrap_or_else(|| "Online".to_owned()),
                    true,
                ),
                LatencyTier::Offline => (theme.status_error, "Offline".to_owned(), true),
                LatencyTier::Unknown => (theme.text_muted, "Unchecked".to_owned(), false),
            }
        };
        let label_fg = if is_live_state {
            color.ensure_min_contrast(theme.sidebar_bg, 4.5)
        } else {
            theme.text_muted
        };
        let detail = if let Some(probe) = timed {
            format!(
                "{label} · Checked {}",
                format_checked_ago(probe.checked_at_ms, self.now_ms)
            )
        } else {
            label.clone()
        };

        div()
            .id(SharedString::from(format!(
                "host-status-{}",
                host_id.as_str()
            )))
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(sp(5.0))
            .when(!show_label, |el| el.size(sp(20.0)).justify_center())
            .child(div().size(sp(6.0)).rounded_full().bg(rgba_color(color)))
            .when(show_label, |el| {
                el.child(
                    div()
                        .whitespace_nowrap()
                        .text_size(sp(11.0))
                        .font_weight(if is_live_state {
                            FontWeight::MEDIUM
                        } else {
                            FontWeight::NORMAL
                        })
                        .text_color(rgba_color(label_fg))
                        .child(label),
                )
            })
            .when(!self.tooltips_suppressed(), |el| {
                el.tooltip(chrome_tooltip_live(detail, None, self.ctx.clone()))
            })
            .into_any_element()
    }

    pub(crate) fn render_mounted_projects(
        &self,
        host: &HostSpec,
        projects: &[String],
        show_names: bool,
        theme: &ThemeTokens,
    ) -> AnyElement {
        let names = projects.join(", ");
        let label = if show_names {
            names.clone()
        } else {
            let count = projects.len();
            format!(
                "{count} {}",
                if count == 1 { "project" } else { "projects" }
            )
        };

        div()
            .id(SharedString::from(format!(
                "host-projects-{}",
                host.id.as_str()
            )))
            .min_w_0()
            .flex()
            .items_center()
            .gap(sp(5.0))
            .child(codicon(
                icon::FOLDER,
                ICON_ROW_PX,
                hsla_color(theme.text_muted),
            ))
            .child(
                div()
                    .min_w_0()
                    .text_size(sp(11.0))
                    .text_color(rgba_color(theme.text_secondary))
                    .when(show_names, |el| {
                        el.flex_1()
                            .overflow_hidden()
                            .child(elided_label(label.clone(), 16.0))
                    })
                    .when(!show_names, |el| el.whitespace_nowrap().child(label)),
            )
            .when(!self.tooltips_suppressed(), |el| {
                el.tooltip(chrome_tooltip_live(names, None, self.ctx.clone()))
            })
            .into_any_element()
    }

    pub(crate) fn render_host_actions(
        &self,
        id: &HostId,
        show_labels: bool,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let terminal_host = id.clone();
        let project_host = id.clone();
        let sftp_host = id.clone();
        let menu_host = id.clone();
        div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(sp(2.0))
            .child(
                self.toolbar_button(
                    format!("cloud-host-{id}-terminal"),
                    icon::TERMINAL,
                    show_labels.then_some("Terminal"),
                    "Open SSH terminal",
                    false,
                    theme,
                )
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.open_ssh_terminal(terminal_host.clone(), None, cx);
                    }),
                ),
            )
            .child(
                self.toolbar_button(
                    format!("cloud-host-{id}-add-project"),
                    icon::NEW_FOLDER,
                    show_labels.then_some("Add Project"),
                    "Add remote project",
                    false,
                    theme,
                )
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _, window, cx| {
                        cx.stop_propagation();
                        this.open_add_project_for_host(project_host.clone(), Some(window), cx);
                    }),
                ),
            )
            .child(
                self.toolbar_button(
                    format!("cloud-host-{id}-sftp"),
                    icon::FOLDER_OPENED,
                    None,
                    "Browse SFTP",
                    false,
                    theme,
                )
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _, window, cx| {
                        cx.stop_propagation();
                        this.open_sftp_browser(sftp_host.clone(), None, Some(window), cx);
                    }),
                ),
            )
            .child(
                self.toolbar_button(
                    format!("cloud-host-{id}-more"),
                    icon::ELLIPSIS,
                    None,
                    "More host actions",
                    false,
                    theme,
                )
                .ml_auto()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                        cx.stop_propagation();
                        this.select_host(menu_host.clone(), Some(ev.position), window, cx);
                    }),
                ),
            )
            .into_any_element()
    }
}

// Shape after flex layout assigns the final width in a virtualized row.
pub(super) fn elided_label(text: impl Into<SharedString>, height: f32) -> impl IntoElement {
    let text = text.into();
    canvas(
        move |bounds, window, cx| {
            let style = window.text_style();
            let font_size = style.font_size.to_pixels(window.rem_size());
            let mut runs = vec![style.to_run(text.len())];
            let text = cx
                .text_system()
                .line_wrapper(style.font(), font_size)
                .truncate_line(text, bounds.size.width, "…", &mut runs);
            window
                .text_system()
                .shape_line(text, font_size, &runs, None)
        },
        |bounds, line, window, cx| {
            let _ = line.paint(bounds.origin, bounds.size.height, window, cx);
        },
    )
    .w_full()
    .h(sp(height))
}

pub(crate) fn format_endpoint(host: &HostSpec) -> String {
    let user = host
        .user
        .as_deref()
        .filter(|u| !u.trim().is_empty())
        .map(|u| format!("{u}@"))
        .unwrap_or_default();
    let port = if host.port != 22 {
        format!(":{}", host.port)
    } else {
        String::new()
    };
    format!("{user}{}{port}", host.hostname)
}
