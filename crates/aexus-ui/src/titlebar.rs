//! 35px VS Code Modern + `legacy-electron-v1.1.0` fused TitleBar.
//!
//! Layout:
//! - Left: `76px` clear inset for native macOS traffic lights (zero brand text).
//! - Center (exact legacy order):
//!   1. Compact `IDE | ADE` segmented pill (`24px` tall, `rounded-full`)
//!   2. Compact `24×22px` Light/Dark Theme toggle icon pill (`SUN` / `MOON` SVG)
//!   3. Compact `26×22px` Cloud Hosts Studio icon pill (`CLOUD` SVG)
//!   4. VS Code Command Center (`22px` tall, `360px` flex-shrink, centered `SEARCH` SVG + workspace name)
//! - Right: ONLY the 3 crisp VS Code Layout Control icon buttons (`22×22px` hit area, `16×16` Codicon SVG,
//!   borderless, subtle hover only).

use aexus_contract::{CenterViewKind, PanelId, ThemeKind, WorkbenchMode};
use aexus_design::geometry::{MACOS_TRAFFIC_LIGHT_INSET_PX, TITLEBAR_HEIGHT_PX};
use aexus_design::{ColorRgba, Radii};
use gpui::prelude::*;
use gpui::{Context, EventEmitter, MouseButton, SharedString, Window, div, px};

use crate::assets::{codicon, icon};
use crate::context::WorkbenchContext;
use crate::theme::{hsla_color, rgba_color, ui_font};

#[derive(Clone, Debug)]
pub enum TitleBarEvent {
    OpenOmniJump,
    TogglePanel(PanelId),
}

pub struct TitleBarView {
    ctx: WorkbenchContext,
}

impl EventEmitter<TitleBarEvent> for TitleBarView {}

impl TitleBarView {
    pub fn new(ctx: WorkbenchContext, _cx: &mut Context<Self>) -> Self {
        Self { ctx }
    }
}

