//! Restored `48px` vertical Left Activity Bar matching native VS Code Dark/Light Modern (VIS-01).
//!
//! - IDE mode: Explorer (`files`), Search (`search`), Source Control (`source-control` + live
//!   changes badge), Cloud Hosts (`cloud`).
//! - ADE mode: Projects and Cloud Hosts. Active Sessions is available from the secondary sidebar
//!   toggle and the status bar.
//! - Bottom cluster (both modes): Theme Toggle (`sun`/`moon` filled Codicon) & Settings Gear
//!   (`settings-gear` -> crisp `ContextMenuSpec`).
//! - Clicking an already-active primary sidebar icon toggles Left Sidebar collapse/expand.

use std::sync::Arc;

use aexus_contract::{ActiveSessionActivity, CenterViewKind, PanelId, ThemeKind, WorkbenchMode};
use aexus_design::geometry::{ACTIVITY_BAR_WIDTH, STATUS_BAR_HEIGHT, TITLEBAR_HEIGHT};
use aexus_design::{ColorRgba, CommandId, ThemeTokens, shortcut_badge};
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, FocusHandle, Focusable, MouseButton, MouseDownEvent, SharedString, Window,
    div, px,
};

use crate::actions::{
    AddProject, AddRemoteProject, OpenCloudHosts, OpenCommandPalette,
    RestoreHiddenSessions, ToggleTheme, ZoomReset,
};
use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::chrome::{bounds_probe, effective_zoom};
use crate::components::{ContextMenuNav, ContextMenuSpec, render_context_menu};
use crate::event_bridge::spawn_ui_event_listener;
use crate::state::{LeftAdeView, LeftIdeView, OverlaySlot, UiRefreshEvent, WorkbenchContext};
use crate::theme::{ICON_ACTIVITY_BAR_PX, ThemePalette, rgba_color, sp, ui_font};

/// Native `48px` vertical left Activity Bar shared across IDE and ADE modes.
pub struct ActivityBarView {
    ctx: Arc<WorkbenchContext>,
    focus_handle: FocusHandle,
    settings_menu_anchor: Option<(f32, f32)>,
    settings_menu_nav: ContextMenuNav,
    suppress_tooltips: bool,
}

impl Drop for ActivityBarView {
    fn drop(&mut self) {
        self.ctx.occlusion.set_slot(OverlaySlot::SettingsMenu, false);
    }
}

impl Focusable for ActivityBarView {
    fn focus_handle(&self, _cx: &gpui::App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl ActivityBarView {
    pub fn new(
        ctx: Arc<WorkbenchContext>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::ActivityBarChanged
                        | UiRefreshEvent::ReviewChanged
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::HostsChanged
                        | UiRefreshEvent::ActiveSessionsChanged
                        | UiRefreshEvent::SessionChanged
                        | UiRefreshEvent::AgentPtyChanged(_)
                        | UiRefreshEvent::SessionLifecycleChanged { .. }
                        | UiRefreshEvent::ZoomChanged(_)
                )
            },
            |_view, _batch, cx| cx.notify(),
        );

