//! 38px fused macOS/cross-platform TitleBar.
//!
//! Layout:
//! - Left: macOS traffic-light safe inset (`78px`), subtle `Aexus Code` brand mark,
//!   `IDE | ADE` segmented pill (`⌥⌘A`), and Cloud Hosts quick button with live host count pill.
//! - Center: clickable OmniJump search pill (`⌥⌘J` / `⌘P`) displaying the active workspace name.
//! - Right: ONLY 3 independent panel collapse toggles (`Left ⌘B`, `Bottom ⌘J`, `Right ⌥⌘B`)
//!   with clear active state + Dark/Light 1-click theme toggle pill. Zero VS Code clutter.

use aexus_contract::{CenterViewKind, PanelId, ThemeKind, WorkbenchMode};
use aexus_design::{MACOS_TRAFFIC_LIGHT_INSET_PX, Radii, TITLEBAR_HEIGHT_PX, TypeScale};
use gpui::prelude::*;
use gpui::{
    Context, EventEmitter, MouseButton, SharedString, Window, div, px,
};

use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{rgba_color, ui_font};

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
        let host_count = self.ctx.remote.list_hosts().len();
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

        // Left zone: brand + IDE|ADE segmented pill + Cloud Hosts pill
        let left_zone = div()
            .flex()
            .items_center()
            .gap(px(8.0))
            .pl(px(left_inset))
            .child(
                div()
                    .text_size(px(TypeScale::TEXT_SM))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(rgba_color(theme.text_strong))
                    .child("Aexus Code"),
            )
            // IDE | ADE segmented pill
            .child(
                div()
                    .id("mode-segmented-pill")
                    .flex()
                    .items_center()
                    .p(px(2.0))
                    .rounded(px(Radii::PILL))
                    .bg(rgba_color(theme.surface_sunken))
                    .border_1()
                    .border_color(rgba_color(theme.border_hairline))
                    .child(
                        div()
                            .id("mode-btn-ide")
                            .cursor_pointer()
                            .px(px(10.0))
                            .h(px(20.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(Radii::PILL))
                            .text_size(px(TypeScale::TEXT_XS))
                            .font_weight(if mode == WorkbenchMode::Ide {
                                gpui::FontWeight::SEMIBOLD
                            } else {
                                gpui::FontWeight::MEDIUM
                            })
                            .bg(if mode == WorkbenchMode::Ide {
                                rgba_color(theme.surface_2)
                            } else {
                                gpui::rgba(0x0000_0000)
                            })
                            .text_color(if mode == WorkbenchMode::Ide {
                                rgba_color(theme.text_strong)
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
                            .px(px(10.0))
                            .h(px(20.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(Radii::PILL))
                            .text_size(px(TypeScale::TEXT_XS))
                            .font_weight(if mode == WorkbenchMode::Ade {
                                gpui::FontWeight::SEMIBOLD
                            } else {
                                gpui::FontWeight::MEDIUM
                            })
                            .bg(if mode == WorkbenchMode::Ade {
                                rgba_color(theme.surface_2)
                            } else {
                                gpui::rgba(0x0000_0000)
                            })
                            .text_color(if mode == WorkbenchMode::Ade {
                                rgba_color(theme.accent)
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
                    ),
            )
            // Cloud Hosts quick button with live host count pill
            .child(
                div()
                    .id("titlebar-cloud-hosts-btn")
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .gap(px(5.0))
                    .h(px(22.0))
                    .px(px(8.0))
                    .rounded(px(Radii::PILL))
                    .bg(if is_cloud_active {
                        rgba_color(theme.cloud_pill_border)
                    } else {
                        rgba_color(theme.cloud_pill_bg)
                    })
                    .border_1()
                    .border_color(rgba_color(theme.cloud_pill_border))
                    .text_size(px(TypeScale::TEXT_XS))
                    .text_color(rgba_color(theme.cloud_pill_fg))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.ctx.set_center_view(CenterViewKind::CloudHosts);
                            this.ctx.notify_ui(UiRefreshEvent::OpenCloudHostsView);
                            cx.notify();
                        }),
                    )
                    .child("Cloud")
                    .child(
                        div()
                            .px(px(5.0))
                            .rounded(px(Radii::PILL))
                            .bg(rgba_color(theme.surface_sunken))
                            .text_size(px(TypeScale::TEXT_2XS))
                            .text_color(rgba_color(theme.cloud_pill_fg))
                            .child(SharedString::from(host_count.to_string())),
                    ),
            );

        // Center zone: clickable OmniJump search pill
        let center_zone = div()
            .flex_1()
            .flex()
            .items_center()
            .justify_center()
            .px(px(12.0))
            .child(
                div()
                    .id("titlebar-omnijump-pill")
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(12.0))
                    .min_w(px(220.0))
                    .max_w(px(420.0))
                    .h(px(24.0))
                    .px(px(10.0))
                    .rounded(px(Radii::MD))
                    .bg(rgba_color(theme.surface_sunken))
                    .border_1()
                    .border_color(rgba_color(theme.border_hairline))
                    .hover(|s| s.border_color(rgba_color(theme.border_active)))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|_this, _ev, _window, cx| {
                            cx.emit(TitleBarEvent::OpenOmniJump);
                        }),
                    )
                    .child(
                        div()
                            .text_size(px(TypeScale::TEXT_XS))
                            .text_color(rgba_color(theme.text_primary))
                            .overflow_hidden()
                            .child(SharedString::from(format!("⌕  {ws_name}"))),
                    )
                    .child(
                        div()
                            .text_size(px(TypeScale::TEXT_2XS))
                            .text_color(rgba_color(theme.text_muted))
                            .child("⌥⌘J"),
                    ),
            );

        // Right zone: ONLY 3 independent panel toggles + Dark/Light theme toggle
        let right_zone = div()
            .flex()
            .items_center()
            .gap(px(5.0))
            .pr(px(10.0))
            .child(self.panel_toggle_btn(
                "toggle-panel-left",
                "L",
                "⌘B",
                mem.left_open,
                PanelId::Left,
                window_width,
                cx,
            ))
            .child(self.panel_toggle_btn(
                "toggle-panel-bottom",
                "B",
                "⌘J",
                mem.bottom_open,
                PanelId::Bottom,
                window_width,
                cx,
            ))
            .child(self.panel_toggle_btn(
                "toggle-panel-right",
                "R",
                "⌥⌘B",
                mem.right_open,
                PanelId::Right,
                window_width,
                cx,
            ))
            .child(
                div()
                    .w(px(1.0))
                    .h(px(14.0))
                    .mx(px(2.0))
                    .bg(rgba_color(theme.border_hairline)),
            )
            .child(
                div()
                    .id("titlebar-theme-toggle")
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .justify_center()
                    .h(px(22.0))
                    .px(px(8.0))
                    .rounded(px(Radii::PILL))
                    .bg(rgba_color(theme.theme_pill_bg))
                    .border_1()
                    .border_color(rgba_color(theme.theme_pill_border))
                    .text_size(px(TypeScale::TEXT_XS))
                    .text_color(rgba_color(theme.theme_pill_fg))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _window, cx| {
                            this.ctx.toggle_theme();
                            cx.notify();
                        }),
                    )
                    .child(if is_dark { "☀ Light" } else { "☾ Dark" }),
            );

        div()
            .id("aexus-titlebar")
            .font(ui_font())
            .w_full()
            .h(px(TITLEBAR_HEIGHT_PX))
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
    #[allow(clippy::too_many_arguments)]
    fn panel_toggle_btn(
        &self,
        id: &'static str,
        label: &'static str,
        hint: &'static str,
        active: bool,
        panel: PanelId,
        window_width: f32,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let theme = self.ctx.theme();
        div()
            .id(id)
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(px(3.0))
            .h(px(22.0))
            .px(px(7.0))
            .rounded(px(Radii::SM))
            .bg(if active {
                rgba_color(theme.surface_2)
            } else {
                rgba_color(theme.surface_sunken)
            })
            .border_1()
            .border_color(if active {
                rgba_color(theme.accent)
            } else {
                rgba_color(theme.border_hairline)
            })
            .text_size(px(TypeScale::TEXT_2XS))
            .text_color(if active {
                rgba_color(theme.text_strong)
            } else {
                rgba_color(theme.text_muted)
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, _window, cx| {
                    this.ctx.toggle_panel(panel, window_width);
                    cx.emit(TitleBarEvent::TogglePanel(panel));
                    cx.notify();
                }),
            )
            .child(label)
            .child(
                div()
                    .text_color(rgba_color(theme.text_muted))
                    .child(hint),
            )
    }
}
