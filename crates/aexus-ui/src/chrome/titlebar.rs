//! Clean 3-zone `38px` zoom-safe VS Code Modern fused Titlebar (VIS-02 fixed).
//!
//! - Height: `38px` (clamped `34px–38px` on macOS so traffic lights stay optically centered at `y=13`).
//! - Every child control enforces `.max_h(px(26.0))` so `80%–150%` zoom never clips vertically.
//! - Left Zone: clean `86px` macOS traffic-light drag inset (zero collisions at any zoom level).
//! - Center Zone (`flex_1`, centered): Back/Forward nav buttons (`22×22px`) immediately left of
//!   VS Code Command Center (`24px`, `6px` radius, `420px` target / `480px` max).
//! - Right Zone: `IDE | ADE` segmented switch +
//!   `1px × 14px` divider + VS Code Layout Controls (`⌘B`, `⌘J`, `⌥⌘B`).

use std::sync::Arc;

use aexus_contract::{PanelId, ThemeKind, WorkbenchMode};
use aexus_design::geometry::{MACOS_TRAFFIC_LIGHT_INSET_PX, TITLEBAR_HEIGHT};
use aexus_design::{ColorRgba, CommandId, Radii, ThemeTokens, shortcut_badge};
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, EventEmitter, FontWeight, MouseButton, MouseDownEvent, SharedString,
    Window, WindowControlArea, div, px,
};

use crate::actions::{
    NavigateBack, NavigateForward, ProjectGoHome, ToggleBottomPanel, ToggleLeftPanel, ToggleMode,
    ToggleRightPanel,
};
use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::chrome::{bounds_probe, effective_zoom};
use crate::event_bridge::spawn_ui_event_listener;
use crate::state::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{
    ICON_ROW_PX, ICON_TOOLBAR_PX, ThemePalette, hsla_color, rgba_color, ui_font,
};

/// Events emitted by [`TitleBarView`] to [`crate::workbench::AexusWorkbench`].
#[derive(Clone, Debug)]
pub enum TitleBarEvent {
    OpenOmniJump,
    TogglePanel(PanelId),
    #[allow(dead_code)]
    ToggleProjectSwitcher,
}

/// Native 3-zone `38px` zoom-safe Titlebar (zero manual hover-state re-renders per VIS-14).
pub struct TitleBarView {
    ctx: Arc<WorkbenchContext>,
    suppress_tooltips: bool,
}

impl EventEmitter<TitleBarEvent> for TitleBarView {}

