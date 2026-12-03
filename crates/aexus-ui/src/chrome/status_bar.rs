//! Context-aware `22px` native VS Code Modern Status Bar & dynamic Undo toast (VIS-12 fixed).
//!
//! - Flush-left Remote/Mode box: local IDE `><`, Remote SSH `>< SSH: <host>`, ADE `ADE`.
//! - Left items: Git branch, live Problems counts (`0⊗ 0⚠`), Review Basket count.
//! - Context-aware Right items: Editor (`Ln X, Col Y`, Indent, Encoding, EOL, Language) OR Active
//!   Agent Session (Engine SVG + Name + Project/Host + PTY state) + Active Agents (`N Active`) +
//!   Zoom Badge (`120%`) + Notification Bell.
//! - Dynamic Status Notice / Undo Toast anchored at `bottom: sp(24.0)` right above status bar.

use std::sync::Arc;
use std::time::Duration;

use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, CenterViewKind, LineEnding, SessionId,
    SessionState, WorkbenchMode,
};
use aexus_design::geometry::{STATUS_BAR_HEIGHT, format_zoom_percent};
use aexus_design::{ColorRgba, CommandId, Radii, ThemeTokens, shortcut_badge};
use gpui::prelude::*;
use gpui::{
    AnyElement, BoxShadow, Context, Div, FontWeight, MouseButton, SharedString, Stateful, Window,
    deferred, div, hsla, point, px,
};

use crate::actions::{
    FocusActiveSessions, GoToLine, ManageDiffReviewBasket, OpenCloudHosts, OpenMultiDiff,
    ReloadFileFromDisk, ToggleProblemsPanel, ZoomReset,
};
use crate::assets::{chrome_tooltip_live, codicon, color_svg_icon, engine_icon_path, icon};
use crate::chrome::{bounds_probe, effective_zoom};
use crate::components::status_dot;
use crate::event_bridge::{spawn_notify_listener, spawn_ui_event_listener};
use crate::state::{StatusNotice, StatusNoticeSeverity, UiRefreshEvent, WorkbenchContext};
use crate::theme::{ICON_BADGE_PX, ThemePalette, hsla_color, rgba_color, sp, ui_font};

/// Native `22px` global bottom Status Bar with context-aware indicators and Undo toast.
pub struct StatusBarView {
    ctx: Arc<WorkbenchContext>,
    notifications_open: bool,
    scheduled_notice_id: Option<u64>,
    suppress_tooltips: bool,
    toast_occluding: bool,
}

impl Drop for StatusBarView {
    fn drop(&mut self) {
        if self.toast_occluding {
            self.toast_occluding = false;
            self.ctx.occlusion.dec_menu();
        }
    }
}