        let occlusion = Arc::clone(&ctx.occlusion);
        Self {
            ctx,
            focus_handle: cx.focus_handle(),
            settings_menu_anchor: None,
            settings_menu_nav: ContextMenuNav::new(cx).with_occlusion(occlusion),
            suppress_tooltips: false,
        }
    }

    pub fn focus_handle(&self) -> FocusHandle {
        self.focus_handle.clone()
    }

    pub fn set_suppress_tooltips(&mut self, suppress: bool, cx: &mut Context<Self>) {
        if self.suppress_tooltips != suppress {
            self.suppress_tooltips = suppress;
            cx.notify();
        }
    }

    pub fn is_settings_menu_open(&self) -> bool {
        self.settings_menu_anchor.is_some()
    }

    fn set_settings_menu_anchor(&mut self, anchor: Option<(f32, f32)>) {
        let was_open = self.settings_menu_anchor.is_some();
        self.settings_menu_anchor = anchor;
        let is_open = self.settings_menu_anchor.is_some();
        self.ctx.occlusion.set_slot(OverlaySlot::SettingsMenu, is_open);
        if !is_open {
            self.settings_menu_nav.mark_closed();
        }
        if was_open != is_open {
            self.ctx.notify_ui(UiRefreshEvent::ActivityBarChanged);
        }
    }

    fn scm_change_count(&self) -> usize {
        if let Ok(mb) = self.ctx.multibuffer.read()
            && let Some(session) = mb.as_ref()
            && !session.file_order().is_empty()
        {
            return session.file_order().len();
        }
        self.ctx
            .review_basket
            .read()
            .map(|b| b.summary_counts().0)
            .unwrap_or(0)
    }

    fn ade_active_sessions_badge(&self) -> usize {
        let sessions = self.ctx.list_active_sessions();
        sessions
            .iter()
            .filter(|snap| snap.activity != ActiveSessionActivity::Exited)
            .count()
    }

    fn toggle_or_select_ide_view(&mut self, target: LeftIdeView, cx: &mut Context<Self>) {
        self.set_settings_menu_anchor(None);
        let layout = self.ctx.layout_state();
        let left_open = layout.active_memory().left_open;
        let current = self.ctx.ide_left_view();
        if left_open && current == target {
            self.ctx.set_panel_open(PanelId::Left, false);
        } else {
            self.ctx.set_ide_left_view(target);
            if !left_open {
                self.ctx.set_panel_open(PanelId::Left, true);
            }
            match target {
                LeftIdeView::Search => self.ctx.request_search_focus(),
                LeftIdeView::SourceControl => self.ctx.request_scm_focus(),
                LeftIdeView::Explorer => self.ctx.request_explorer_focus(),
            }
        }
        cx.notify();
    }

    fn toggle_or_select_ade_projects(&mut self, cx: &mut Context<Self>) {
        self.set_settings_menu_anchor(None);
        let layout = self.ctx.layout_state();
        let left_open = layout.active_memory().left_open;
        let current = self.ctx.ade_left_view();
        if left_open && current == LeftAdeView::Projects {
            self.ctx.set_panel_open(PanelId::Left, false);
        } else {
            self.ctx.set_ade_left_view(LeftAdeView::Projects);
            if !left_open {
                self.ctx.set_panel_open(PanelId::Left, true);
            }
            self.ctx.request_explorer_focus();
        }
        cx.notify();
    }

    #[allow(clippy::too_many_arguments)]
    fn render_activity_button(
        &self,
        selector: &'static str,
        icon_path: &'static str,
        tooltip_label: &'static str,
        shortcut: Option<String>,
        is_active: bool,
        badge_count: usize,
        badge_bg_override: Option<ColorRgba>,
        palette: ThemePalette,
        window_active: bool,
        button_height: f32,
        zoom: f32,
        on_click: impl Fn(&mut Self, &MouseDownEvent, &mut Window, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let active_fg = palette.activity_bar_fg();
        let inactive_fg = palette.activity_bar_inactive_fg();
        let icon_fg = if !window_active {
            inactive_fg
        } else if is_active {
            active_fg
        } else {
            inactive_fg
        };
        let active_border = palette.activity_bar_active_border();
        let badge_bg = badge_bg_override
            .map(rgba_color)
            .unwrap_or_else(|| palette.activity_bar_badge_bg());
        let white = palette.activity_bar_badge_fg();
        let snapped_btn_h = button_height.round();
        let snapped_icon_px = (ICON_ACTIVITY_BAR_PX * zoom)
            .min(snapped_btn_h * 0.65)
            .round()
            .max(16.0);

        let suppress_tooltips = self.suppress_tooltips
            || self.settings_menu_anchor.is_some()
            || self.ctx.workbench_overlay().is_some();

        let mut btn = div()
            .id(selector)
            .debug_selector(move || selector.to_owned())
            .relative()
            .w_full()
            .h(px(snapped_btn_h))
            .flex_shrink_0()
            .cursor_pointer()
            .flex()
            .items_center()
            .justify_center()
            .text_color(icon_fg)
            .hover(move |s| s.bg(rgba_color(palette.tokens.toolbar_hover_bg)).text_color(active_fg))
            .active(move |s| s.bg(rgba_color(palette.tokens.toolbar_active_bg)))
            .when(!suppress_tooltips, |el| {
                el.tooltip(chrome_tooltip_live(
                    tooltip_label,
                    shortcut,
                    Arc::clone(&self.ctx),
                ))
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev, window, cx| {
                    cx.stop_propagation();
                    on_click(this, ev, window, cx);
                }),
            )
            .child(bounds_probe(selector, &self.ctx.bounds_registry))
            .child(codicon(icon_path, ICON_ACTIVITY_BAR_PX, icon_fg).size(px(snapped_icon_px)));

        if is_active {
            btn = btn.child(
                div()
                    .absolute()
                    .left_0()
                    .top_0()
                    .bottom_0()
                    .w(px(2.0))
                    .rounded(px(0.0))
                    .bg(active_border),
            );
        }

        if badge_count > 0 {
            let badge_text = if badge_count > 99 {
                "99+".to_owned()
            } else {
                badge_count.to_string()
            };
            btn = btn.child(
                div()
                    .absolute()
                    .bottom(sp(6.0))
                    .right(sp(5.0))
                    .min_w(sp(17.0))
                    .h(sp(17.0))
                    .px(sp(4.0))
                    .rounded_full()
                    .bg(badge_bg)
                    .border_1()
                    .border_color(palette.activity_bar_bg())
                    .flex()
                    .items_center()
                    .justify_center()
                    .text_size(sp(11.0))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(white)
                    .child(SharedString::from(badge_text)),
            );
        }

        btn.into_any_element()
    }

    fn render_settings_menu(
        &self,
        anchor: (f32, f32),
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_mac = cfg!(target_os = "macos");
        let entity = cx.entity();
        let entity_dismiss = entity.clone();
        let entity_add = entity.clone();
        let entity_add_remote = entity.clone();
        let entity_theme = entity.clone();
        let entity_zoom = entity.clone();
        let entity_restore = entity.clone();
        let entity_cmd = entity.clone();
        let entity_hide_bar = entity.clone();

        let dismiss = move |_ev: &MouseDownEvent, _window: &mut Window, cx: &mut gpui::App| {
            entity_dismiss.update(cx, |this, cx| {
                this.set_settings_menu_anchor(None);
                cx.notify();
            });
        };

        let is_dark = self.ctx.layout_state().theme == ThemeKind::Dark;
        let theme_menu_label = if is_dark {
            "Color Theme: Switch to Light Modern"
        } else {
            "Color Theme: Switch to Dark Modern"
        };

        let spec = ContextMenuSpec::new("activity-bar-settings-menu", anchor.0, anchor.1, dismiss)
            .min_width(260.0)
            .action_with_icon(
                "settings-add-project",
                "Add Project...",
                icon::FOLDER_LIBRARY,
                Some(if is_mac { "⇧⌘A" } else { "Ctrl+Shift+A" }),
                move |_ev, window, cx| {
                    entity_add.update(cx, |this, cx| {
                        this.set_settings_menu_anchor(None);
                        cx.notify();
                    });
                    window.dispatch_action(Box::new(AddProject), cx);
                },
            )
            .action_with_icon(
                "settings-add-remote-project",
                "Add Remote SSH Project...",
                icon::CLOUD,
                None::<&str>,
                move |_ev, window, cx| {
                    entity_add_remote.update(cx, |this, cx| {
                        this.set_settings_menu_anchor(None);
                        cx.notify();
                    });
                    window.dispatch_action(Box::new(AddRemoteProject), cx);
                },
            )
            .separator()
            .action_with_icon(
                "settings-toggle-theme",
                theme_menu_label,
                icon::COLOR_MODE,
                Some(shortcut_badge(CommandId::ToggleTheme)),
                move |_ev, window, cx| {
                    entity_theme.update(cx, |this, cx| {
                        this.set_settings_menu_anchor(None);
                        cx.notify();
                    });
                    window.dispatch_action(Box::new(ToggleTheme), cx);
                },
            )
            .action_with_icon(
                "settings-reset-zoom",
                "Reset Zoom",
                icon::ZOOM_IN,
                Some(shortcut_badge(CommandId::ZoomReset)),
                move |_ev, window, cx| {
                    entity_zoom.update(cx, |this, cx| {
                        this.set_settings_menu_anchor(None);
                        cx.notify();
                    });
                    window.dispatch_action(Box::new(ZoomReset), cx);
                },
            )
            .action_with_icon(
                "settings-restore-hidden",
                "Restore Hidden Sessions",
                icon::HISTORY,
                None::<&str>,
                move |_ev, window, cx| {
                    entity_restore.update(cx, |this, cx| {
                        this.set_settings_menu_anchor(None);
                        cx.notify();
                    });
                    window.dispatch_action(Box::new(RestoreHiddenSessions), cx);
                },
            )
            .separator()
            .action_with_icon(
                "settings-command-palette",
                "Command Palette...",
                icon::SEARCH,
                Some(shortcut_badge(CommandId::CommandPalette)),
                move |_ev, window, cx| {
                    entity_cmd.update(cx, |this, cx| {
                        this.set_settings_menu_anchor(None);
                        cx.notify();
                    });
                    window.dispatch_action(Box::new(OpenCommandPalette), cx);
                },
            )
            .action(
                "settings-hide-activity-bar",
                "Hide Activity Bar",
                None::<&str>,
                move |_ev, _window, cx| {
                    entity_hide_bar.update(cx, |this, cx| {
                        this.set_settings_menu_anchor(None);
                        this.ctx.toggle_activity_bar();
                        cx.notify();
                    });
                },
            );

        render_context_menu(spec, theme, &self.settings_menu_nav, window, cx.entity_id())
    }
}