impl TitleBarView {
    pub fn new(ctx: Arc<WorkbenchContext>, _window: &mut Window, cx: &mut Context<Self>) -> Self {
        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::WorkspaceSelectionChanged
                        | UiRefreshEvent::HostsChanged
                        | UiRefreshEvent::EditorChanged
                        | UiRefreshEvent::ZoomChanged(_)
                )
            },
            |_view, _batch, cx| cx.notify(),
        );
        Self { ctx, suppress_tooltips: false }
    }

    pub fn set_suppress_tooltips(&mut self, suppress: bool, cx: &mut Context<Self>) {
        if self.suppress_tooltips != suppress {
            self.suppress_tooltips = suppress;
            cx.notify();
        }
    }

    #[inline]
    fn tooltips_suppressed(&self) -> bool {
        self.suppress_tooltips || self.ctx.workbench_overlay().is_some()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_nav_button(
        &self,
        id: &'static str,
        icon_path: &'static str,
        enabled: bool,
        tooltip_label: &'static str,
        shortcut: Option<String>,
        theme: ThemeTokens,
        window_active: bool,
        chrome_scale: f32,
        on_click: impl Fn(&mut Window, &mut gpui::App) + 'static,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let fg = if !enabled {
            theme.text_muted.with_alpha(0.38)
        } else if !window_active {
            theme.text_muted
        } else {
            theme.text_primary
        };
        let (hover_bg, active_bg) = (rgba_color(theme.toolbar_hover_bg), rgba_color(theme.toolbar_active_bg));
        let suppress = self.tooltips_suppressed();
        let unit = |logical: f32| px(logical * chrome_scale);
        let mut btn = div()
            .id(id).debug_selector(move || id.to_owned())
            .relative()
            .size(unit(22.0)).max_h(px(26.0)).flex_shrink_0().rounded(px(Radii::SM))
            .flex().items_center().justify_center()
            .when(!suppress, |el| {
                el.tooltip(chrome_tooltip_live(tooltip_label, shortcut, Arc::clone(&self.ctx)))
            })
            .child(bounds_probe(id, &self.ctx.bounds_registry))
            .child(codicon(icon_path, ICON_TOOLBAR_PX, hsla_color(fg)).size(unit(ICON_TOOLBAR_PX)));

        if enabled {
            btn = btn
                .cursor_pointer()
                .hover(move |s| s.bg(hover_bg))
                .active(move |s| s.bg(active_bg))
                .on_mouse_down(MouseButton::Left, cx.listener(move |_, _, window, cx| {
                    cx.stop_propagation();
                    on_click(window, cx);
                }));
        } else {
            btn = btn.on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
        }
        btn.into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_layout_toggle(
        &self,
        selector: &'static str,
        panel: PanelId,
        icon_open: &'static str,
        icon_closed: &'static str,
        is_open: bool,
        tooltip_label: &'static str,
        shortcut: String,
        theme: ThemeTokens,
        window_active: bool,
        chrome_scale: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let fg = if !window_active {
            theme.text_muted
        } else if is_open {
            theme.text_strong
        } else {
            theme.text_primary
        };
        let (hover_bg, active_bg) = (rgba_color(theme.toolbar_hover_bg), rgba_color(theme.toolbar_active_bg));
        let suppress = self.tooltips_suppressed();
        let unit = |logical: f32| px(logical * chrome_scale);
        div()
            .id(selector).debug_selector(move || selector.to_owned())
            .relative().cursor_pointer()
            .size(unit(22.0)).max_h(px(26.0)).flex_shrink_0().rounded(px(Radii::SM))
            .flex().items_center().justify_center()
            .hover(move |s| s.bg(hover_bg)).active(move |s| s.bg(active_bg))
            .when(!suppress, |el| {
                el.tooltip(chrome_tooltip_live(tooltip_label, Some(shortcut), Arc::clone(&self.ctx)))
            })
            .on_mouse_down(MouseButton::Left, cx.listener(move |_, _, window, cx| {
                cx.stop_propagation();
                match panel {
                    PanelId::Left => window.dispatch_action(Box::new(ToggleLeftPanel), cx),
                    PanelId::Bottom => window.dispatch_action(Box::new(ToggleBottomPanel), cx),
                    PanelId::Right => window.dispatch_action(Box::new(ToggleRightPanel), cx),
                }
                cx.emit(TitleBarEvent::TogglePanel(panel));
            }))
            .child(bounds_probe(selector, &self.ctx.bounds_registry))
            .child(codicon(if is_open { icon_open } else { icon_closed }, ICON_TOOLBAR_PX, hsla_color(fg)).size(unit(ICON_TOOLBAR_PX)))
            .into_any_element()
    }
}