impl StatusBarView {
    pub fn new(ctx: Arc<WorkbenchContext>, _window: &mut Window, cx: &mut Context<Self>) -> Self {
        spawn_notify_listener(Arc::clone(&ctx.cursor_signal.0), None, cx, |_v, cx| cx.notify());
        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::ReviewChanged
                        | UiRefreshEvent::EditorChanged
                        | UiRefreshEvent::CursorStatusChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::HostsChanged
                        | UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::WorkspaceSelectionChanged
                        | UiRefreshEvent::ActiveSessionsChanged
                        | UiRefreshEvent::AgentPtyChanged(_)
                        | UiRefreshEvent::SessionChanged
                        | UiRefreshEvent::ZoomChanged(_)
                )
            },
            |_v, _events, cx| cx.notify(),
        );
        Self {
            ctx,
            notifications_open: false,
            scheduled_notice_id: None,
            suppress_tooltips: false,
            toast_occluding: false,
        }
    }

    fn set_toast_occluding(&mut self, occlude: bool) {
        if self.toast_occluding == occlude {
            return;
        }
        self.toast_occluding = occlude;
        if occlude {
            self.ctx.occlusion.inc_menu();
        } else {
            self.ctx.occlusion.dec_menu();
            self.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
        }
    }

    pub fn set_suppress_tooltips(&mut self, suppress: bool, cx: &mut Context<Self>) {
        if self.suppress_tooltips != suppress {
            self.suppress_tooltips = suppress;
            cx.notify();
        }
    }

    fn ensure_notice_auto_dismiss(&mut self, notice: &StatusNotice, cx: &mut Context<Self>) {
        if self.scheduled_notice_id == Some(notice.id) {
            return;
        }
        self.scheduled_notice_id = Some(notice.id);
        let Some(ms) = notice.duration_ms else { return };
        let target_id = notice.id;
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(ms)).await;
            let _ = this.update(cx, |view, cx| {
                if view.ctx.status_notice().is_some_and(|c| c.id == target_id) {
                    view.notifications_open = false;
                    view.ctx.clear_status_notice();
                    cx.notify();
                }
            });
        })
        .detach();
    }

    #[allow(clippy::too_many_arguments)]
    fn render_active_session_segment(
        &self,
        session_id: &SessionId,
        active_sessions: &[ActiveSessionSnapshot],
        theme: ThemeTokens,
        status_fg: ColorRgba,
        status_hover_fg: ColorRgba,
        suppress_tooltips: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_dark = theme.appearance.is_dark();
        let active_snap = active_sessions.iter().find(|s| &s.session_id == session_id);
        let cached = self.ctx.cached_sessions();
        let cached_snap = cached.iter().find(|s| &s.id == session_id);
        let engine = active_snap
            .map(|s| s.engine)
            .or_else(|| cached_snap.map(|s| s.engine));

        let resolve_host_label = |host: &aexus_contract::HostId, cwd: &str| -> String {
            if !host.is_local() {
                self.ctx
                    .remote_service
                    .get_host(host)
                    .or_else(|| self.ctx.remote_service.resolve_host(host.as_str()))
                    .map(|h| {
                        if !h.alias.trim().is_empty() {
                            h.alias
                        } else if !h.name.trim().is_empty() {
                            h.name
                        } else {
                            h.hostname
                        }
                    })
                    .unwrap_or_else(|| host.as_str().to_owned())
            } else {
                basename_or_local(cwd)
            }
        };
        let project_or_host = active_snap
            .and_then(|s| s.workspace_name.clone())
            .or_else(|| active_snap.map(|s| resolve_host_label(&s.host, &s.cwd)))
            .or_else(|| cached_snap.map(|s| resolve_host_label(&s.host, &s.cwd)))
            .unwrap_or_else(|| "Local".to_owned());

        let summary_running = cached_snap.is_some_and(|c| {
            c.state == SessionState::Running || self.ctx.session_manager.external_session_running(c)
        });
        let (state_text, dot_col) = if summary_running {
            ("Running".to_owned(), theme.status_running)
        } else {
            match active_snap {
                Some(snap) => match snap.activity {
                    ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming => {
                        ("Running".to_owned(), theme.status_running)
                    }
                    ActiveSessionActivity::NeedsAttention => {
                        ("Needs Input".to_owned(), theme.status_waiting)
                    }
                    ActiveSessionActivity::WaitingInput => ("Ready".to_owned(), theme.status_idle),
                    ActiveSessionActivity::Exited => match snap.exit_code.unwrap_or(0) {
                        0 => ("Exited".to_owned(), theme.text_muted),
                        code => (format!("Exited ({code})"), theme.status_error),
                    },
                },
                None => ("Inactive".to_owned(), theme.text_muted),
            }
        };

        let engine_name = engine.map(|kind| kind.display_name()).unwrap_or("Agent");
        let label = format!("{engine_name} · {project_or_host} · {state_text}");
        status_item_btn(
            "status-session-active", format!("{label} — Focus Active Sessions"),
            None, theme, status_fg, status_hover_fg, &self.ctx, suppress_tooltips,
        )
        .gap(sp(5.0)).min_w_0().max_w(sp(260.0)).flex_shrink().overflow_hidden()
        .on_mouse_down(MouseButton::Left, cx.listener(|_, _, w, cx| w.dispatch_action(Box::new(FocusActiveSessions), cx)))
        .when_some(engine, |el, kind| el.child(color_svg_icon(engine_icon_path(kind, is_dark), ICON_BADGE_PX)))
        .child(status_dot(dot_col, 6.0))
        .child(div().min_w_0().truncate().child(SharedString::from(label)))
        .into_any_element()
    }

    fn render_notice_toast(&self, notice: Option<&StatusNotice>, theme: ThemeTokens, cx: &mut Context<Self>) -> AnyElement {
        let is_dark = theme.appearance.is_dark();
        let (icon_path, icon_col, msg_text, undo_lbl, sec_lbl) = match notice {
            Some(n) => {
                let (ic, col) = match n.severity {
                    StatusNoticeSeverity::Error => (icon::ERROR, theme.status_error),
                    StatusNoticeSeverity::Warning => (icon::WARNING, theme.status_waiting),
                    StatusNoticeSeverity::Success => (icon::CHECK, theme.status_idle),
                    StatusNoticeSeverity::Info => (icon::INFO, theme.info),
                };
                (ic, col, n.message.clone(), n.undo_label.clone(), n.secondary_label.clone())
            }
            None => (icon::BELL, theme.text_muted, "No new notifications".to_owned(), None, None),
        };

        let mut actions_row = div().flex().items_center().gap(sp(6.0));
        if let Some(lbl) = undo_lbl {
            actions_row = actions_row.child(
                div().id("status-toast-undo-btn").cursor_pointer().h(sp(22.0)).px(sp(8.0)).rounded(px(Radii::SM))
                    .bg(rgba_color(theme.button_bg)).hover(move |s| s.bg(rgba_color(theme.button_hover_bg)))
                    .flex().items_center().text_size(sp(12.0)).font_weight(FontWeight::MEDIUM)
                    .text_color(rgba_color(ColorRgba::from_rgb(0xFFFFFF)))
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                        cx.stop_propagation();
                        this.notifications_open = false;
                        let _ = this.ctx.trigger_status_notice_action(false);
                        cx.notify();
                    }))
                    .child(SharedString::from(lbl)),
            );
        }
        if let Some(lbl) = sec_lbl {
            let sec_bg = if is_dark {
                ColorRgba::from_rgb(0x313131)
            } else {
                theme.button_sec_bg
            };
            actions_row = actions_row.child(
                div().id("status-toast-secondary-btn").cursor_pointer().h(sp(22.0)).px(sp(8.0)).rounded(px(Radii::SM))
                    .bg(rgba_color(sec_bg))
                    .border_1().border_color(rgba_color(theme.border_subtle))
                    .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .flex().items_center().text_size(sp(12.0)).text_color(rgba_color(theme.text_primary))
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                        cx.stop_propagation();
                        this.notifications_open = false;
                        let _ = this.ctx.trigger_status_notice_action(true);
                        cx.notify();
                    }))
                    .child(SharedString::from(lbl)),
            );
        }

        let has_actions = notice.is_some_and(|n| n.undo_label.is_some() || n.secondary_label.is_some());
        let mut card = div()
            .id("status-bar-toast").debug_selector(|| "status-bar-toast".to_owned())
            .relative().min_w(sp(260.0)).max_w(sp(380.0)).p(sp(10.0)).rounded(px(Radii::MD))
            .bg(rgba_color(theme.menu_bg)).border_1().border_color(rgba_color(theme.menu_border))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if is_dark { 0.42 } else { 0.18 }),
                offset: point(px(0.0), px(3.0)),
                blur_radius: px(12.0),
                spread_radius: px(0.0),
            }])
            .font(ui_font()).flex().flex_col().gap(sp(8.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(bounds_probe("status-bar-toast", &self.ctx.bounds_registry))
            .child(
                div().w_full().flex().items_start().justify_between().gap(sp(8.0))
                    .child(
                        div().min_w_0().flex_1().flex().items_start().gap(sp(6.0))
                            .child(div().pt(sp(2.0)).child(codicon(icon_path, 14.0, hsla_color(icon_col))))
                            .child(div().min_w_0().flex_1().text_size(sp(12.0)).line_height(sp(17.0)).text_color(rgba_color(theme.text_primary)).child(SharedString::from(msg_text))),
                    )
                    .child(
                        div().id("status-toast-dismiss").cursor_pointer().size(sp(20.0)).rounded(px(Radii::SM))
                            .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                            .flex().items_center().justify_center()
                            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                                cx.stop_propagation();
                                this.notifications_open = false;
                                this.ctx.clear_status_notice();
                                cx.notify();
                            }))
                            .child(codicon(icon::CLOSE, 12.0, hsla_color(theme.text_muted))),
                    ),
            );
        if has_actions {
            card = card.child(div().w_full().flex().justify_end().child(actions_row));
        }
        deferred(div().absolute().bottom(sp(24.0)).right(sp(10.0)).child(card)).into_any_element()
    }
}

