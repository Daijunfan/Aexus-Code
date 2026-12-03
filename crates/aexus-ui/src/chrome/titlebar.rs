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

use aexus_contract::{ActiveSessionActivity, CenterViewKind, PanelId, ThemeKind, WorkbenchMode};
use aexus_design::geometry::{MACOS_TRAFFIC_LIGHT_INSET_PX, TITLEBAR_HEIGHT};
use aexus_design::{CommandId, Radii, ThemeTokens, shortcut_badge};
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, EventEmitter, FontWeight, MouseButton, MouseDownEvent, SharedString,
    Window, WindowControlArea, div, px,
};

use crate::actions::{
    FocusActiveSessions, NavigateBack, NavigateForward, OpenCloudHosts, ProjectGoHome,
    ToggleBottomPanel, ToggleLeftPanel, ToggleMode, ToggleRightPanel, ToggleTheme,
};
use crate::assets::{chrome_tooltip_live, codicon, color_svg_icon, icon, os_icon_path};
use crate::chrome::{bounds_probe, effective_zoom};
use crate::components::status_dot;
use crate::event_bridge::spawn_ui_event_listener;
use crate::state::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{
    ICON_BADGE_PX, ICON_ROW_PX, ICON_TOOLBAR_PX, ThemePalette, hsla_color, rgba_color, ui_font,
};

/// Events emitted by [`TitleBarView`] to [`crate::workbench::AexusWorkbench`].
#[derive(Clone, Debug)]
pub enum TitleBarEvent {
    OpenOmniJump,
    TogglePanel(PanelId),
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
                        | UiRefreshEvent::ActiveSessionsChanged
                        | UiRefreshEvent::SessionChanged
                        | UiRefreshEvent::AgentPtyChanged(_)
                        | UiRefreshEvent::SessionLifecycleChanged { .. }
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
        let unit_int = |logical: f32| px((logical * chrome_scale).round());
        let mut btn = div()
            .id(id).debug_selector(move || id.to_owned())
            .relative()
            .size(unit_int(22.0)).max_h(px(26.0)).flex_shrink_0().rounded(px(Radii::SM))
            .flex().items_center().justify_center()
            .when(!suppress, |el| {
                el.tooltip(chrome_tooltip_live(tooltip_label, shortcut, Arc::clone(&self.ctx)))
            })
            .child(bounds_probe(id, &self.ctx.bounds_registry))
            .child(codicon(icon_path, ICON_TOOLBAR_PX, hsla_color(fg)).size(unit_int(ICON_TOOLBAR_PX)));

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
        let unit_int = |logical: f32| px((logical * chrome_scale).round());
        div()
            .id(selector).debug_selector(move || selector.to_owned())
            .relative().cursor_pointer()
            .size(unit_int(22.0)).max_h(px(26.0)).flex_shrink_0().rounded(px(Radii::SM))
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
            .child(codicon(if is_open { icon_open } else { icon_closed }, ICON_TOOLBAR_PX, hsla_color(fg)).size(unit_int(ICON_TOOLBAR_PX)))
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
        let unit = |logical: f32| px(((logical * chrome_scale) * 2.0).round() / 2.0);
        let unit_int = |logical: f32| px((logical * chrome_scale).round());
        let titlebar_h = if cfg!(target_os = "macos") {
            (TITLEBAR_HEIGHT * eff_zoom).clamp(34.0, 38.0).round()
        } else {
            (TITLEBAR_HEIGHT * eff_zoom).clamp(32.0, 48.0).round()
        };

        let layout = self.ctx.layout_state();
        let mem = layout.active_memory();
        let mode = layout.mode;
        let is_dark = layout.theme == ThemeKind::Dark;
        let window_active = window.is_window_active();
        let is_mac = cfg!(target_os = "macos");