impl Render for ActivityBarView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.ctx.activity_bar_visible() {
            self.set_settings_menu_anchor(None);
            for sel in [
                "activity-bar-root",
                "activity-bar-explorer",
                "activity-bar-search",
                "activity-bar-scm",
                "activity-bar-projects",
                "activity-bar-cloud",
                "activity-bar-theme",
                "activity-bar-settings",
            ] {
                self.ctx.bounds_registry.remove_bounds(sel);
            }
            return div().id("activity-bar-hidden").w(px(0.0)).h_full().into_any_element();
        }

        let theme = self.ctx.theme();
        let palette = ThemePalette::from_tokens(theme);
        let layout = self.ctx.layout_state();
        let mem = layout.active_memory();
        let mode = layout.mode;
        let window_active = window.is_window_active();
        let is_mac = cfg!(target_os = "macos");

        let left_open = mem.left_open;
        let is_cloud_active = matches!(mem.active_center_view, CenterViewKind::CloudHosts);
        let ide_view = self.ctx.ide_left_view();
        let ade_view = self.ctx.ade_left_view();
        let scm_count = self.scm_change_count();
        // Keep the bottom Manage button reachable when the workbench is highly zoomed.
        // The rail width still follows the shared design geometry; only row height compacts.
        let zoom = effective_zoom(&self.ctx, window).clamp(0.5, 3.0);
        let titlebar_height = if cfg!(target_os = "macos") {
            (TITLEBAR_HEIGHT * zoom).clamp(34.0, 38.0)
        } else {
            (TITLEBAR_HEIGHT * zoom).clamp(32.0, 48.0)
        };
        let win_height = f32::from(window.bounds().size.height);
        let is_dark = layout.theme == ThemeKind::Dark;
        let count = if mode == WorkbenchMode::Ide { 6.0 } else { 4.0 };
        let button_height = if win_height > 1.0 {
            (ACTIVITY_BAR_WIDTH * zoom)
                .min(((win_height - titlebar_height - STATUS_BAR_HEIGHT * zoom - 4.0 * zoom) / count).max(20.0))
                .round()
        } else {
            (ACTIVITY_BAR_WIDTH * zoom).round()
        };

        let mut top_cluster = div().w_full().flex().flex_col().items_center();

        match mode {
            WorkbenchMode::Ide => {
                self.ctx.bounds_registry.remove_bounds("activity-bar-projects");
                top_cluster = top_cluster
                    .child(self.render_activity_button(
                        "activity-bar-explorer",
                        icon::FILES,
                        "Explorer",
                        Some(if is_mac { "⇧⌘E" } else { "Ctrl+Shift+E" }.to_owned()),
                        left_open && ide_view == LeftIdeView::Explorer,
                        0,
                        None,
                        palette,
                        window_active,
                        button_height,
                        zoom,
                        |this, _ev, _w, cx| {
                            this.toggle_or_select_ide_view(LeftIdeView::Explorer, cx);
                        },
                        cx,
                    ))
                    .child(self.render_activity_button(
                        "activity-bar-search",
                        icon::SEARCH,
                        "Search",
                        Some(if is_mac { "⇧⌘F" } else { "Ctrl+Shift+F" }.to_owned()),
                        left_open && ide_view == LeftIdeView::Search,
                        0,
                        None,
                        palette,
                        window_active,
                        button_height,
                        zoom,
                        |this, _ev, _w, cx| {
                            this.toggle_or_select_ide_view(LeftIdeView::Search, cx);
                        },
                        cx,
                    ))
                    .child(self.render_activity_button(
                        "activity-bar-scm",
                        icon::SOURCE_CONTROL,
                        "Source Control",
                        Some(if is_mac { "⌃⇧G" } else { "Ctrl+Shift+G" }.to_owned()),
                        left_open && ide_view == LeftIdeView::SourceControl,
                        scm_count,
                        None,
                        palette,
                        window_active,
                        button_height,
                        zoom,
                        |this, _ev, _w, cx| {
                            this.toggle_or_select_ide_view(LeftIdeView::SourceControl, cx);
                        },
                        cx,
                    ))
                    .child(self.render_activity_button(
                        "activity-bar-cloud",
                        icon::CLOUD,
                        "Cloud Hosts Studio",
                        Some(shortcut_badge(CommandId::OpenCloudHosts)),
                        is_cloud_active,
                        0,
                        None,
                        palette,
                        window_active,
                        button_height,
                        zoom,
                        |this, _ev, window, cx| {
                            this.set_settings_menu_anchor(None);
                            window.dispatch_action(Box::new(OpenCloudHosts), cx);
                            cx.notify();
                        },
                        cx,
                    ));
            }
            WorkbenchMode::Ade => {
                self.ctx.bounds_registry.remove_bounds("activity-bar-explorer");
                self.ctx.bounds_registry.remove_bounds("activity-bar-search");
                self.ctx.bounds_registry.remove_bounds("activity-bar-scm");
                let ade_live_count = self.ade_active_sessions_badge();
                top_cluster = top_cluster
                    .child(self.render_activity_button(
                        "activity-bar-projects",
                        icon::FILES,
                        "Projects",
                        Some(shortcut_badge(CommandId::ToggleLeftSidebar)),
                        left_open && ade_view == LeftAdeView::Projects,
                        ade_live_count,
                        None,
                        palette,
                        window_active,
                        button_height,
                        zoom,
                        |this, _ev, _w, cx| {
                            this.toggle_or_select_ade_projects(cx);
                        },
                        cx,
                    ))
                    .child(self.render_activity_button(
                        "activity-bar-cloud",
                        icon::CLOUD,
                        "Cloud Hosts Studio",
                        Some(shortcut_badge(CommandId::OpenCloudHosts)),
                        is_cloud_active,
                        0,
                        None,
                        palette,
                        window_active,
                        button_height,
                        zoom,
                        |this, _ev, window, cx| {
                            this.set_settings_menu_anchor(None);
                            window.dispatch_action(Box::new(OpenCloudHosts), cx);
                            cx.notify();
                        },
                        cx,
                    ));
            }
        }

        let bottom_cluster = div()
            .w_full()
            .pb(sp(4.0))
            .flex()
            .flex_col()
            .items_center()
            .child(self.render_activity_button(
                "activity-bar-theme",
                if is_dark { icon::SUN } else { icon::MOON },
                if is_dark {
                    "Switch to Light Modern"
                } else {
                    "Switch to Dark Modern"
                },
                Some(shortcut_badge(CommandId::ToggleTheme)),
                false,
                0,
                None,
                palette,
                window_active,
                button_height,
                zoom,
                move |this, _ev, window, cx| {
                    this.set_settings_menu_anchor(None);
                    window.dispatch_action(Box::new(ToggleTheme), cx);
                    cx.notify();
                },
                cx,
            ))
            .child(self.render_activity_button(
                "activity-bar-settings",
                icon::SETTINGS_GEAR,
                "Manage",
                None,
                self.settings_menu_anchor.is_some(),
                0,
                None,
                palette,
                window_active,
                button_height,
                zoom,
                move |this, ev, _window, cx| {
                    if this.settings_menu_anchor.is_some() {
                        this.set_settings_menu_anchor(None);
                    } else {
                        let x = (ACTIVITY_BAR_WIDTH * zoom + 2.0).max(f32::from(ev.position.x));
                        let y = (f32::from(ev.position.y) - 180.0).max(40.0);
                        this.set_settings_menu_anchor(Some((x, y)));
                    }
                    cx.notify();
                },
                cx,
            ));

        let mut bar = div()
            .id("activity-bar-root")
            .debug_selector(|| "activity-bar-root".to_owned())
            .relative()
            .font(ui_font())
            .w(sp(ACTIVITY_BAR_WIDTH))
            .h_full()
            .flex_shrink_0()
            .bg(palette.activity_bar_bg())
            .border_r_1()
            .border_color(palette.border_subtle())
            .flex()
            .flex_col()
            .justify_between()
            .child(bounds_probe("activity-bar-root", &self.ctx.bounds_registry))
            .child(top_cluster)
            .child(bottom_cluster);

        if let Some(anchor) = self.settings_menu_anchor {
            bar = bar.child(gpui::deferred(
                self.render_settings_menu(anchor, &theme, window, cx),
            ));
        }

        bar.into_any_element()
    }
}
