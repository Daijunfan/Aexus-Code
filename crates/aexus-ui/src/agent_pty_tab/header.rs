//! Slim `28px` Native Context Strip, double-click inline rename, and empty/error states
//! for Main-Area Native Coding Agent PTY Tabs (`ux_spec.md` §3.2).

use std::path::Path;
use std::sync::Arc;

use aexus_contract::{ActiveSessionActivity, EngineKind, SessionId, SessionState, SessionSummary};
use aexus_design::ColorRgba;
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, FontWeight, MouseButton, MouseDownEvent, SharedString, Window, div, px,
    rgb,
};

use crate::assets::{
    chrome_tooltip_live, codicon, color_svg_icon, engine_icon_path, icon, os_icon_path,
};
use crate::components::{NativeTextInput, TextInputEvent, TextInputOptions, status_dot};
use crate::state::WebviewTabStatus;
use crate::theme::{
    ICON_BADGE_PX, ICON_ROW_PX, ICON_TOOLBAR_PX, ThemePalette, hsla_color, rgba_color, sp, ui_font,
};

use super::lifecycle::live_icon_button;
use super::{
    AGENT_CONTEXT_STRIP_HEIGHT, ActiveAgentMeta, AgentMenuState, AgentPtyTabHost, bounds_probe,
    secondary_button_colors,
};

/// Returns `(status_dot_color, concise_label)` for the slim `28px` context strip indicator.
pub(super) fn context_strip_status(
    meta: &ActiveAgentMeta,
    palette: &ThemePalette,
) -> (ColorRgba, String) {
    let t = &palette.tokens;
    if !meta.running || meta.activity == ActiveSessionActivity::Exited {
        let label = match meta.exit_code {
            Some(code) => format!("Exited ({code})"),
            None => "Exited".to_owned(),
        };
        let color = if meta.exit_code.is_some_and(|c| c != 0) {
            t.status_error
        } else {
            t.text_muted
        };
        return (color, label);
    }
    match meta.activity {
        ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming => {
            (t.status_running, "Running".to_owned())
        }
        ActiveSessionActivity::NeedsAttention => (t.status_waiting, "Needs Input".to_owned()),
        ActiveSessionActivity::WaitingInput => (t.status_idle, "Ready".to_owned()),
        ActiveSessionActivity::Exited => (t.text_muted, "Exited".to_owned()),
    }
}