        let titlebar_raw_bg = if window_active { theme.titlebar_bg } else { theme.titlebar_inactive_bg };
        let titlebar_bg = rgba_color(titlebar_raw_bg);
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
        let win_w = f32::from(window.bounds().size.width);

        let active_sessions = self.ctx.list_active_sessions();
        let live_sessions: Vec<_> = active_sessions
            .iter()
            .filter(|s| s.activity != ActiveSessionActivity::Exited)
            .collect();
        let live_count = live_sessions.len();
        let running_count = live_sessions
            .iter()
            .filter(|s| {
                matches!(
                    s.activity,
                    ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming
                )
            })
            .count();
        let waiting_count = live_sessions
            .iter()
            .filter(|s| s.activity == ActiveSessionActivity::NeedsAttention)
            .count();
        let show_active_badge = mode == WorkbenchMode::Ade || live_count > 0;
        if !show_active_badge {
            self.ctx
                .bounds_registry
                .remove_bounds("titlebar-active-sessions");
        }

        let show_project_home = mode == WorkbenchMode::Ide && self.ctx.focused_workspace_id().is_some();
        if !show_project_home {
            self.ctx.bounds_registry.remove_bounds("titlebar-project-home");
        }
        let has_workspaces = !self.ctx.workspaces().is_empty();
        let show_project_switcher = has_workspaces && (win_w <= 1.0 || win_w >= 820.0);
        if !show_project_switcher {
            self.ctx
                .bounds_registry
                .remove_bounds("titlebar-project-switcher");
        }
        let project_switcher_btn = show_project_switcher.then(|| {
            let ws_os = current_ws
                .as_ref()
                .map(|w| self.ctx.resolve_os_icon_for_host(&w.root.host));
            let sw_lbl = current_ws
                .as_ref()
                .map(|w| w.name.clone())
                .unwrap_or_else(|| "Projects".to_owned());
            let (hov_bg, act_bg) = (
                rgba_color(theme.toolbar_hover_bg),
                rgba_color(theme.toolbar_active_bg),
            );
            div()
                .id("titlebar-project-switcher")
                .debug_selector(|| "titlebar-project-switcher".to_owned())
                .relative()
                .cursor_pointer()
                .h(unit_int(22.0))
                .max_h(px(26.0))
                .max_w(unit_int(136.0))
                .px(unit_int(6.0))
                .rounded(px(Radii::SM))
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(unit_int(5.0))
                .hover(move |s| s.bg(hov_bg))
                .active(move |s| s.bg(act_bg))
                .when(!suppress_tips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        "Switch Workspace Project",
                        None,
                        Arc::clone(&self.ctx),
                    ))
                })
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _, _, cx| {
                        cx.stop_propagation();
                        this.suppress_tooltips = true;
                        cx.notify();
                        cx.emit(TitleBarEvent::ToggleProjectSwitcher);
                    }),
                )
                .child(bounds_probe(
                    "titlebar-project-switcher",
                    &self.ctx.bounds_registry,
                ))
                .when_some(ws_os, |el, os_kind| {
                    el.child(color_svg_icon(os_icon_path(os_kind, is_dark), ICON_BADGE_PX))
                })
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .text_size(unit_int(12.0))
                        .text_color(rgba_color(title_fg))
                        .child(SharedString::from(sw_lbl)),
                )
                .child(
                    codicon(
                        icon::CHEVRON_DOWN,
                        ICON_BADGE_PX,
                        hsla_color(theme.text_muted),
                    )
                    .size(unit_int(ICON_BADGE_PX)),
                )
                .into_any_element()
        });

        let min_left_px = if is_mac {
            MACOS_TRAFFIC_LIGHT_INSET_PX + 6.0
        } else {
            (14.0 * chrome_scale).round()
        };
        let left_zone = div()
            .flex_1()
            .min_w(px(min_left_px))
            .h_full()
            .flex()
            .items_center()
            .gap(unit_int(4.0))
            .child(traffic_inset)
            .when(show_project_home, |el| el.child(self.render_nav_button(
                "titlebar-project-home", icon::HOME, true, "Show All Projects", None,
                theme, window_active, chrome_scale, |w, cx| w.dispatch_action(Box::new(ProjectGoHome), cx), cx,
            )))
            .when_some(project_switcher_btn, |el, sw| el.child(sw))
            // Only blank space is a native drag region; interactive descendants must
            // never be classified as Windows HTCAPTION hit targets.
            .child(div().flex_1().h_full().window_control_area(WindowControlArea::Drag));

        let show_cloud_pill = win_w <= 1.0 || win_w >= 860.0;
        if !show_cloud_pill {
            self.ctx
                .bounds_registry
                .remove_bounds("titlebar-cloud-pill");
        }

        // Center Zone: Back/Forward nav cluster + VS Code Command Center (`24px`, `6px` radius)
        let quick_open_kbd = shortcut_badge(CommandId::QuickOpen);
        let left_reserved = min_left_px
            + if show_project_home { 26.0 * chrome_scale } else { 0.0 }
            + if show_project_switcher { 142.0 * chrome_scale } else { 0.0 };
        let right_reserved = (212.0
            + if show_active_badge { 92.0 } else { 0.0 }
            + if show_cloud_pill { 28.0 } else { 0.0 })
            * chrome_scale;
        let nav_reserved = 62.0 * chrome_scale;
        let avail_center = if win_w > 1.0 {
            (win_w - left_reserved - right_reserved - nav_reserved).max(96.0)
        } else {
            420.0
        };
        let cmd_w = if win_w > 1.0 {
            (win_w * 0.36).clamp(120.0, 520.0).min(avail_center).round()
        } else {
            400.0
        };
        let cmd_bg = theme.command_center_bg;
        let cmd_hover_bg = theme.command_center_hover_bg;
        let cmd_border = theme.command_center_border;
        let command_hint = if current_ws.is_some() {
            match mode {
                WorkbenchMode::Ide => project_label,
                WorkbenchMode::Ade => format!("{project_label} — Search projects, sessions"),
            }
        } else {
            "Search files, sessions, commands".to_owned()
        };
        let mut cmd_inner = div()
            .min_w_0().flex_1().flex().items_center().justify_center().gap(unit_int(6.0)).overflow_hidden()
            .child(codicon(icon::SEARCH, ICON_ROW_PX, hsla_color(theme.text_muted)).size(unit_int(ICON_ROW_PX)));
        if let Some(ssh_host) = remote_ssh_label.clone() {
            let ssh_chip_eff_bg = theme.cloud_pill_bg.blend_over(cmd_bg);
            let ssh_chip_fg = theme.cloud_pill_fg.ensure_min_contrast(ssh_chip_eff_bg, 4.8);
            cmd_inner = cmd_inner.child(
                div()
                    .min_w_0()
                    .max_w(unit_int(128.0))
                    .flex_shrink()
                    .h(unit_int(18.0))
                    .px(unit_int(5.0))
                    .rounded(px(Radii::XS))
                    .bg(rgba_color(theme.cloud_pill_bg))
                    .border_1()
                    .border_color(rgba_color(theme.cloud_pill_border))
                    .flex()
                    .items_center()
                    .text_size(unit_int(11.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(ssh_chip_fg))
                    .child(div().min_w_0().truncate().child(SharedString::from(format!("SSH: {ssh_host}")))),
            );
        }
        cmd_inner = cmd_inner.child(
            div().min_w_0().truncate().text_size(unit_int(12.0))
                .text_color(rgba_color(title_fg)).child(SharedString::from(command_hint)),
        );

        let command_center = div()
            .id("titlebar-command-center").debug_selector(|| "titlebar-command-center".to_owned())
            .relative().cursor_pointer().w(px(cmd_w)).max_w(unit_int(520.0)).min_w(unit_int(96.0))
            .h(unit_int(24.0)).max_h(px(26.0)).px(unit_int(8.0)).rounded(px(6.0))
            .bg(rgba_color(cmd_bg)).border_1().border_color(rgba_color(cmd_border))
            .hover(move |s| s.bg(rgba_color(cmd_hover_bg)))
            .active(move |s| s.bg(rgba_color(theme.toolbar_active_bg)))
            .flex().items_center().justify_center().gap(unit_int(6.0))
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
            .flex_shrink().min_w_0().h_full().px(unit_int(6.0)).flex().items_center().justify_center().gap(unit_int(6.0))
            .child(nav_cluster)
            .child(command_center);

        // Right Zone: Active Sessions badge + Cloud/Theme capsules + `IDE | ADE` switch + 3 Layout Controls
        let mode_shortcut = shortcut_badge(CommandId::ToggleWorkbenchMode);
        let (is_ide, is_ade) = (mode == WorkbenchMode::Ide, mode == WorkbenchMode::Ade);
        let track_eff_bg = theme.mode_track_bg.blend_over(titlebar_raw_bg);
        let seg_inactive_fg = theme.text_muted.ensure_min_contrast(track_eff_bg, 4.5);
        let ide_eff_bg = theme.mode_active_bg.blend_over(track_eff_bg);
        let ide_active_fg = (if window_active {
            theme.text_strong
        } else {
            theme.text_primary
        })
        .ensure_min_contrast(ide_eff_bg, 4.5);
        let ade_eff_bg = theme.mode_ade_active_bg.blend_over(track_eff_bg);
        let ade_active_fg = theme.mode_ade_active_fg.ensure_min_contrast(ade_eff_bg, 5.2);
        let ade_hover_fg = theme.mode_ade_active_fg.ensure_min_contrast(track_eff_bg, 4.8);

        let ide_seg = div()
            .id("titlebar-mode-ide").debug_selector(|| "titlebar-mode-ide".to_owned())
            .relative().cursor_pointer().h_full().px(unit_int(8.0)).rounded(px(Radii::SM))
            .when(!is_ide, |el| el.active(move |s| s.bg(rgba_color(theme.toolbar_active_bg))))
            .bg(if is_ide { rgba_color(theme.mode_active_bg) } else { gpui::rgba(0x0000_0000) })
            .when(is_ide, |el| el.border_1().border_color(rgba_color(theme.mode_active_border)))
            .hover(move |s| if is_ide { s } else { s.bg(rgba_color(theme.toolbar_hover_bg)).text_color(palette.text_strong()) })
            .flex().items_center().justify_center().text_size(unit_int(12.0))
            .font_weight(if is_ide { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
            .text_color(rgba_color(if is_ide { ide_active_fg } else { seg_inactive_fg }))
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
            .relative().cursor_pointer().h_full().px(unit_int(8.0)).rounded(px(Radii::SM))
            .when(!is_ade, |el| el.active(move |s| s.bg(rgba_color(theme.toolbar_active_bg))))
            .bg(if is_ade { rgba_color(theme.mode_ade_active_bg) } else { gpui::rgba(0x0000_0000) })
            .when(is_ade, |el| el.border_1().border_color(rgba_color(theme.mode_ade_active_border)))
            .hover(move |s| if is_ade { s } else { s.bg(rgba_color(theme.toolbar_hover_bg)).text_color(rgba_color(ade_hover_fg)) })
            .flex().items_center().justify_center().text_size(unit_int(12.0))
            .font_weight(if is_ade { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
            .text_color(rgba_color(if is_ade { ade_active_fg } else { seg_inactive_fg }))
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
            .id("titlebar-mode-switch")
            .h(unit_int(24.0))
            .max_h(px(26.0))
            .p(px(1.0))
            .rounded(px(Radii::SM + 1.0))
            .bg(rgba_color(theme.mode_track_bg))
            .border_1()
            .border_color(rgba_color(theme.mode_track_border))
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(1.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(ide_seg)
            .child(ade_seg);

        let active_badge_el = show_active_badge.then(|| {
            let dot_col = if running_count > 0 {
                theme.status_running
            } else if waiting_count > 0 {
                theme.status_waiting
            } else if live_count > 0 {
                theme.status_idle
            } else {
                theme.text_muted
            };
            let compact_badge = win_w > 1.0 && win_w < 960.0;
            let badge_text = if compact_badge {
                live_count.to_string()
            } else if running_count > 0 {
                format!("{running_count} Running")
            } else if waiting_count > 0 {
                format!("{waiting_count} Waiting")
            } else {
                format!("{live_count} Active")
            };
            let tip = format!(
                "{running_count} Running, {waiting_count} Needs Input, {live_count} Active — Focus Active Sessions"
            );
            let kbd = if is_mac { "⌥⌘E" } else { "Alt+Ctrl+E" }.to_owned();
            let is_running_pill = running_count > 0;
            let pill_eff_bg = if is_running_pill {
                theme.cloud_pill_bg.blend_over(titlebar_raw_bg)
            } else {
                titlebar_raw_bg
            };
            let badge_fg = if is_running_pill {
                theme.mode_ade_active_fg.ensure_min_contrast(pill_eff_bg, 4.8)
            } else if waiting_count > 0 {
                theme.text_strong.ensure_min_contrast(pill_eff_bg, 4.8)
            } else {
                title_fg.ensure_min_contrast(pill_eff_bg, 4.5)
            };
            let (hov_bg, act_bg) = (
                rgba_color(if is_running_pill {
                    theme.cloud_pill_hover_bg
                } else {
                    theme.toolbar_hover_bg
                }),
                rgba_color(theme.toolbar_active_bg),
            );
            div()
                .id("titlebar-active-sessions")
                .debug_selector(|| "titlebar-active-sessions".to_owned())
                .relative()
                .cursor_pointer()
                .h(unit_int(22.0))
                .max_h(px(26.0))
                .px(unit_int(7.0))
                .rounded(px(Radii::SM))
                .when(is_running_pill, |el| {
                    el.bg(rgba_color(theme.cloud_pill_bg))
                        .border_1()
                        .border_color(rgba_color(theme.cloud_pill_border))
                })
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(unit_int(5.0))
                .hover(move |s| s.bg(hov_bg))
                .active(move |s| s.bg(act_bg))
                .when(!suppress_tips, |el| {
                    el.tooltip(chrome_tooltip_live(tip, Some(kbd), Arc::clone(&self.ctx)))
                })
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|_, _, window, cx| {
                        cx.stop_propagation();
                        window.dispatch_action(Box::new(FocusActiveSessions), cx);
                    }),
                )
                .child(bounds_probe(
                    "titlebar-active-sessions",
                    &self.ctx.bounds_registry,
                ))
                .child(status_dot(dot_col.ensure_min_contrast(pill_eff_bg, 3.2), 6.0))
                .child(
                    div()
                        .whitespace_nowrap()
                        .text_size(unit_int(11.0))
                        .font_weight(if running_count > 0 || waiting_count > 0 {
                            FontWeight::SEMIBOLD
                        } else {
                            FontWeight::MEDIUM
                        })
                        .text_color(rgba_color(badge_fg))
                        .child(SharedString::from(badge_text)),
                )
                .into_any_element()
        });

        let cloud_pill_el = show_cloud_pill.then(|| {
            let cloud_active = matches!(mem.active_center_view, CenterViewKind::CloudHosts)
                || remote_ssh_label.is_some();
            let cloud_eff_bg = if cloud_active {
                theme.cloud_pill_bg.blend_over(titlebar_raw_bg)
            } else {
                titlebar_raw_bg
            };
            let cloud_fg = if cloud_active {
                theme.cloud_pill_fg.ensure_min_contrast(cloud_eff_bg, 4.8)
            } else if window_active {
                theme.text_primary
            } else {
                theme.text_muted
            };
            let cloud_hov_bg = rgba_color(if cloud_active {
                theme.cloud_pill_hover_bg
            } else {
                theme.toolbar_hover_bg
            });
            let cloud_act_bg = rgba_color(theme.toolbar_active_bg);
            let cloud_kbd = shortcut_badge(CommandId::OpenCloudHosts);
            div()
                .id("titlebar-cloud-pill")
                .debug_selector(|| "titlebar-cloud-pill".to_owned())
                .relative()
                .cursor_pointer()
                .size(unit_int(22.0))
                .max_h(px(26.0))
                .flex_shrink_0()
                .rounded(px(Radii::SM))
                .when(cloud_active, |el| {
                    el.bg(rgba_color(theme.cloud_pill_bg))
                        .border_1()
                        .border_color(rgba_color(theme.cloud_pill_border))
                })
                .hover(move |s| s.bg(cloud_hov_bg))
                .active(move |s| s.bg(cloud_act_bg))
                .flex()
                .items_center()
                .justify_center()
                .when(!suppress_tips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        "Cloud Hosts Studio (SSH Fleet & SFTP)",
                        Some(cloud_kbd),
                        Arc::clone(&self.ctx),
                    ))
                })
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|_, _, window, cx| {
                        cx.stop_propagation();
                        window.dispatch_action(Box::new(OpenCloudHosts), cx);
                    }),
                )
                .child(bounds_probe("titlebar-cloud-pill", &self.ctx.bounds_registry))
                .child(codicon(icon::CLOUD, ICON_TOOLBAR_PX, hsla_color(cloud_fg)).size(unit_int(ICON_TOOLBAR_PX)))
                .into_any_element()
        });

        let theme_icon = if is_dark { icon::SUN } else { icon::MOON };
        let theme_fg = if !window_active {
            theme.text_muted
        } else {
            theme.text_primary
        };
        let theme_tip = if is_dark {
            "Switch to Light Modern Theme"
        } else {
            "Switch to Dark Modern Theme"
        };
        let theme_toggle_btn = div()
            .id("titlebar-theme-toggle")
            .debug_selector(|| "titlebar-theme-toggle".to_owned())
            .relative()
            .cursor_pointer()
            .size(unit_int(22.0))
            .max_h(px(26.0))
            .flex_shrink_0()
            .rounded(px(Radii::SM))
            .flex()
            .items_center()
            .justify_center()
            .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
            .active(move |s| s.bg(rgba_color(theme.toolbar_active_bg)))
            .when(!suppress_tips, |el| {
                el.tooltip(chrome_tooltip_live(
                    theme_tip,
                    Some(shortcut_badge(CommandId::ToggleTheme)),
                    Arc::clone(&self.ctx),
                ))
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|_, _, window, cx| {
                    cx.stop_propagation();
                    window.dispatch_action(Box::new(ToggleTheme), cx);
                }),
            )
            .child(bounds_probe("titlebar-theme-toggle", &self.ctx.bounds_registry))
            .child(codicon(theme_icon, ICON_TOOLBAR_PX, hsla_color(theme_fg)).size(unit_int(ICON_TOOLBAR_PX)));

        let right_zone = div()
            .flex_1().min_w_0().h_full().pr(unit_int(10.0)).flex().items_center().justify_end().gap(unit_int(6.0))
            .child(div().flex_1().h_full().window_control_area(WindowControlArea::Drag))
            .when_some(active_badge_el, |el, badge| el.child(badge))
            .child(mode_switch)
            .child(div().w(px(1.0)).h(px(14.0)).flex_shrink_0().bg(palette.border_subtle()))
            .child(
                div().flex().items_center().gap(unit(2.0))
                    .when_some(cloud_pill_el, |el, cloud| el.child(cloud))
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
                    ))
                    .child(theme_toggle_btn),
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
