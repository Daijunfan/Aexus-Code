//! Right slide-over Add/Edit/Duplicate Host Drawer UI renderer (`drawer_render.rs`).

use aexus_design::{Radii, ThemeTokens};
use aexus_remote::{LinuxDistroFlavor, format_ssh_command_preview};
use gpui::prelude::*;
use gpui::{
    AnyElement, BoxShadow, ClipboardItem, Context, Entity, FontWeight, MouseButton, SharedString,
    Window, div, hsla, point, px,
};

use super::CloudHostsView;
use super::model::{
    BannerKind, DrawerMode, HostDrawerState, HostKeyPolicy, OsPlatformChoice, StatusBanner,
};
use crate::assets::{codicon, icon};
use crate::components::NativeTextInput;
use crate::theme::{ICON_BADGE_PX, ICON_ROW_PX, hsla_color, mono_font, rgba_color, sp};

impl CloudHostsView {
    pub(crate) fn render_host_drawer(
        &self,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let drawer = self.drawer.as_ref()?;
        let is_dark = theme.appearance.is_dark();
        let title = match &drawer.mode {
            DrawerMode::Create => "New Cloud Host".to_owned(),
            DrawerMode::Edit { .. } => "Edit Cloud Host".to_owned(),
            DrawerMode::Duplicate { from_alias } => format!("Duplicate '{from_alias}'"),
        };
        let edit_host_id = match &drawer.mode {
            DrawerMode::Edit { host_id, .. } => Some(host_id.clone()),
            _ => None,
        };

        let body = self.render_drawer_body(drawer, theme, cx);
        let footer = self.render_drawer_footer(edit_host_id, theme, cx);

        let panel = div()
            .id("cloud-host-drawer-panel")
            .w_full()
            .max_w(sp(448.0))
            .min_w_0()
            .h_full()
            .bg(rgba_color(theme.sidebar_bg))
            .border_l_1()
            .border_color(rgba_color(theme.menu_border))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if is_dark { 0.5 } else { 0.18 }),
                offset: point(px(-4.0), px(0.0)),
                blur_radius: px(16.0),
                spread_radius: px(0.0),
            }])
            .flex()
            .flex_col()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(
                div()
                    .flex_shrink_0()
                    .h(sp(44.0))
                    .px(sp(16.0))
                    .border_b_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(sp(13.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_primary))
                            .child(SharedString::from(title)),
                    )
                    .child(
                        div()
                            .id("drawer-close-btn")
                            .cursor_pointer()
                            .flex_shrink_0()
                            .w(sp(24.0))
                            .h(sp(24.0))
                            .rounded(px(Radii::SM))
                            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                            .flex()
                            .items_center()
                            .justify_center()
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, window, cx| {
                                    this.close_drawer(window, cx);
                                }),
                            )
                            .child(codicon(
                                icon::CLOSE,
                                ICON_ROW_PX,
                                hsla_color(theme.text_muted),
                            )),
                    ),
            )
            .child(body)
            .child(footer);

        Some(
            div()
                .id("cloud-host-drawer-backdrop")
                .absolute()
                .inset_0()
                .bg(hsla(0.0, 0.0, 0.0, if is_dark { 0.42 } else { 0.22 }))
                .flex()
                .justify_end()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _ev, window, cx| {
                        this.close_drawer(window, cx);
                    }),
                )
                .child(panel)
                .into_any_element(),
        )
    }

    fn render_drawer_body(
        &self,
        drawer: &HostDrawerState,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let preview_cmd = format_ssh_command_preview(
            self.drawer_inputs.hostname.read(cx).text(),
            Some(self.drawer_inputs.user.read(cx).text()).filter(|s| !s.trim().is_empty()),
            self.drawer_inputs
                .port
                .read(cx)
                .text()
                .trim()
                .parse::<u16>()
                .unwrap_or(22),
            Some(self.drawer_inputs.identity_file.read(cx).text()).filter(|s| !s.trim().is_empty()),
            Some(self.drawer_inputs.proxy_jump.read(cx).text()).filter(|s| !s.trim().is_empty()),
            drawer.host_key_policy.ssh_value(),
        );
        let preview_copy = preview_cmd.clone();

        let mut os_row = div().flex().items_center().gap(sp(6.0));
        for plat in OsPlatformChoice::ALL {
            os_row = os_row.child(self.drawer_choice_btn(
                SharedString::from(format!("drawer-os-{plat:?}")),
                plat.label(),
                drawer.os_platform == plat,
                theme,
                cx.listener(move |this, _ev, _w, cx| {
                    if let Some(d) = this.drawer.as_mut() {
                        d.os_platform = plat;
                    }
                    cx.notify();
                }),
            ));
        }

        let mut distro_row = div().flex().flex_wrap().gap(sp(4.0));
        for flavor in LinuxDistroFlavor::SELECTABLE {
            distro_row = distro_row.child(self.drawer_choice_btn(
                SharedString::from(format!("drawer-distro-{flavor:?}")),
                flavor.label(),
                drawer.distro == flavor,
                theme,
                cx.listener(move |this, _ev, _w, cx| {
                    if let Some(d) = this.drawer.as_mut() {
                        d.distro = flavor;
                    }
                    cx.notify();
                }),
            ));
        }

        let mut policy_row = div().flex().flex_wrap().gap(sp(4.0));
        for pol in HostKeyPolicy::ALL {
            policy_row = policy_row.child(self.drawer_choice_btn(
                SharedString::from(format!("drawer-policy-{pol:?}")),
                pol.label(),
                drawer.host_key_policy == pol,
                theme,
                cx.listener(move |this, _ev, _w, cx| {
                    if let Some(d) = this.drawer.as_mut() {
                        d.host_key_policy = pol;
                    }
                    cx.notify();
                }),
            ));
        }

        let test_badge = if drawer.test_probing {
            Some(
                div()
                    .text_size(sp(11.5))
                    .text_color(rgba_color(theme.status_running))
                    .child("Testing SSH connection…")
                    .into_any_element(),
            )
        } else {
            drawer.test_result.as_ref().map(|res| {
                div()
                    .text_size(sp(11.5))
                    .text_color(rgba_color(if res.reachable {
                        theme.status_idle
                    } else {
                        theme.status_error
                    }))
                    .child(SharedString::from(if res.reachable {
                        format!(
                            "Reachable{}",
                            res.latency_ms
                                .map(|ms| format!(" ({ms} ms)"))
                                .unwrap_or_default()
                        )
                    } else {
                        format!("Failed: {}", res.error.as_deref().unwrap_or("unreachable"))
                    }))
                    .into_any_element()
            })
        };

        div()
            .id("cloud-host-drawer-body")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .p(sp(16.0))
            .flex()
            .flex_col()
            .gap(sp(12.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(sp(4.0))
                    .child(field_label("Quick Paste SSH Command", theme))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(sp(6.0))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .child(self.drawer_inputs.quick_paste.clone()),
                            )
                            .child(drawer_sec_btn(
                                "drawer-parse-btn",
                                "Parse",
                                theme,
                                cx.listener(|this, _ev, _w, cx| this.apply_quick_paste(cx)),
                            )),
                    )
                    .when_some(drawer.quick_paste_feedback.clone(), |el, msg| {
                        let fb_col = theme.accent.ensure_min_contrast(theme.sidebar_bg, 4.5);
                        el.child(
                            div()
                                .text_size(sp(11.0))
                                .text_color(rgba_color(fb_col))
                                .child(SharedString::from(msg)),
                        )
                    }),
            )
            .child(
                div()
                    .flex()
                    .gap(sp(8.0))
                    .child(field_block(
                        "Display Name",
                        self.drawer_inputs.name.clone(),
                        None,
                        theme,
                    ))
                    .child(field_block(
                        "SSH Alias",
                        self.drawer_inputs.alias.clone(),
                        drawer.validation.alias.as_deref(),
                        theme,
                    )),
            )
            .child(field_block(
                "Hostname / IP *",
                self.drawer_inputs.hostname.clone(),
                drawer.validation.hostname.as_deref(),
                theme,
            ))
            .child(
                div()
                    .flex()
                    .gap(sp(8.0))
                    .child(field_block(
                        "Username",
                        self.drawer_inputs.user.clone(),
                        None,
                        theme,
                    ))
                    .child(div().w(sp(110.0)).flex_shrink_0().child(field_block(
                        "Port",
                        self.drawer_inputs.port.clone(),
                        drawer.validation.port.as_deref(),
                        theme,
                    ))),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(sp(6.0))
                    .child(field_label("Operating System", theme))
                    .child(os_row)
                    .when(drawer.os_platform == OsPlatformChoice::Linux, |el| {
                        el.child(distro_row)
                    }),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(sp(4.0))
                    .child(field_label("Identity File (Private Key)", theme))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(sp(6.0))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .child(self.drawer_inputs.identity_file.clone()),
                            )
                            .child(drawer_sec_btn(
                                "drawer-pick-key-btn",
                                "Browse…",
                                theme,
                                cx.listener(|this, _ev, _w, cx| this.pick_identity_file(cx)),
                            )),
                    ),
            )
            .child(field_block(
                "ProxyJump (Bastion)",
                self.drawer_inputs.proxy_jump.clone(),
                None,
                theme,
            ))
            .child(field_block(
                "Default Remote Directory",
                self.drawer_inputs.default_dir.clone(),
                None,
                theme,
            ))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(sp(5.0))
                    .child(field_label("StrictHostKeyChecking Policy", theme))
                    .child(policy_row),
            )
            .child(
                div()
                    .p(sp(10.0))
                    .rounded(px(Radii::SM))
                    .bg(rgba_color(theme.editor_bg))
                    .border_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .flex()
                    .flex_col()
                    .gap(sp(6.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(field_label("Command Preview", theme))
                            .child(
                                div()
                                    .id("drawer-copy-preview-btn")
                                    .cursor_pointer()
                                    .px(sp(6.0))
                                    .py(sp(2.0))
                                    .rounded(px(Radii::XS))
                                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                                    .flex()
                                    .items_center()
                                    .gap(sp(4.0))
                                    .text_size(sp(11.0))
                                    .text_color(rgba_color(theme.text_secondary))
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(move |this, _ev, _w, cx| {
                                            cx.write_to_clipboard(ClipboardItem::new_string(
                                                preview_copy.clone(),
                                            ));
                                            this.banner = Some(StatusBanner {
                                                kind: BannerKind::Info,
                                                message: format!("Copied: {preview_copy}"),
                                            });
                                            cx.notify();
                                        }),
                                    )
                                    .child(codicon(
                                        icon::COPY,
                                        ICON_BADGE_PX,
                                        hsla_color(theme.text_secondary),
                                    ))
                                    .child("Copy"),
                            ),
                    )
                    .child(
                        div()
                            .font(mono_font())
                            .text_size(sp(11.0))
                            .text_color(rgba_color(theme.text_primary))
                            .child(SharedString::from(format!("$ {preview_cmd}"))),
                    )
                    .when_some(test_badge, |el, badge| el.child(badge)),
            )
            .into_any_element()
    }

    fn render_drawer_footer(
        &self,
        edit_host_id: Option<aexus_contract::HostId>,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        div()
            .flex_shrink_0()
            .w_full()
            .px(sp(16.0))
            .py(sp(12.0))
            .border_t_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .flex_wrap()
            .items_center()
            .justify_between()
            .gap(sp(8.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .child(
                        div()
                            .id("drawer-test-btn")
                            .cursor_pointer()
                            .h(sp(28.0))
                            .px(sp(9.0))
                            .rounded(px(Radii::SM))
                            .bg(rgba_color(if theme.appearance.is_dark() {
                                aexus_design::ColorRgba::from_rgb(0x313131)
                            } else {
                                theme.button_sec_bg
                            }))
                            .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                            .border_1()
                            .border_color(rgba_color(theme.border_subtle))
                            .flex()
                            .items_center()
                            .gap(sp(5.0))
                            .text_size(sp(12.0))
                            .text_color(rgba_color(theme.text_primary))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _w, cx| this.test_drawer_connection(cx)),
                            )
                            .child(codicon(
                                icon::PULSE,
                                ICON_ROW_PX,
                                hsla_color(theme.text_secondary),
                            ))
                            .child("Test"),
                    )
                    .when_some(edit_host_id, |el, del_id| {
                        el.child(
                            div()
                                .id("drawer-delete-btn")
                                .cursor_pointer()
                                .h(sp(28.0))
                                .px(sp(9.0))
                                .rounded(px(Radii::SM))
                                .bg(rgba_color(theme.button_danger_bg))
                                .hover(|s| {
                                    s.bg(rgba_color(theme.button_danger_bg.with_alpha(0.88)))
                                })
                                .flex()
                                .items_center()
                                .gap(sp(4.0))
                                .text_size(sp(11.5))
                                .text_color(rgba_color(aexus_design::ColorRgba::from_rgb(0xFFFFFF)))
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _ev, _w, cx| {
                                        this.request_delete_host(del_id.clone(), cx);
                                    }),
                                )
                                .child(codicon(
                                    icon::TRASH,
                                    ICON_BADGE_PX,
                                    hsla_color(aexus_design::ColorRgba::from_rgb(0xFFFFFF)),
                                ))
                                .child("Delete"),
                        )
                    }),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .child(drawer_sec_btn(
                        "drawer-cancel-btn",
                        "Cancel",
                        theme,
                        cx.listener(|this, _ev, window, cx| this.close_drawer(window, cx)),
                    ))
                    .child(
                        div()
                            .id("drawer-save-btn")
                            .cursor_pointer()
                            .h(sp(28.0))
                            .px(sp(12.0))
                            .rounded(px(Radii::SM))
                            .bg(rgba_color(theme.button_bg))
                            .hover(|s| s.bg(rgba_color(theme.button_hover_bg)))
                            .flex()
                            .items_center()
                            .text_size(sp(12.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(rgba_color(aexus_design::ColorRgba::from_rgb(0xFFFFFF)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, window, cx| {
                                    this.save_drawer_host(window, cx);
                                }),
                            )
                            .child("Save Host"),
                    ),
            )
            .into_any_element()
    }

    fn drawer_choice_btn(
        &self,
        id: SharedString,
        label: &'static str,
        active: bool,
        theme: &ThemeTokens,
        on_click: impl Fn(&gpui::MouseDownEvent, &mut Window, &mut gpui::App) + 'static,
    ) -> AnyElement {
        div()
            .id(id)
            .cursor_pointer()
            .h(sp(24.0))
            .px(sp(8.0))
            .rounded(px(Radii::SM))
            .bg(rgba_color(if active {
                theme.button_bg
            } else {
                theme.editor_bg
            }))
            .hover(move |s| {
                s.bg(rgba_color(if active {
                    theme.button_hover_bg
                } else {
                    theme.list_hover_bg
                }))
            })
            .border_1()
            .border_color(rgba_color(if active {
                theme.border_focus
            } else {
                theme.border_subtle
            }))
            .flex()
            .items_center()
            .text_size(sp(11.0))
            .text_color(rgba_color(if active {
                aexus_design::ColorRgba::from_rgb(0xFFFFFF)
            } else {
                theme.text_secondary
            }))
            .on_mouse_down(MouseButton::Left, on_click)
            .child(label)
            .into_any_element()
    }
}