impl AgentPtyTabHost {
    pub(super) fn resolve_session_meta(&self, session_id: &SessionId) -> Option<ActiveAgentMeta> {
        let active_snap = self
            .ctx
            .list_active_sessions()
            .into_iter()
            .find(|s| &s.session_id == session_id);
        let cached: Option<SessionSummary> = self
            .ctx
            .cached_sessions()
            .iter()
            .find(|s| &s.id == session_id)
            .cloned();

        let custom_title = cached
            .as_ref()
            .and_then(|c| c.custom_title.as_deref())
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(ToOwned::to_owned);
        let (title, engine, host, cwd, workspace_id, ws_name, source_path) =
            if let Some(ref a) = active_snap {
                (
                    custom_title.unwrap_or_else(|| {
                        cached
                            .as_ref()
                            .map(|c| c.effective_title().to_owned())
                            .filter(|t| !t.trim().is_empty())
                            .unwrap_or_else(|| a.title.clone())
                    }),
                    a.engine,
                    a.host.clone(),
                    a.cwd.clone(),
                    a.workspace_id
                        .clone()
                        .or_else(|| cached.as_ref().and_then(|c| c.workspace_id.clone())),
                    a.workspace_name.clone(),
                    cached.as_ref().and_then(|c| c.source_path.clone()),
                )
            } else if let Some(ref c) = cached {
                (
                    c.effective_title().to_owned(),
                    c.engine,
                    c.host.clone(),
                    c.cwd.clone(),
                    c.workspace_id.clone(),
                    None,
                    c.source_path.clone(),
                )
            } else {
                return None;
            };

        let host_alias = (!host.is_local()).then(|| {
            self.ctx
                .remote_service
                .get_host(&host)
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
        });

        let cwd_trimmed = cwd.trim();
        let project_name = ws_name
            .or_else(|| {
                self.ctx
                    .resolve_workspace_for_session(&host, &cwd, workspace_id.as_ref())
                    .map(|w| w.name)
            })
            .or_else(|| {
                (cwd_trimmed.is_empty() || cwd_trimmed == ".")
                    .then(|| {
                        let active_id = self.ctx.active_workspace_id()?;
                        self.ctx
                            .workspaces()
                            .into_iter()
                            .find(|w| w.id == active_id)
                            .map(|w| w.name)
                    })
                    .flatten()
            })
            .or_else(|| {
                Path::new(cwd_trimmed)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|s| !s.is_empty() && *s != ".")
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_else(|| "Workspace".to_owned());

        let summary_running = cached.as_ref().is_some_and(|c| {
            c.state == SessionState::Running || self.ctx.session_manager.external_session_running(c)
        });
        let term_summary = self
            .lookup_terminal_id(session_id)
            .and_then(|tid| self.ctx.terminal_registry.read().ok()?.get(&tid));
        let pid = term_summary
            .as_ref()
            .and_then(|t| t.pid)
            .or_else(|| active_snap.as_ref().and_then(|a| a.pid))
            .or_else(|| cached.as_ref().and_then(|c| c.pid))
            .or_else(|| {
                cached
                    .as_ref()
                    .and_then(|c| self.ctx.session_manager.external_session_pid(c))
            });
        let (terminal_id, running, exit_code) = match term_summary {
            Some(t) => (Some(t.id), t.running, t.exit_code),
            None => (
                active_snap.as_ref().and_then(|a| a.terminal_id.clone()),
                summary_running
                    || active_snap
                        .as_ref()
                        .is_some_and(|a| a.activity != ActiveSessionActivity::Exited),
                active_snap.as_ref().and_then(|a| a.exit_code),
            ),
        };
        let activity = if summary_running
            && active_snap.as_ref().is_none_or(|a| {
                matches!(
                    a.activity,
                    ActiveSessionActivity::WaitingInput | ActiveSessionActivity::Exited
                )
            })
        {
            ActiveSessionActivity::Streaming
        } else {
            active_snap.map(|a| a.activity).unwrap_or(if running {
                ActiveSessionActivity::WaitingInput
            } else {
                ActiveSessionActivity::Exited
            })
        };

        Some(ActiveAgentMeta {
            session_id: session_id.clone(),
            title,
            engine,
            host,
            host_alias,
            cwd,
            workspace_id,
            project_name,
            source_path,
            terminal_id,
            pid,
            running,
            exit_code,
            activity,
        })
    }

    /// Starts a rename on the exact active center session (used by tab context menus).
    pub(crate) fn begin_session_rename(
        &mut self,
        session_id: SessionId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.active_session_id().as_ref() != Some(&session_id) {
            return;
        }
        if let Some(meta) = self.resolve_session_meta(&session_id) {
            self.start_inline_rename(session_id, meta.title, window, cx);
        }
    }

    pub(super) fn start_inline_rename(
        &mut self,
        session_id: SessionId,
        current_title: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.active_session_id().as_ref() != Some(&session_id) {
            return;
        }
        self.reset_find_session(cx);
        self.reset_inline_rename_state();
        let theme = self.ctx.theme();
        let ctx_theme = Arc::clone(&self.ctx);
        let opts = TextInputOptions::inline_rename("agent-pty-rename-input")
            .debug_selector("agent-pty-rename-input")
            .placeholder("Session title…");
        let input = cx.new(|cx| {
            NativeTextInput::new(opts, theme, cx)
                .with_initial_text(current_title)
                .with_theme_provider(Arc::new(move || ctx_theme.theme()))
        });
        input.update(cx, |inp, cx| inp.select_all(cx));
        self.pending_focus_rename = true;
        self.rename_focus_acquired = false;

        let sub = cx.subscribe_in(
            &input,
            window,
            |this, _emitter, event: &TextInputEvent, window, cx| match event {
                TextInputEvent::Focused => {
                    this.rename_focus_acquired = true;
                    this.pending_focus_rename = false;
                }
                TextInputEvent::Submitted(val) => {
                    this.commit_inline_rename(Some(val.clone()), true, window, cx);
                }
                TextInputEvent::Cancelled => this.cancel_inline_rename(window, cx),
                TextInputEvent::Blurred
                    if this.renaming_session.is_some() && this.rename_focus_acquired =>
                {
                    let text = this.rename_input.as_ref().map(|e| e.read(cx).text().to_owned());
                    this.commit_inline_rename(text, false, window, cx);
                }
                _ => {}
            },
        );

        self.renaming_session = Some(session_id);
        self.rename_input = Some(input);
        self.rename_sub = Some(sub);
        cx.notify();
    }

    pub(super) fn commit_inline_rename(
        &mut self,
        value: Option<String>,
        restore_focus: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(sid) = self.renaming_session.clone() else {
            return;
        };
        self.reset_inline_rename_state();
        if let Some(raw) = value {
            let trimmed = raw.trim().to_owned();
            let reset = trimmed.is_empty();
            if let Err(err) = self.ctx.rename_session(&sid, trimmed, reset) {
                self.ctx.set_status_notice(format!("Rename failed: {err}"), true);
            }
        }
        if restore_focus && self.active_session_id().as_ref() == Some(&sid) {
            self.focus_active_pty(window, cx);
        }
        cx.notify();
    }

    pub(super) fn reset_inline_rename_state(&mut self) {
        self.pending_focus_rename = false;
        self.rename_focus_acquired = false;
        self.renaming_session = None;
        self.rename_sub = None;
        self.rename_input = None;
    }

    pub(super) fn cancel_inline_rename(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let restore_focus = self.renaming_session.is_some()
            && self.renaming_session == self.active_session_id();
        self.reset_inline_rename_state();
        if restore_focus {
            self.focus_active_pty(window, cx);
        }
        cx.notify();
    }

    pub(super) fn render_context_strip(
        &self,
        meta: &ActiveAgentMeta,
        palette: &ThemePalette,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = palette.tokens;
        let is_dark = palette.is_dark;
        let suppress_tips = self.suppress_tooltips();
        let engine_svg = engine_icon_path(meta.engine, is_dark);
        let os_svg = os_icon_path(self.ctx.resolve_os_icon_for_host(&meta.host), is_dark);
        let project_caption = match &meta.host_alias {
            Some(alias) if !alias.is_empty() => format!("{} · {}", meta.project_name, alias),
            _ => meta.project_name.clone(),
        };

        let is_renaming = self.renaming_session.as_ref() == Some(&meta.session_id);
        let sid_rename = meta.session_id.clone();
        let title_rename = meta.title.clone();
        let title_slot: AnyElement = if is_renaming
            && let Some(ref input_entity) = self.rename_input
        {
            div()
                .min_w(sp(120.0))
                .max_w(sp(260.0))
                .flex_shrink_0()
                .child(input_entity.clone())
                .into_any_element()
        } else {
            let hover_bg = rgba_color(theme.toolbar_hover_bg);
            let ctx_title_tip = Arc::clone(&self.ctx);
            div()
                .id("agent-pty-strip-title")
                .debug_selector(|| "agent-pty-strip-title".to_owned())
                .flex_1()
                .min_w(sp(96.0))
                .h(sp(22.0))
                .px(sp(5.0))
                .rounded(px(3.0))
                .flex()
                .items_center()
                .cursor_pointer()
                .hover(move |s| s.bg(hover_bg))
                .when(!suppress_tips, move |el| {
                    el.tooltip(chrome_tooltip_live(
                        "Double-click to rename session",
                        None,
                        ctx_title_tip,
                    ))
                })
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                        if ev.click_count >= 2 {
                            cx.stop_propagation();
                            this.start_inline_rename(
                                sid_rename.clone(),
                                title_rename.clone(),
                                window,
                                cx,
                            );
                        }
                    }),
                )
                .overflow_hidden()
                .whitespace_nowrap()
                .text_size(sp(12.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(palette.text_strong())
                .child(div().min_w_0().truncate().child(meta.title.clone()))
                .into_any_element()
        };

        let proj_chip_bg = rgba_color(if is_dark {
            ColorRgba::from_rgb(0x2B2B2B)
        } else {
            ColorRgba::from_rgb(0xEFEFEF)
        });
        let left_cluster = div()
            .min_w_0()
            .flex_1()
            .flex()
            .items_center()
            .gap(sp(5.0))
            .overflow_hidden()
            .child(color_svg_icon(engine_svg, ICON_ROW_PX))
            .child(
                div()
                    .flex_shrink_0()
                    .whitespace_nowrap()
                    .text_size(sp(12.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(palette.text_primary())
                    .child(meta.engine.display_name()),
            )
            .child(codicon(
                icon::CHEVRON_RIGHT,
                ICON_BADGE_PX,
                hsla_color(theme.text_muted),
            ))
            .child(title_slot)
            .child(
                div()
                    .ml(sp(4.0))
                    .min_w_0()
                    .max_w(sp(180.0))
                    .h(sp(20.0))
                    .px(sp(6.0))
                    .rounded(px(3.0))
                    .bg(proj_chip_bg)
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .overflow_hidden()
                    .child(color_svg_icon(os_svg, ICON_BADGE_PX))
                    .child(
                        div()
                            .min_w_0()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_size(sp(12.0))
                            .text_color(palette.text_secondary())
                            .child(project_caption),
                    ),
            );

        let is_webview = self.ctx.is_session_using_webview(&meta.session_id);
        let read_only = self.ctx.is_codex_read_only_tab(&meta.session_id);
        let (dot_color, status_label) = if self
            .last_spawn_error
            .as_ref()
            .is_some_and(|(sid, _)| sid == &meta.session_id)
        {
            (theme.status_error, "Error".to_owned())
        } else if is_webview {
            match self
                .ctx
                .webview_bridge()
                .map(|b| b.session_status(&meta.session_id))
                .unwrap_or(WebviewTabStatus::Idle)
            {
                WebviewTabStatus::Loading | WebviewTabStatus::Idle => {
                    if matches!(
                        meta.activity,
                        ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming
                    ) {
                        (theme.status_running, "Running".to_owned())
                    } else {
                        (theme.status_running, "Loading".to_owned())
                    }
                }
                WebviewTabStatus::Error(_) => (theme.status_error, "Error".to_owned()),
                WebviewTabStatus::Ready { .. } => match meta.activity {
                    ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming => (
                        theme.status_running,
                        if read_only {
                            "Running · External".to_owned()
                        } else {
                            "Running".to_owned()
                        },
                    ),
                    ActiveSessionActivity::NeedsAttention => {
                        (theme.status_waiting, "Needs Input".to_owned())
                    }
                    ActiveSessionActivity::WaitingInput => (
                        if read_only && !meta.running {
                            theme.text_muted
                        } else {
                            theme.status_idle
                        },
                        if read_only {
                            "Read-Only".to_owned()
                        } else {
                            "Ready".to_owned()
                        },
                    ),
                    ActiveSessionActivity::Exited => {
                        if read_only {
                            (theme.text_muted, "Read-Only".to_owned())
                        } else {
                            (theme.status_idle, "Ready".to_owned())
                        }
                    }
                },
            }
        } else {
            context_strip_status(meta, palette)
        };
        let status_display = match meta.pid {
            Some(pid)
                if matches!(
                    meta.activity,
                    ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming
                ) =>
            {
                format!("{status_label} · PID {pid}")
            }
            _ => status_label,
        };

        let is_running_badge = dot_color == theme.status_running;
        let is_error_badge = dot_color == theme.status_error;
        let is_warn_badge = dot_color == theme.status_waiting;
        let (visual_dot, badge_bg, badge_border, badge_fg) = if is_running_badge {
            // Official VS Code ports.iconRunningProcessForeground / gutter green — crisp high contrast
            let live_green = ColorRgba::from_rgb(if is_dark { 0x3FB950 } else { 0x1A7F37 });
            (
                live_green,
                rgba_color(ColorRgba::from_rgb_alpha(
                    0x2EA043,
                    if is_dark { 0.16 } else { 0.12 },
                )),
                rgba_color(ColorRgba::from_rgb_alpha(
                    0x3FB950,
                    if is_dark { 0.40 } else { 0.30 },
                )),
                palette.text_strong(),
            )
        } else if is_error_badge {
            (
                theme.status_error,
                rgba_color(theme.status_error.with_alpha(if is_dark { 0.16 } else { 0.10 })),
                rgba_color(theme.status_error.with_alpha(0.38)),
                palette.text_strong(),
            )
        } else if is_warn_badge {
            (
                theme.status_waiting,
                rgba_color(theme.status_waiting.with_alpha(if is_dark { 0.16 } else { 0.12 })),
                rgba_color(theme.status_waiting.with_alpha(0.38)),
                palette.text_strong(),
            )
        } else {
            (
                dot_color,
                rgba_color(if is_dark {
                    ColorRgba::from_rgb(0x2B2B2B)
                } else {
                    ColorRgba::from_rgb(0xEFEFEF)
                }),
                palette.border_subtle(),
                palette.text_primary(),
            )
        };

        let status_indicator = div()
            .id("agent-pty-strip-status")
            .debug_selector(|| "agent-pty-strip-status".to_owned())
            .flex_shrink_0()
            .h(sp(20.0))
            .px(sp(7.0))
            .mr(sp(4.0))
            .rounded(px(3.0))
            .bg(badge_bg)
            .border_1()
            .border_color(badge_border)
            .flex()
            .items_center()
            .gap(sp(5.0))
            .child(status_dot(visual_dot, 6.0))
            .child(
                div()
                    .whitespace_nowrap()
                    .text_size(sp(12.0))
                    .font_weight(if is_running_badge {
                        FontWeight::MEDIUM
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(badge_fg)
                    .child(SharedString::from(status_display)),
            );

        let meta_diff = meta.clone();
        let diff_btn = live_icon_button(
            "agent-pty-view-changes-btn",
            icon::GIT_COMPARE,
            ICON_TOOLBAR_PX,
            22.0,
            theme.text_primary,
            "View Project Changes (Multi-Diff)",
            None,
            &theme,
            &self.ctx,
            suppress_tips,
            cx.listener(move |this, _, _, _| this.open_session_project_changes(&meta_diff)),
        );
        let meta_shell = meta.clone();
        let shell_btn = live_icon_button(
            "agent-pty-open-shell-btn",
            icon::TERMINAL,
            ICON_TOOLBAR_PX,
            22.0,
            theme.text_primary,
            "Open Shell Terminal in Project Directory",
            None,
            &theme,
            &self.ctx,
            suppress_tips,
            cx.listener(move |this, _, _, _| this.open_session_shell(&meta_shell)),
        );

        let sid_more = meta.session_id.clone();
        let more_hover = rgba_color(theme.toolbar_hover_bg);
        let more_active = rgba_color(theme.toolbar_active_bg);
        let ctx_more_tip = Arc::clone(&self.ctx);
        let more_btn = div()
            .id("agent-pty-more-btn")
            .debug_selector(|| "agent-pty-more-btn".to_owned())
            .size(sp(22.0))
            .rounded(px(4.0))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .cursor_pointer()
            .hover(move |s| s.bg(more_hover))
            .active(move |s| s.bg(more_active))
            .when(!suppress_tips, move |el| {
                el.tooltip(chrome_tooltip_live("More Session Actions…", None, ctx_more_tip))
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, _window, cx| {
                    cx.stop_propagation();
                    this.active_menu = Some(AgentMenuState::HeaderMore {
                        session_id: sid_more.clone(),
                        anchor: ev.position,
                    });
                    cx.notify();
                }),
            )
            .child(codicon(icon::ELLIPSIS, ICON_TOOLBAR_PX, hsla_color(theme.text_primary)));

        let mut right_cluster = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(sp(2.0))
            .child(status_indicator);

        let can_switch_to_cli = is_webview && !read_only;
        let can_switch_to_webview = !is_webview && self.ctx.can_session_use_webview(&meta.session_id);
        if can_switch_to_cli || can_switch_to_webview {
            let sid_mode = meta.session_id.clone();
            let to_cli = can_switch_to_cli;
            let (chip_bg, chip_border, chip_hover) = secondary_button_colors(palette);
            let chip_active = rgba_color(theme.toolbar_active_bg);
            let ctx_mode_tip = Arc::clone(&self.ctx);
            let mode_chip = div()
                .id("agent-surface-mode-btn")
                .debug_selector(|| "agent-surface-mode-btn".to_owned())
                .relative()
                .h(sp(22.0))
                .px(sp(8.0))
                .mr(sp(2.0))
                .rounded(px(4.0))
                .bg(chip_bg)
                .border_1()
                .border_color(chip_border)
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(sp(4.0))
                .cursor_pointer()
                .hover(move |s| s.bg(chip_hover))
                .active(move |s| s.bg(chip_active))
                .when(!suppress_tips, move |el| {
                    el.tooltip(chrome_tooltip_live(
                        if to_cli {
                            "Switch Session to CLI Terminal"
                        } else {
                            "Switch Session to Extension Webview"
                        },
                        None,
                        ctx_mode_tip,
                    ))
                })
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |this, _, window, cx| {
                    cx.stop_propagation();
                    this.ctx.set_session_cli_terminal_mode(&sid_mode, to_cli);
                    this.open_or_focus_session(sid_mode.clone(), window, cx);
                }))
                .child(bounds_probe(
                    self.ctx.bounds_registry.clone(),
                    "agent-surface-mode-btn",
                ))
                .child(codicon(
                    if to_cli { icon::TERMINAL } else { icon::SPARKLE },
                    ICON_BADGE_PX,
                    hsla_color(theme.text_primary),
                ))
                .child(
                    div()
                        .text_size(sp(12.0))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(palette.text_primary())
                        .child(if to_cli { "CLI" } else { "WebView" }),
                );
            right_cluster = right_cluster.child(mode_chip);
        } else {
            self.ctx
                .bounds_registry
                .remove_bounds("agent-surface-mode-btn");
        }

        if is_webview {
            if read_only
                && cfg!(any(target_os = "macos", target_os = "windows"))
                && let Some(native_id) = self
                    .ctx
                    .cached_sessions()
                    .iter()
                    .find(|s| s.id == meta.session_id)
                    .and_then(|s| s.external_session_id.as_deref())
                    .and_then(|id| uuid::Uuid::parse_str(id).ok())
            {
                right_cluster = right_cluster.child(live_icon_button(
                    "agent-codex-open-desktop-btn",
                    icon::LINK_EXTERNAL,
                    ICON_TOOLBAR_PX,
                    22.0,
                    theme.text_primary,
                    "Open in Codex",
                    None,
                    &theme,
                    &self.ctx,
                    suppress_tips,
                    move |_, _, _| crate::components::platform_open::open_codex_thread(native_id),
                ));
            }
            let sid_reload = meta.session_id.clone();
            let reload_label = if self.ctx.can_resume_read_only_codex(&sid_reload) {
                "Resume in ADE"
            } else if read_only {
                "Reconnect to Codex"
            } else {
                "Reload Extension Webview"
            };
            right_cluster = right_cluster.child(live_icon_button(
                "agent-webview-reload-btn",
                icon::REFRESH,
                ICON_TOOLBAR_PX,
                22.0,
                theme.text_primary,
                reload_label,
                None,
                &theme,
                &self.ctx,
                suppress_tips,
                cx.listener(move |this, _, _, cx| this.reload_webview_session(&sid_reload, cx)),
            ));
        } else {
            let sid_int = meta.session_id.clone();
            let can_int = meta.running;
            let int_hover = rgba_color(theme.toolbar_hover_bg);
            let int_active = rgba_color(theme.toolbar_active_bg);
            let ctx_int_tip = Arc::clone(&self.ctx);
            let interrupt_btn = div()
                .id("agent-pty-interrupt-btn")
                .debug_selector(|| "agent-pty-interrupt-btn".to_owned())
                .relative()
                .size(sp(22.0))
                .rounded(px(4.0))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .when(can_int, |el| {
                    el.cursor_pointer()
                        .hover(move |s| s.bg(int_hover))
                        .active(move |s| s.bg(int_active))
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            if let Err(err) = this.ctx.interrupt_session(&sid_int) {
                                this.ctx.set_status_notice(format!("Interrupt failed: {err}"), true);
                            }
                            cx.notify();
                        }))
                })
                .when(!suppress_tips, move |el| {
                    el.tooltip(chrome_tooltip_live(
                        if can_int {
                            "Interrupt Agent Process"
                        } else {
                            "Agent Process Not Running"
                        },
                        can_int.then(|| "Ctrl+C".to_owned()),
                        ctx_int_tip,
                    ))
                })
                .child(bounds_probe(
                    self.ctx.bounds_registry.clone(),
                    "agent-pty-interrupt-btn",
                ))
                .child(codicon(
                    icon::DEBUG_STOP,
                    ICON_TOOLBAR_PX,
                    hsla_color(if can_int {
                        theme.text_primary
                    } else {
                        theme.text_muted.with_alpha(0.50)
                    }),
                ));
            let sid_restart = meta.session_id.clone();
            let restart_btn = div()
                .relative()
                .flex_shrink_0()
                .child(bounds_probe(
                    self.ctx.bounds_registry.clone(),
                    "agent-pty-restart-btn",
                ))
                .child(live_icon_button(
                    "agent-pty-restart-btn",
                    icon::DEBUG_RESTART,
                    ICON_TOOLBAR_PX,
                    22.0,
                    theme.text_primary,
                    "Restart / Resume Session",
                    None,
                    &theme,
                    &self.ctx,
                    suppress_tips,
                    cx.listener(move |this, _, window, cx| {
                        this.restart_session(&sid_restart, window, cx)
                    }),
                ));
            right_cluster = right_cluster.child(interrupt_btn).child(restart_btn);
        }