impl Render for TitleBarView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let layout = self
            .ctx
            .layout
            .read()
            .map(|l| l.clone())
            .unwrap_or_default();
        let mem = layout.active_memory().clone();
        let mode = layout.mode;
        let is_dark = layout.theme == ThemeKind::Dark;
        let ws_name = self
            .ctx
            .current_workspace()
            .map(|w| w.name)
            .unwrap_or_else(|| "No Workspace".to_owned());
        let window_width: f32 = window.bounds().size.width.into();

        let left_inset = if cfg!(target_os = "macos") {
            MACOS_TRAFFIC_LIGHT_INSET_PX
        } else {
            12.0
        };

        let is_cloud_active = matches!(mem.active_center_view, CenterViewKind::CloudHosts);

        let pill_track_bg = if is_dark {
            ColorRgba::from_rgb(0x141414)
        } else {
            ColorRgba::from_rgb(0xEFEFEF)
        };
        let active_seg_bg = if is_dark {
            ColorRgba::from_rgb(0x2A2A2A)
        } else {
            ColorRgba::from_rgb(0xFFFFFF)
        };
        let active_seg_border = if is_dark {
            ColorRgba::from_rgb(0x3C3C3C)
        } else {
            ColorRgba::from_rgb(0xD4D4D4)
        };
        let ade_active_fg = if is_dark {
            ColorRgba::from_rgb(0x38BDF8)
        } else {
            ColorRgba::from_rgb(0x005FB8)
        };

        // Left zone: clear inset for macOS traffic lights only (NO text label)
        let left_zone = div().w(px(left_inset)).h_full().flex_shrink_0();

        // 1. Compact IDE | ADE segmented pill
        let mode_pill = div()
            .id("mode-segmented-pill")
            .h(px(24.0))
            .p(px(2.0))
            .flex()
            .items_center()
            .flex_shrink_0()
            .rounded(px(Radii::PILL))
            .bg(rgba_color(pill_track_bg))
            .border_1()
            .border_color(rgba_color(theme.command_center_border))
            .child(
                div()
                    .id("mode-btn-ide")
                    .cursor_pointer()
                    .h(px(20.0))
                    .min_w(px(44.0))
                    .px(px(12.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(Radii::PILL))
                    .text_size(px(11.0))
                    .font_weight(if mode == WorkbenchMode::Ide {
                        gpui::FontWeight::SEMIBOLD
                    } else {
                        gpui::FontWeight::NORMAL
                    })
                    .bg(if mode == WorkbenchMode::Ide {
                        rgba_color(active_seg_bg)
                    } else {
                        gpui::rgba(0x0000_0000)
                    })
                    .border_1()
                    .border_color(if mode == WorkbenchMode::Ide {
                        rgba_color(active_seg_border)
                    } else {
                        gpui::rgba(0x0000_0000)
                    })
                    .text_color(if mode == WorkbenchMode::Ide {
                        rgba_color(theme.text_primary)
                    } else {
                        rgba_color(theme.text_muted)
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.ctx.set_mode(WorkbenchMode::Ide);
                            cx.notify();
                        }),
                    )
                    .child("IDE"),
            )
            .child(
                div()
                    .id("mode-btn-ade")
                    .cursor_pointer()
                    .h(px(20.0))
                    .min_w(px(44.0))
                    .px(px(12.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(px(Radii::PILL))
                    .text_size(px(11.0))
                    .font_weight(if mode == WorkbenchMode::Ade {
                        gpui::FontWeight::SEMIBOLD
                    } else {
                        gpui::FontWeight::NORMAL
                    })
                    .bg(if mode == WorkbenchMode::Ade {
                        rgba_color(active_seg_bg)
                    } else {
                        gpui::rgba(0x0000_0000)
                    })
                    .border_1()
                    .border_color(if mode == WorkbenchMode::Ade {
                        rgba_color(active_seg_border)
                    } else {
                        gpui::rgba(0x0000_0000)
                    })
                    .text_color(if mode == WorkbenchMode::Ade {
                        rgba_color(ade_active_fg)
                    } else {
                        rgba_color(theme.text_muted)
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.ctx.set_mode(WorkbenchMode::Ade);
                            cx.notify();
                        }),
                    )
                    .child("ADE"),
            );

        // 2. Compact 24×22px Light/Dark Theme toggle icon pill
        let theme_pill = div()
            .id("titlebar-theme-toggle")
            .cursor_pointer()
            .w(px(24.0))
            .h(px(22.0))
            .ml(px(6.0))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(Radii::PILL))
            .bg(rgba_color(theme.theme_pill_bg))
            .border_1()
            .border_color(rgba_color(theme.theme_pill_border))
            .hover(|s| s.bg(rgba_color(theme.theme_pill_border)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, _window, cx| {
                    this.ctx.toggle_theme();
                    cx.notify();
                }),
            )
            .child(codicon(
                if is_dark { icon::SUN } else { icon::MOON },
                13.0,
                hsla_color(theme.theme_pill_fg),
            ));

        // 3. Compact 26×22px Cloud Hosts Studio icon pill (icon only — NO text count)
        let cloud_pill = div()
            .id("titlebar-cloud-hosts-btn")
            .cursor_pointer()
            .w(px(26.0))
            .h(px(22.0))
            .ml(px(6.0))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(Radii::PILL))
            .bg(if is_cloud_active {
                rgba_color(theme.cloud_pill_border)
            } else {
                rgba_color(theme.cloud_pill_bg)
            })
            .border_1()
            .border_color(rgba_color(theme.cloud_pill_border))
            .hover(|s| s.bg(rgba_color(theme.cloud_pill_border)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, _window, cx| {
                    this.ctx.open_cloud_hosts_tab();
                    cx.notify();
                }),
            )
            .child(codicon(icon::CLOUD, 15.0, hsla_color(theme.cloud_pill_fg)));

        // 4. VS Code Command Center search box (22px tall, 360px flex-shrink, NO shortcut badge)
        let command_center = div()
            .id("titlebar-omnijump-pill")
            .cursor_pointer()
            .h(px(22.0))
            .w(px(360.0))
            .min_w(px(180.0))
            .max_w(px(600.0))
            .flex_shrink()
            .mx(px(6.0))
            .px(px(10.0))
            .rounded(px(6.0))
            .bg(rgba_color(theme.command_center_bg))
            .border_1()
            .border_color(rgba_color(theme.command_center_border))
            .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
            .flex()
            .items_center()
            .justify_center()
            .gap(px(6.0))
            .overflow_hidden()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|_this, _ev, _window, cx| {
                    cx.emit(TitleBarEvent::OpenOmniJump);
                }),
            )
            .child(codicon(icon::SEARCH, 14.0, hsla_color(theme.text_muted)))
            .child(
                div()
                    .min_w_0()
                    .text_size(px(12.0))
                    .text_color(rgba_color(theme.text_primary))
                    .overflow_hidden()
                    .child(SharedString::from(ws_name)),
            );

        // Center zone (exact legacy order)
        let center_zone = div()
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .justify_center()
            .overflow_hidden()
            .child(mode_pill)
            .child(theme_pill)
            .child(cloud_pill)
            .child(command_center);

        // Right zone: ONLY the 3 crisp VS Code Layout Control icon buttons
        let right_zone = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(2.0))
            .pr(px(8.0))
            .child(self.layout_control_btn(
                "toggle-panel-left",
                if mem.left_open {
                    icon::LAYOUT_SIDEBAR_LEFT
                } else {
                    icon::LAYOUT_SIDEBAR_LEFT_OFF
                },
                PanelId::Left,
                window_width,
                cx,
            ))
            .child(self.layout_control_btn(
                "toggle-panel-bottom",
                if mem.bottom_open {
                    icon::LAYOUT_PANEL
                } else {
                    icon::LAYOUT_PANEL_OFF
                },
                PanelId::Bottom,
                window_width,
                cx,
            ))
            .child(self.layout_control_btn(
                "toggle-panel-right",
                if mem.right_open {
                    icon::LAYOUT_SIDEBAR_RIGHT
                } else {
                    icon::LAYOUT_SIDEBAR_RIGHT_OFF
                },
                PanelId::Right,
                window_width,
                cx,
            ));

        div()
            .id("aexus-titlebar")
            .font(ui_font())
            .w_full()
            .h(px(TITLEBAR_HEIGHT_PX))
            .flex_shrink_0()
            .overflow_hidden()
            .flex()
            .items_center()
            .justify_between()
            .bg(rgba_color(theme.titlebar_bg))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .child(left_zone)
            .child(center_zone)
            .child(right_zone)
    }
}

impl TitleBarView {
    fn layout_control_btn(
        &self,
        id: &'static str,
        icon_path: &'static str,
        panel: PanelId,
        window_width: f32,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let theme = self.ctx.theme();
        div()
            .id(id)
            .cursor_pointer()
            .w(px(22.0))
            .h(px(22.0))
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(4.0))
            .hover(|s| s.bg(rgba_color(theme.command_center_hover_bg)))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, _window, cx| {
                    this.ctx.toggle_panel(panel, window_width);
                    cx.emit(TitleBarEvent::TogglePanel(panel));
                    cx.notify();
                }),
            )
            .child(codicon(icon_path, 16.0, hsla_color(theme.text_primary)))
    }
}