impl Render for StatusBarView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let palette = ThemePalette::from_tokens(theme);
        let is_dark = palette.is_dark;
        let window_active = window.is_window_active();
        let mode = self.ctx.mode();
        let cursor = self.ctx.cursor_status();
        let active_center_view = self.ctx.active_center_view();
        let active_sessions = self.ctx.list_active_sessions();
        let live_sessions: Vec<&ActiveSessionSnapshot> = active_sessions
            .iter()
            .filter(|s| s.activity != ActiveSessionActivity::Exited)
            .collect();
        let active_count = live_sessions.len();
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

        let active_host_id = self.ctx.active_host.read().map(|h| h.clone()).unwrap_or_default();
        let is_remote = !active_host_id.is_local();
        let host_label = if is_remote {
            self.ctx
                .remote_service
                .get_host(&active_host_id)
                .or_else(|| self.ctx.remote_service.resolve_host(active_host_id.as_str()))
                .map(|h| if !h.alias.is_empty() { h.alias } else if !h.name.is_empty() { h.name } else { h.hostname })
                .unwrap_or_else(|| active_host_id.0.clone())
        } else {
            "Local".to_owned()
        };

        let eff_zoom = effective_zoom(&self.ctx, window);
        let win_w = f32::from(window.bounds().size.width);
        let logical_width = if win_w > 1.0 { win_w / eff_zoom.max(0.5) } else { 1440.0 };
        let compact_bar = (win_w > 1.0 && win_w < 960.0)
            || eff_zoom >= 1.39
            || logical_width < 960.0;
        let ultra_compact = logical_width < 580.0;
        let suppress_tooltips = self.suppress_tooltips
            || self.notifications_open
            || self.ctx.workbench_overlay().is_some();

        let zoom_pct = format_zoom_percent(eff_zoom);
        let (err_cnt, warn_cnt) = self.ctx.problem_counts();
        let (basket_count, basket_files) = self.ctx.review_basket.read().map(|b| b.summary_counts()).unwrap_or((0, 0));

        let white = ColorRgba::from_rgb(0xFFFFFF);
        let status_bg = if window_active { theme.status_bar_bg } else if is_dark { ColorRgba::from_rgb(0x1F1F1F) } else { ColorRgba::from_rgb(0xF8F8F8) };
        let status_fg = if window_active { theme.status_bar_fg } else if is_dark { ColorRgba::from_rgb(0x9D9D9D) } else { ColorRgba::from_rgb(0x767676) };
        let status_hover_fg = if is_dark { ColorRgba::from_rgb(0xFFFFFF) } else { ColorRgba::from_rgb(0x000000) };
        let cloud_shortcut = shortcut_badge(CommandId::OpenCloudHosts);

        // Flush-left Remote / Mode box (official VS Code `statusBarItem.remoteBackground`: `#0078D4` Dark / `#005FB8` Light + `#FFFFFF` fg)
        let remote_bg = rgba_color(theme.status_bar_remote_bg);
        let remote_hover = palette.button_hover_bg();
        let remote_active = rgba_color(theme.toolbar_active_bg);
        let host_box = if is_remote {
            div().id("status-bar-host").debug_selector(|| "status-bar-host".to_owned())
                .relative().cursor_pointer().h_full()
                .max_w(sp(if ultra_compact { 34.0 } else if compact_bar { 140.0 } else { 200.0 })).px(sp(9.0))
                .flex_shrink_0().overflow_hidden().flex().items_center().gap(sp(5.0))
                .bg(remote_bg).hover(move |s| s.bg(remote_hover)).active(move |s| s.bg(remote_active))
                .text_color(rgba_color(white)).font_weight(FontWeight::MEDIUM)
                .when(!suppress_tooltips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        format!("Connected to SSH: {host_label} — Manage Cloud Hosts"),
                        Some(cloud_shortcut),
                        Arc::clone(&self.ctx),
                    ))
                })
                .on_mouse_down(MouseButton::Left, cx.listener(|_, _, w, cx| w.dispatch_action(Box::new(OpenCloudHosts), cx)))
                .child(bounds_probe("status-bar-host", &self.ctx.bounds_registry))
                .child(codicon(icon::REMOTE, ICON_BADGE_PX, hsla_color(white)))
                .when(!ultra_compact, |el| el.child(div().min_w_0().truncate().child(SharedString::from(format!("SSH: {host_label}")))))
        } else if mode == WorkbenchMode::Ade {
            div().id("status-bar-host").debug_selector(|| "status-bar-host".to_owned())
                .relative().cursor_pointer().h_full().px(sp(9.0)).flex_shrink_0()
                .flex().items_center().gap(sp(4.0)).bg(remote_bg)
                .hover(move |s| s.bg(remote_hover)).active(move |s| s.bg(remote_active)).text_color(rgba_color(white))
                .when(!suppress_tooltips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        "ADE Mode Active — Click to Open Cloud Hosts Studio",
                        Some(cloud_shortcut),
                        Arc::clone(&self.ctx),
                    ))
                })
                .on_mouse_down(MouseButton::Left, cx.listener(|_, _, w, cx| w.dispatch_action(Box::new(OpenCloudHosts), cx)))
                .child(bounds_probe("status-bar-host", &self.ctx.bounds_registry))
                .child(div().font_weight(FontWeight::MEDIUM).child("ADE"))
        } else {
            div().id("status-bar-host").debug_selector(|| "status-bar-host".to_owned())
                .relative().cursor_pointer().w(sp(34.0)).h_full().flex_shrink_0()
                .flex().items_center().justify_center().bg(remote_bg)
                .hover(move |s| s.bg(remote_hover)).active(move |s| s.bg(remote_active)).text_color(rgba_color(white))
                .when(!suppress_tooltips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        "Open Cloud Hosts Studio",
                        Some(cloud_shortcut),
                        Arc::clone(&self.ctx),
                    ))
                })
                .on_mouse_down(MouseButton::Left, cx.listener(|_, _, w, cx| w.dispatch_action(Box::new(OpenCloudHosts), cx)))
                .child(bounds_probe("status-bar-host", &self.ctx.bounds_registry))
                .child(codicon(icon::REMOTE, ICON_BADGE_PX, hsla_color(white)))
        };

        let mut left_zone = div().h_full().min_w_0().flex_1().overflow_hidden().flex().items_center().gap(sp(2.0)).child(host_box);
        if !cursor.git_branch.is_empty() && !ultra_compact {
            left_zone = left_zone.child(
                status_item_btn("status-bar-git-branch", "Inspect Git Changes (Multi-Diff)", Some(shortcut_badge(CommandId::OpenProjectMultiDiff)), theme, status_fg, status_hover_fg, &self.ctx, suppress_tooltips)
                    .max_w(sp(if compact_bar { 104.0 } else { 180.0 })).gap(sp(4.0))
                    .on_mouse_down(MouseButton::Left, cx.listener(|_, _, w, cx| w.dispatch_action(Box::new(OpenMultiDiff), cx)))
                    .child(codicon(icon::GIT_BRANCH, ICON_BADGE_PX, hsla_color(status_fg)))
                    .child(div().min_w_0().overflow_hidden().whitespace_nowrap().child(SharedString::from(cursor.git_branch.clone()))),
            );
        }

        let prob_tip = if err_cnt == 0 && warn_cnt == 0 {
            "No Problems — Toggle Problems Panel".to_owned()
        } else {
            format!("{err_cnt} Error(s), {warn_cnt} Warning(s) — Toggle Problems Panel")
        };
        let err_fg = if err_cnt > 0 {
            theme.status_error.ensure_min_contrast(status_bg, 4.5)
        } else {
            status_fg
        };
        let warn_fg = if warn_cnt > 0 {
            theme.status_waiting.ensure_min_contrast(status_bg, 4.5)
        } else {
            status_fg
        };
        left_zone = left_zone.child(
            status_item_btn("status-bar-problems", prob_tip, Some(if cfg!(target_os = "macos") { "⇧⌘M" } else { "Ctrl+Shift+M" }.to_owned()), theme, status_fg, status_hover_fg, &self.ctx, suppress_tooltips)
                .gap(sp(6.0))
                .on_mouse_down(MouseButton::Left, cx.listener(|_, _, w, cx| w.dispatch_action(Box::new(ToggleProblemsPanel), cx)))
                .child(div().flex().items_center().gap(sp(2.5)).text_color(rgba_color(err_fg)).child(codicon(icon::ERROR, ICON_BADGE_PX, hsla_color(err_fg))).child(SharedString::from(err_cnt.to_string())))
                .child(div().flex().items_center().gap(sp(2.5)).text_color(rgba_color(warn_fg)).child(codicon(icon::WARNING, ICON_BADGE_PX, hsla_color(warn_fg))).child(SharedString::from(warn_cnt.to_string()))),
        );

        if basket_count > 0 && !compact_bar {
            let tip = format!("{basket_count} review note(s) across {basket_files} file(s) — Manage Diff Review Basket");
            left_zone = left_zone.child(
                status_item_btn("status-bar-review-basket", tip, Some("⇧⌥⌘B".to_owned()), theme, status_fg, status_hover_fg, &self.ctx, suppress_tooltips)
                    .gap(sp(4.0))
                    .on_mouse_down(MouseButton::Left, cx.listener(|_, _, w, cx| w.dispatch_action(Box::new(ManageDiffReviewBasket), cx)))
                    .child(codicon(icon::GIT_COMPARE, ICON_BADGE_PX, hsla_color(status_fg)))
                    .child(SharedString::from(format!("Review ({basket_count})"))),
            );
        }

        // Right Zone (`min_w_0 overflow_hidden`; gracefully hides lower-priority metadata when narrow / >=140% zoom)
        let mut right_zone = div()
            .h_full().min_w_0().flex_shrink_0().overflow_hidden().flex().items_center().justify_end()
            .gap(sp(1.0)).pr(sp(4.0)).whitespace_nowrap();
        let text_document_active = self.ctx.doc_store.active_document()
            .and_then(|id| self.ctx.doc_store.get(&id))
            .is_some_and(|doc| doc.read().is_ok_and(|doc| doc.image_format().is_none()));
        match &active_center_view {
            CenterViewKind::Editor if text_document_active => {
                right_zone = right_zone.child(
                    status_item_btn("status-ln-col", "Go to Line/Column", Some(shortcut_badge(CommandId::GoToLine)), theme, status_fg, status_hover_fg, &self.ctx, suppress_tooltips)
                        .on_mouse_down(MouseButton::Left, cx.listener(|_, _, w, cx| {
                            w.dispatch_action(Box::new(GoToLine), cx);
                        }))
                        .child(SharedString::from(cursor.cursor_label())),
                );
                if !compact_bar {
                    right_zone = right_zone
                        .child(
                            status_item_btn("status-bar-indent", "Select Indentation (Spaces / Tabs)", None, theme, status_fg, status_hover_fg, &self.ctx, suppress_tooltips)
                                .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                                    this.ctx.cycle_editor_indentation();
                                    cx.notify();
                                }))
                                .child(SharedString::from(cursor.indent_label())),
                        )
                        .child(
                            status_item_btn("status-bar-encoding", "Reload File from Disk", None, theme, status_fg, status_hover_fg, &self.ctx, suppress_tooltips)
                                .on_mouse_down(MouseButton::Left, cx.listener(|_, _, w, cx| w.dispatch_action(Box::new(ReloadFileFromDisk), cx)))
                                .child(SharedString::from(cursor.encoding.clone())),
                        )
                        .child(
                            status_item_btn("status-eol", "Toggle End of Line (LF ⇄ CRLF)", None, theme, status_fg, status_hover_fg, &self.ctx, suppress_tooltips)
                                .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                                    if let Some(doc_id) = this.ctx.doc_store.active_document()
                                        && let Some(buf_lock) = this.ctx.doc_store.get(&doc_id)
                                        && let Ok(mut buf) = buf_lock.write()
                                    {
                                        let next = match buf.line_ending() {
                                            LineEnding::Lf => LineEnding::CrLf,
                                            LineEnding::CrLf => LineEnding::Lf,
                                        };
                                        buf.set_line_ending(next);
                                        drop(buf);
                                        if let Ok(mut ui) = this.ctx.ui_state.write() {
                                            ui.cursor_status.eol = if next == LineEnding::Lf { "LF" } else { "CRLF" }.to_owned();
                                        }
                                        this.ctx.cursor_signal.notify();
                                        this.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                                        cx.notify();
                                    }
                                }))
                                .child(SharedString::from(cursor.eol.clone())),
                        )
                        .child(
                            div().id("status-language").debug_selector(|| "status-language".to_owned())
                                .h_full().px(sp(6.5)).flex_shrink_0().flex().items_center()
                                .whitespace_nowrap().text_color(rgba_color(status_fg))
                                .child(SharedString::from(cursor.language.clone())),
                        );
                }
            }
            CenterViewKind::Session { session_id } if !ultra_compact => {
                right_zone = right_zone.child(self.render_active_session_segment(
                    session_id, &active_sessions, theme, status_fg, status_hover_fg, suppress_tooltips, cx,
                ));
            }
            _ => {}
        }

        if mode == WorkbenchMode::Ade || active_count > 0 || (ultra_compact && matches!(&active_center_view, CenterViewKind::Session { .. })) {
            let active_dot_col = if running_count > 0 {
                theme.status_running
            } else if waiting_count > 0 {
                theme.status_waiting
            } else if active_count > 0 {
                theme.status_idle
            } else {
                theme.text_muted
            };
            let active_label = if ultra_compact {
                active_count.to_string()
            } else if running_count > 0 && running_count == active_count {
                format!("{running_count} Running")
            } else if running_count > 0 && !compact_bar {
                format!("{running_count}/{active_count} Active")
            } else if waiting_count > 0 && running_count == 0 {
                format!("{waiting_count} Waiting")
            } else {
                format!("{active_count} Active")
            };
            let active_tip = format!(
                "{running_count} Running, {waiting_count} Needs Input, {active_count} Total Active — Click to Focus Active Sessions Deck"
            );
            right_zone = right_zone.child(
                status_item_btn(
                    "status-bar-active-agents", active_tip,
                    Some(if cfg!(target_os = "macos") { "⌥⌘E" } else { "Alt+Ctrl+E" }.to_owned()), theme, status_fg, status_hover_fg, &self.ctx, suppress_tooltips,
                )
                .relative().gap(sp(4.5))
                .on_mouse_down(MouseButton::Left, cx.listener(|_, _, w, cx| w.dispatch_action(Box::new(FocusActiveSessions), cx)))
                .child(bounds_probe("status-bar-active-agents", &self.ctx.bounds_registry))
                .child(status_dot(active_dot_col, 6.0))
                .child(SharedString::from(active_label)),
            );
        } else {
            self.ctx.bounds_registry.remove_bounds("status-bar-active-agents");
        }

        if zoom_pct != 100 {
            let zoom_icon = if zoom_pct > 100 { icon::ZOOM_IN } else { icon::ZOOM_OUT };
            let zoom_eff_bg = theme.status_bar_prominent_bg.blend_over(status_bg);
            let zoom_fg = status_fg.ensure_min_contrast(zoom_eff_bg, 4.8);
            right_zone = right_zone.child(
                status_item_btn("status-bar-zoom-badge", "UI Zoom Level — Click to Reset to 100%", Some(shortcut_badge(CommandId::ZoomReset)), theme, zoom_fg, status_hover_fg, &self.ctx, suppress_tooltips)
                    .relative().gap(sp(3.5)).bg(rgba_color(theme.status_bar_prominent_bg)).font_weight(FontWeight::MEDIUM)
                    .on_mouse_down(MouseButton::Left, cx.listener(|_, _, w, cx| w.dispatch_action(Box::new(ZoomReset), cx)))
                    .child(bounds_probe("status-bar-zoom-badge", &self.ctx.bounds_registry))
                    .child(codicon(zoom_icon, ICON_BADGE_PX, hsla_color(zoom_fg)))
                    .child(SharedString::from(format!("{zoom_pct}%"))),
            );
        } else {
            self.ctx.bounds_registry.remove_bounds("status-bar-zoom-badge");
        }

        let active_notice = self.ctx.status_notice();
        if let Some(ref notice) = active_notice {
            self.ensure_notice_auto_dismiss(notice, cx);
        } else {
            self.scheduled_notice_id = None;
        }
        let has_notice = active_notice.is_some();
        let bell_col = match &active_notice {
            Some(n) if n.is_error => theme.status_error.ensure_min_contrast(status_bg, 4.5),
            _ => theme.accent.ensure_min_contrast(status_bg, 4.5),
        };
        let bell_tip = match &active_notice {
            Some(n) => format!("{} — Click to View / Dismiss", n.message),
            None => "No Notifications".to_owned(),
        };
        let mut bell = status_item_btn("status-notifications", bell_tip, None, theme, status_fg, status_hover_fg, &self.ctx, suppress_tooltips)
            .relative()
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                if this.ctx.status_notice().is_some() {
                    this.notifications_open = false;
                    this.ctx.clear_status_notice();
                } else {
                    this.notifications_open = !this.notifications_open;
                }
                cx.notify();
            }))
            .child(codicon(icon::BELL, ICON_BADGE_PX, hsla_color(if has_notice { bell_col } else { status_fg })));
        if has_notice {
            bell = bell.child(div().absolute().top(sp(4.0)).right(sp(4.0)).size(sp(5.0)).rounded_full().bg(rgba_color(bell_col)));
        }
        right_zone = right_zone.child(bell);

        let show_toast = self.notifications_open || active_notice.is_some();
        let interactive_toast = self.notifications_open
            || active_notice
                .as_ref()
                .is_some_and(|n| n.undo_label.is_some() || n.secondary_label.is_some());
        self.set_toast_occluding(show_toast && interactive_toast);
        if !show_toast {
            self.ctx.bounds_registry.remove_bounds("status-bar-toast");
        }

        let mut root = div()
            .id("status-bar-root").debug_selector(|| "status-bar-root".to_owned())
            .relative().font(ui_font()).w_full().h(sp(STATUS_BAR_HEIGHT)).flex_shrink_0().overflow_hidden()
            .bg(rgba_color(status_bg)).border_t_1().border_color(palette.border_subtle())
            .text_size(sp(12.0)).text_color(rgba_color(status_fg))
            .flex().items_center().justify_between().gap(sp(8.0))
            .child(bounds_probe("status-bar-root", &self.ctx.bounds_registry))
            .child(left_zone)
            .child(right_zone);
        if show_toast {
            root = root.child(self.render_notice_toast(active_notice.as_ref(), theme, cx));
        }
        root
    }
}

#[allow(clippy::too_many_arguments)]
fn status_item_btn(
    id: &'static str,
    tooltip_label: impl Into<String>,
    shortcut: Option<String>,
    theme: ThemeTokens,
    fg: ColorRgba,
    hover_fg: ColorRgba,
    ctx: &Arc<WorkbenchContext>,
    suppress_tooltips: bool,
) -> Stateful<Div> {
    div()
        .id(id).debug_selector(move || id.to_owned())
        .cursor_pointer().h_full().px(sp(6.5)).flex_shrink_0()
        .flex().items_center().whitespace_nowrap()
        .text_color(rgba_color(fg))
        .hover(move |s| s.bg(rgba_color(theme.status_bar_hover_bg)).text_color(rgba_color(hover_fg)))
        .active(move |s| s.bg(rgba_color(theme.toolbar_active_bg)))
        .when(!suppress_tooltips, |el| {
            el.tooltip(chrome_tooltip_live(tooltip_label, shortcut, Arc::clone(ctx)))
        })
}

fn basename_or_local(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("Local")
        .to_owned()
}