        div()
            .id("agent-pty-context-strip")
            .debug_selector(|| "agent-pty-context-strip".to_owned())
            .relative()
            .flex_shrink_0()
            .w_full()
            .h(sp(AGENT_CONTEXT_STRIP_HEIGHT))
            .px(sp(10.0))
            .bg(palette.editor_bg())
            .border_b_1()
            .border_color(palette.border_subtle())
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(8.0))
            .child(bounds_probe(
                self.ctx.bounds_registry.clone(),
                "agent-pty-context-strip",
            ))
            .child(left_cluster)
            .child(right_cluster.child(diff_btn).child(shell_btn).child(more_btn))
            .into_any_element()
    }

    pub(super) fn render_readonly_external_banner(
        &self,
        meta: &ActiveAgentMeta,
        palette: &ThemePalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = palette.tokens;
        let is_dark = palette.is_dark;
        let sid = meta.session_id.clone();
        let can_resume = self.ctx.can_resume_read_only_codex(&sid);
        let msg = if can_resume {
            "External Codex turn finished — click Resume in ADE to take over interactive editing."
        } else if matches!(
            meta.activity,
            ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming
        ) {
            "Running live in external Codex client — mirrored in read-only mode to prevent write conflicts."
        } else {
            "Locked by another Codex client — viewing in read-only mode until the writer lock is released."
        };
        let btn_label = if can_resume {
            "Resume in ADE"
        } else {
            "Check & Reconnect"
        };
        let (sec_bg, sec_border, sec_hover) = secondary_button_colors(palette);
        let btn_bg = if can_resume {
            palette.button_bg()
        } else {
            sec_bg
        };
        let btn_hover = if can_resume {
            palette.button_hover_bg()
        } else {
            sec_hover
        };

        // High-contrast VS Code Modern info/ready accent (#4DAAFC on Dark Modern = 7.55:1, #005FB8 on Light Modern = 6.48:1)
        let info_accent = if can_resume {
            ColorRgba::from_rgb(if is_dark { 0x3FB950 } else { 0x1A7F37 })
        } else {
            ColorRgba::from_rgb(if is_dark { 0x4DAAFC } else { 0x005FB8 })
        };
        let banner_bg = rgba_color(if is_dark {
            ColorRgba::from_rgb(0x252526)
        } else {
            ColorRgba::from_rgb(0xF3F3F3)
        });

        let resume_btn = div()
            .id("agent-readonly-resume-btn")
            .debug_selector(|| "agent-readonly-resume-btn".to_owned())
            .relative()
            .flex_shrink_0()
            .h(sp(22.0))
            .px(sp(10.0))
            .rounded(px(4.0))
            .bg(btn_bg)
            .when(!can_resume, |el| el.border_1().border_color(sec_border))
            .hover(move |s| s.bg(btn_hover))
            .cursor_pointer()
            .flex()
            .items_center()
            .gap(sp(5.0))
            .text_size(sp(12.0))
            .font_weight(FontWeight::MEDIUM)
            .text_color(if can_resume {
                rgb(0xFFFFFF)
            } else {
                palette.text_strong()
            })
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                this.reload_webview_session(&sid, cx);
            }))
            .child(bounds_probe(
                self.ctx.bounds_registry.clone(),
                "agent-readonly-resume-btn",
            ))
            .child(codicon(
                if can_resume {
                    icon::DEBUG_RESTART
                } else {
                    icon::REFRESH
                },
                ICON_BADGE_PX,
                if can_resume {
                    hsla_color(ColorRgba::from_rgb(0xFFFFFF))
                } else {
                    hsla_color(theme.text_strong)
                },
            ))
            .child(btn_label);

        div()
            .id("agent-readonly-external-banner")
            .debug_selector(|| "agent-readonly-external-banner".to_owned())
            .relative()
            .flex_shrink_0()
            .w_full()
            .h(sp(30.0))
            .pr(sp(10.0))
            .bg(banner_bg)
            .border_b_1()
            .border_color(palette.border_subtle())
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(8.0))
            .child(bounds_probe(
                self.ctx.bounds_registry.clone(),
                "agent-readonly-external-banner",
            ))
            .child(
                div()
                    .min_w_0()
                    .h_full()
                    .flex_1()
                    .flex()
                    .items_center()
                    .gap(sp(8.0))
                    .child(
                        div()
                            .w(px(3.0))
                            .h_full()
                            .flex_shrink_0()
                            .bg(rgba_color(info_accent)),
                    )
                    .child(codicon(icon::INFO, ICON_ROW_PX, hsla_color(info_accent)))
                    .child(
                        div()
                            .min_w_0()
                            .truncate()
                            .text_size(sp(12.0))
                            .text_color(palette.text_strong())
                            .child(msg),
                    ),
            )
            .child(resume_btn)
            .into_any_element()
    }

    pub(super) fn render_empty_state(
        &self,
        palette: &ThemePalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let hover_bg = palette.button_hover_bg();
        div()
            .id("agent-pty-empty-state")
            .debug_selector(|| "agent-pty-tab-root".to_owned())
            .relative()
            .size_full()
            .bg(palette.editor_bg())
            .font(ui_font())
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(sp(10.0))
            .child(bounds_probe(
                self.ctx.bounds_registry.clone(),
                "agent-pty-tab-root",
            ))
            .child(codicon(
                icon::TERMINAL,
                24.0,
                hsla_color(palette.tokens.text_secondary),
            ))
            .child(
                div()
                    .text_size(sp(13.0))
                    .text_color(palette.text_secondary())
                    .child("No coding agent session open in this tab."),
            )
            .child(
                div()
                    .id("agent-pty-empty-new-btn")
                    .h(sp(28.0))
                    .px(sp(12.0))
                    .rounded(px(4.0))
                    .bg(palette.button_bg())
                    .hover(move |s| s.bg(hover_bg))
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .text_size(sp(12.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(0xFFFFFF))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _, window, cx| {
                        let (cwd, host, ws_id) = this.default_new_session_target();
                        match this
                            .ctx
                            .create_and_open_native_session(EngineKind::Claude, cwd, host, ws_id)
                        {
                            Ok(sid) => this.open_or_focus_session(sid, window, cx),
                            Err(err) => this
                                .ctx
                                .set_status_notice(format!("Failed to start session: {err}"), true),
                        }
                    }))
                    .child(codicon(icon::ADD, ICON_ROW_PX, rgb(0xFFFFFF)))
                    .child("Start Agent Session"),
            )
            .into_any_element()
    }

    pub(super) fn render_spawn_error_state(
        &self,
        meta: &ActiveAgentMeta,
        err_msg: &str,
        palette: &ThemePalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let sid = meta.session_id.clone();
        let hover_bg = palette.button_hover_bg();
        div()
            .size_full()
            .px(sp(24.0))
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap(sp(10.0))
            .child(codicon(
                icon::WARNING,
                20.0,
                hsla_color(palette.tokens.status_waiting),
            ))
            .child(
                div()
                    .text_size(sp(13.0))
                    .text_color(palette.text_strong())
                    .child(format!(
                        "Unable to launch {} native PTY",
                        meta.engine.display_name()
                    )),
            )
            .child(
                div()
                    .max_w(sp(520.0))
                    .text_size(sp(12.0))
                    .text_color(palette.text_secondary())
                    .child(err_msg.to_owned()),
            )
            .child({
                let can_wv = self.ctx.can_session_use_webview(&meta.session_id);
                let sid_wv = meta.session_id.clone();
                let (sec_bg, sec_border, sec_hover) = secondary_button_colors(palette);
                div()
                    .flex()
                    .items_center()
                    .gap(sp(8.0))
                    .child(
                        div()
                            .id("agent-pty-retry-launch-btn")
                            .h(sp(28.0))
                            .px(sp(12.0))
                            .rounded(px(4.0))
                            .bg(palette.button_bg())
                            .hover(move |s| s.bg(hover_bg))
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .gap(sp(6.0))
                            .text_size(sp(12.0))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(rgb(0xFFFFFF))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.restart_session(&sid, window, cx);
                            }))
                            .child(codicon(icon::DEBUG_RESTART, ICON_ROW_PX, rgb(0xFFFFFF)))
                            .child("Retry Launch"),
                    )
                    .when(can_wv, |el| {
                        el.child(
                            div()
                                .id("agent-pty-error-webview-btn")
                                .h(sp(28.0))
                                .px(sp(12.0))
                                .rounded(px(4.0))
                                .bg(sec_bg)
                                .border_1()
                                .border_color(sec_border)
                                .hover(move |s| s.bg(sec_hover))
                                .cursor_pointer()
                                .flex()
                                .items_center()
                                .gap(sp(6.0))
                                .text_size(sp(12.0))
                                .text_color(palette.text_primary())
                                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.ctx.set_session_cli_terminal_mode(&sid_wv, false);
                                    this.open_or_focus_session(sid_wv.clone(), window, cx);
                                }))
                                .child(codicon(
                                    icon::SPARKLE,
                                    ICON_ROW_PX,
                                    hsla_color(palette.tokens.text_primary),
                                ))
                                .child("Switch to Extension Webview"),
                        )
                    })
            })
            .into_any_element()
    }
}