fn drawer_sec_btn(
    id: &'static str,
    label: &'static str,
    theme: &ThemeTokens,
    on_click: impl Fn(&gpui::MouseDownEvent, &mut Window, &mut gpui::App) + 'static,
) -> AnyElement {
    let sec_bg = if theme.appearance.is_dark() {
        aexus_design::ColorRgba::from_rgb(0x313131)
    } else {
        theme.button_sec_bg
    };
    div()
        .id(id)
        .cursor_pointer()
        .h(sp(26.0))
        .px(sp(9.0))
        .rounded(px(Radii::SM))
        .bg(rgba_color(sec_bg))
        .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
        .border_1()
        .border_color(rgba_color(theme.border_subtle))
        .flex()
        .items_center()
        .text_size(sp(12.0))
        .text_color(rgba_color(theme.text_primary))
        .on_mouse_down(MouseButton::Left, on_click)
        .child(label)
        .into_any_element()
}

fn field_label(text: &'static str, theme: &ThemeTokens) -> AnyElement {
    div()
        .text_size(sp(11.5))
        .font_weight(FontWeight::MEDIUM)
        .text_color(rgba_color(theme.text_secondary))
        .child(text)
        .into_any_element()
}

fn field_block(
    label: &'static str,
    input: Entity<NativeTextInput>,
    error: Option<&str>,
    theme: &ThemeTokens,
) -> AnyElement {
    let err_fg = theme.status_error.ensure_min_contrast(theme.sidebar_bg, 4.5);
    div()
        .flex_1()
        .min_w_0()
        .flex()
        .flex_col()
        .gap(sp(4.0))
        .child(field_label(label, theme))
        .child(input)
        .when_some(error, |el, msg| {
            el.child(
                div()
                    .text_size(sp(11.0))
                    .text_color(rgba_color(err_fg))
                    .child(SharedString::from(msg.to_owned())),
            )
        })
        .into_any_element()
}