impl Render for TitleBarView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let palette = ThemePalette::from_tokens(theme);
        let eff_zoom = effective_zoom(&self.ctx, window);
        // Native titlebar height is capped; cap its content scale as well so controls
        // remain fully visible and clickable even at 300% workbench zoom.
        let chrome_scale = eff_zoom.clamp(0.8, 1.25);
        let unit = |logical: f32| px(logical * chrome_scale);
        let titlebar_h = if cfg!(target_os = "macos") {
            (TITLEBAR_HEIGHT * eff_zoom).clamp(34.0, 38.0)
        } else {
            (TITLEBAR_HEIGHT * eff_zoom).clamp(32.0, 48.0)
        };

        let layout = self.ctx.layout_state();
        let mem = layout.active_memory();
        let mode = layout.mode;
        let is_dark = layout.theme == ThemeKind::Dark;
        let window_active = window.is_window_active();
        let is_mac = cfg!(target_os = "macos");

        let titlebar_bg = if window_active { palette.titlebar_bg() } else { palette.titlebar_inactive_bg() };
        let title_fg = if window_active { theme.text_primary } else { theme.text_muted };

        let current_ws = self.ctx.current_workspace();
        let active_host_id = self.ctx.active_host.read().map(|h| h.clone()).unwrap_or_default();
        let project_label = current_ws.as_ref().map(|w| w.name.clone()).unwrap_or_else(|| "Open Folder".to_owned());

        let remote_ssh_label = (!active_host_id.is_local()).then(|| {
            self.ctx
                .remote_service
                .get_host(&active_host_id)
                .map(|h| if !h.alias.is_empty() { h.alias } else if !h.name.is_empty() { h.name } else { h.hostname })
                .unwrap_or_else(|| active_host_id.0.clone())
        });

        let traffic_inset = if is_mac {
            div().id("titlebar-traffic-inset").w(px(MACOS_TRAFFIC_LIGHT_INSET_PX))
                .min_w(px(MACOS_TRAFFIC_LIGHT_INSET_PX)).h_full().flex_shrink_0()
                .window_control_area(WindowControlArea::Drag)
        } else {
            div().id("titlebar-traffic-inset").w(unit(10.0)).h_full().flex_shrink_0()
                .window_control_area(WindowControlArea::Drag)
        };

        let nav_cluster = div()
            .flex_shrink_0().flex().items_center().gap(unit(2.0))
            .child(self.render_nav_button(
                "titlebar-nav-back", icon::ARROW_LEFT, self.ctx.can_navigate_back(), "Go Back",
                Some(if is_mac { shortcut_badge(CommandId::NavigateBack) } else { "Alt+Left".to_owned() }),
                theme, window_active, chrome_scale, |w, cx| w.dispatch_action(Box::new(NavigateBack), cx), cx,
            ))
            .child(self.render_nav_button(
                "titlebar-nav-forward", icon::ARROW_RIGHT, self.ctx.can_navigate_forward(), "Go Forward",
                Some(if is_mac { shortcut_badge(CommandId::NavigateForward) } else { "Alt+Right".to_owned() }),
                theme, window_active, chrome_scale, |w, cx| w.dispatch_action(Box::new(NavigateForward), cx), cx,
            ));

        let suppress_tips = self.tooltips_suppressed();

        let show_project_home = mode == WorkbenchMode::Ide && self.ctx.focused_workspace_id().is_some();
        if !show_project_home {
            self.ctx.bounds_registry.remove_bounds("titlebar-project-home");
        }
        let left_zone = div()
            .flex_1()
            .h_full()
            .flex()
            .items_center()
            .gap(unit(4.0))
            .child(traffic_inset)
            .when(show_project_home, |el| el.child(self.render_nav_button(
                "titlebar-project-home", icon::HOME, true, "Show All Projects", None,
                theme, window_active, chrome_scale, |w, cx| w.dispatch_action(Box::new(ProjectGoHome), cx), cx,
            )))
            // Only blank space is a native drag region; interactive descendants must
            // never be classified as Windows HTCAPTION hit targets.
            .child(div().flex_1().h_full().window_control_area(WindowControlArea::Drag));

        // Center Zone: Back/Forward nav cluster + VS Code Command Center (`22px`, `6px` radius)
        let quick_open_kbd = shortcut_badge(CommandId::QuickOpen);
        let win_w = f32::from(window.bounds().size.width);
        let avail_center = if win_w > 1.0 { (win_w - 280.0).max(140.0) } else { 420.0 };
        let cmd_w = if win_w > 1.0 {
            (win_w * 0.38).clamp(260.0, 520.0).min(avail_center)
        } else {
            400.0
        };
        let cmd_bg = if is_dark {
            ColorRgba::from_rgba(255, 255, 255, 13)
        } else {
            ColorRgba::from_rgba(0, 0, 0, 10)
        };
        let cmd_hover_bg = if is_dark {
            ColorRgba::from_rgba(255, 255, 255, 23)
        } else {
            ColorRgba::from_rgba(0, 0, 0, 18)
        };
        let cmd_border = if is_dark {
            ColorRgba::from_rgba(204, 204, 204, 51)
        } else {
            ColorRgba::from_rgba(0, 0, 0, 31)
        };
        let command_hint = if current_ws.is_some() {
            match mode {
                WorkbenchMode::Ide => project_label,
                WorkbenchMode::Ade => format!("{project_label} — Search projects, sessions"),
            }
        } else {
            "Search files, sessions, commands".to_owned()
        };
        let mut cmd_inner = div()
            .min_w_0().flex_1().flex().items_center().justify_center().gap(unit(6.0)).overflow_hidden()
            .child(codicon(icon::SEARCH, ICON_ROW_PX, hsla_color(theme.text_muted)).size(unit(ICON_ROW_PX)));
        if let Some(ssh_host) = remote_ssh_label {
            cmd_inner = cmd_inner.child(
                div().min_w_0().max_w(unit(120.0)).flex_shrink().px(unit(4.0)).py(px(0.5)).rounded(px(Radii::XS))
                    .bg(rgba_color(theme.border_focus.with_alpha(if is_dark { 0.22 } else { 0.12 })))
                    .border_1().border_color(rgba_color(theme.border_focus.with_alpha(0.5)))
                    .text_size(unit(10.0)).font_weight(FontWeight::MEDIUM)
                    .text_color(rgba_color(if is_dark { ColorRgba::from_rgb(0xFFFFFF) } else { theme.border_focus }))
                    .child(div().min_w_0().truncate().child(SharedString::from(format!("SSH: {ssh_host}")))),
            );
        }
        cmd_inner = cmd_inner.child(
            div().min_w_0().truncate().text_size(unit(12.0))
                .text_color(rgba_color(title_fg)).child(SharedString::from(command_hint)),
        );

        let command_center = div()
            .id("titlebar-command-center").debug_selector(|| "titlebar-command-center".to_owned())
            .relative().cursor_pointer().w(px(cmd_w)).max_w(unit(520.0)).min_w(unit(96.0))
            .h(unit(22.0)).max_h(px(26.0)).px(unit(8.0)).rounded(px(6.0))
            .bg(rgba_color(cmd_bg)).border_1().border_color(rgba_color(cmd_border))
            .hover(move |s| s.bg(rgba_color(cmd_hover_bg)))
            .active(move |s| s.bg(rgba_color(theme.toolbar_active_bg)))
            .flex().items_center().justify_center().gap(unit(6.0))
            .when(!suppress_tips, |el| {
                el.tooltip(chrome_tooltip_live(
                    "Quick Open / Command Center",
                    Some(quick_open_kbd),
                    Arc::clone(&self.ctx),
                ))
            })
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                cx.stop_propagation();
                this.suppress_tooltips = true;
                cx.notify();
                cx.emit(TitleBarEvent::OpenOmniJump);
            }))
            .child(bounds_probe("titlebar-command-center", &self.ctx.bounds_registry))
            .child(cmd_inner);

        let center_zone = div()
            .flex_shrink().min_w_0().h_full().px(unit(6.0)).flex().items_center().justify_center().gap(unit(6.0))
            .child(nav_cluster)
            .child(command_center);

        // Right Zone: flat native `IDE | ADE` segmented switch + divider + 3 Layout Controls
        let mode_shortcut = shortcut_badge(CommandId::ToggleWorkbenchMode);
        let (is_ide, is_ade) = (mode == WorkbenchMode::Ide, mode == WorkbenchMode::Ade);
        let seg_active_bg = if is_dark {
            ColorRgba::from_rgba(255, 255, 255, 26)
        } else {
            ColorRgba::from_rgba(0, 0, 0, 20)
        };
        let seg_active_fg = if window_active { theme.text_strong } else { theme.text_muted };

        let ide_seg = div()
            .id("titlebar-mode-ide").debug_selector(|| "titlebar-mode-ide".to_owned())
            .relative().h_full().px(unit(7.0)).rounded(px(Radii::SM))
            .when(!is_ide, |el| el.cursor_pointer().active(move |s| s.bg(rgba_color(theme.toolbar_active_bg))))
            .bg(if is_ide { rgba_color(seg_active_bg) } else { gpui::rgba(0x0000_0000) })
            .hover(move |s| if is_ide { s } else { s.bg(rgba_color(theme.toolbar_hover_bg)).text_color(palette.text_strong()) })
            .flex().items_center().justify_center().text_size(unit(11.5))
            .font_weight(if is_ide { FontWeight::MEDIUM } else { FontWeight::NORMAL })
            .text_color(if is_ide { rgba_color(seg_active_fg) } else { palette.text_muted() })
            .when(!suppress_tips, |el| {
                el.tooltip(chrome_tooltip_live(
                    "IDE Mode — Code Editor & Explorer",
                    Some(mode_shortcut.clone()),
                    Arc::clone(&self.ctx),
                ))
            })
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| {
                cx.stop_propagation();
                if this.ctx.mode() != WorkbenchMode::Ide {
                    window.dispatch_action(Box::new(ToggleMode), cx);
                }
            }))
            .child(bounds_probe("titlebar-mode-ide", &self.ctx.bounds_registry))
            .child("IDE");

        let ade_seg = div()
            .id("titlebar-mode-ade").debug_selector(|| "titlebar-mode-ade".to_owned())
            .relative().h_full().px(unit(7.0)).rounded(px(Radii::SM))
            .when(!is_ade, |el| el.cursor_pointer().active(move |s| s.bg(rgba_color(theme.toolbar_active_bg))))
            .bg(if is_ade { rgba_color(seg_active_bg) } else { gpui::rgba(0x0000_0000) })
            .hover(move |s| if is_ade { s } else { s.bg(rgba_color(theme.toolbar_hover_bg)).text_color(palette.text_strong()) })
            .flex().items_center().justify_center().text_size(unit(11.5))
            .font_weight(if is_ade { FontWeight::MEDIUM } else { FontWeight::NORMAL })
            .text_color(if is_ade { rgba_color(seg_active_fg) } else { palette.text_muted() })
            .when(!suppress_tips, |el| {
                el.tooltip(chrome_tooltip_live(
                    "ADE Mode — Multi-Agent Workspace & Active Sessions",
                    Some(mode_shortcut),
                    Arc::clone(&self.ctx),
                ))
            })
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| {
                cx.stop_propagation();
                if this.ctx.mode() != WorkbenchMode::Ade {
                    window.dispatch_action(Box::new(ToggleMode), cx);
                }
            }))
            .child(bounds_probe("titlebar-mode-ade", &self.ctx.bounds_registry))
            .child("ADE");

        let mode_switch = div()
            .id("titlebar-mode-switch").h(unit(22.0)).max_h(px(26.0)).flex_shrink_0()
            .flex().items_center().gap(px(2.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(ide_seg).child(ade_seg);

        let right_zone = div()
            .flex_1().h_full().pr(unit(10.0)).flex().items_center().justify_end().gap(unit(6.0))
            .child(div().flex_1().h_full().window_control_area(WindowControlArea::Drag))
            .child(mode_switch)
            .child(div().w(px(1.0)).h(px(14.0)).flex_shrink_0().bg(palette.border_subtle()))
            .child(
                div().flex().items_center().gap(unit(2.0))
                    .child(self.render_layout_toggle(
                        "titlebar-toggle-left", PanelId::Left, icon::LAYOUT_SIDEBAR_LEFT,
                        icon::LAYOUT_SIDEBAR_LEFT_OFF, mem.left_open, "Toggle Primary Side Bar",
                        shortcut_badge(CommandId::ToggleLeftSidebar), theme, window_active, chrome_scale, cx,
                    ))
                    .child(self.render_layout_toggle(
                        "titlebar-toggle-bottom", PanelId::Bottom, icon::LAYOUT_PANEL,
                        icon::LAYOUT_PANEL_OFF, mem.bottom_open, "Toggle Panel",
                        shortcut_badge(CommandId::ToggleBottomPanel), theme, window_active, chrome_scale, cx,
                    ))
                    .child(self.render_layout_toggle(
                        "titlebar-toggle-right", PanelId::Right, icon::LAYOUT_SIDEBAR_RIGHT,
                        icon::LAYOUT_SIDEBAR_RIGHT_OFF, mem.right_open, "Toggle Secondary Side Bar",
                        shortcut_badge(CommandId::ToggleRightPanel), theme, window_active, chrome_scale, cx,
                    )),
            );

        div()
            .id("titlebar-root").debug_selector(|| "titlebar-root".to_owned())
            .relative().font(ui_font()).w_full().h(px(titlebar_h)).flex_shrink_0().overflow_hidden()
            .bg(titlebar_bg).border_b_1().border_color(palette.border_subtle())
            .flex().items_center().justify_between()
            .on_mouse_down(MouseButton::Left, cx.listener(|_, ev: &MouseDownEvent, window, _| {
                if ev.click_count >= 2 {
                    window.zoom_window();
                }
            }))
            .child(bounds_probe("titlebar-root", &self.ctx.bounds_registry))
            .child(left_zone).child(center_zone).child(right_zone)
    }
}
