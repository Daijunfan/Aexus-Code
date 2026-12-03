//! Inline Find-in-Terminal bar (`⌘F`), Exited PTY `32px` bottom bar, and More/Canvas context menus
//! for [`AgentPtyTabHost`] (Permanent Delete delegates to workbench-root `WorkbenchOverlay`).

use std::sync::Arc;

use aexus_contract::SessionId;
use aexus_design::{ColorRgba, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, App, BoxShadow, ClickEvent, ClipboardItem, Context, Div, Focusable, FontWeight,
    MouseButton, SharedString, Stateful, Window, div, hsla, point, px, rgb, size,
};

use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::components::{
    ContextMenuSpec, NativeTextInput, TextInputEvent, TextInputOptions, find_matches_in_lines,
    render_context_menu, step_find_match,
};
use crate::state::{CenterTabEntry, WorkbenchContext, WorkbenchOverlay};
use crate::theme::{ICON_ROW_PX, ThemePalette, hsla_color, rgba_color, sp};

use super::{ActiveAgentMeta, AgentMenuState, AgentPtyTabHost, secondary_button_colors};

/// Crisp `4px`-rounded monochrome Codicon button using live-themed `chrome_tooltip_live`,
/// suppressed whenever a local menu or workbench overlay is open (`C-9`).
#[allow(clippy::too_many_arguments)]
pub(super) fn live_icon_button(
    id: impl Into<SharedString>,
    icon_path: &'static str,
    icon_size_px: f32,
    box_size_px: f32,
    color: ColorRgba,
    tooltip_label: impl Into<String>,
    shortcut: Option<String>,
    theme: &ThemeTokens,
    ctx: &Arc<WorkbenchContext>,
    suppress_tooltip: bool,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let id_str: SharedString = id.into();
    let selector = id_str.to_string();
    let hover_bg = rgba_color(theme.toolbar_hover_bg);
    let active_bg = rgba_color(theme.toolbar_active_bg);
    let tip_text: String = tooltip_label.into();
    let ctx_tip = Arc::clone(ctx);

    div()
        .id(id_str)
        .debug_selector(move || selector.clone())
        .size(sp(box_size_px))
        .rounded(px(4.0))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .when(!suppress_tooltip, move |el| {
            el.tooltip(chrome_tooltip_live(tip_text, shortcut, ctx_tip))
        })
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(move |ev, window, cx| {
            cx.stop_propagation();
            on_click(ev, window, cx);
        })
        .child(codicon(icon_path, icon_size_px, hsla_color(color)))
}

impl AgentPtyTabHost {
    // -------------------------------------------------------------------------
    // Inline Find-in-Terminal Bar (`⌘F`)
    // -------------------------------------------------------------------------

    pub(super) fn open_find_bar(
        &mut self,
        session_id: SessionId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.active_session_id().as_ref() != Some(&session_id)
            || self.ctx.is_session_using_webview(&session_id)
            || self.lookup_terminal_id(&session_id).is_none()
        {
            return;
        }
        if self.find_session_id.as_ref() != Some(&session_id) {
            self.reset_find_session(cx);
        }
        self.reset_inline_rename_state();
        self.find_open = true;
        self.find_session_id = Some(session_id);

        if self.find_input.is_none() {
            let theme = self.ctx.theme();
            let ctx_theme = Arc::clone(&self.ctx);
            let opts = TextInputOptions::new("agent-pty-find-input")
                .debug_selector("agent-pty-find-input")
                .placeholder("Find in terminal…")
                .height_px(22.0)
                .radius_px(4.0)
                .show_clear_button(true);
            let input = cx.new(|cx| {
                NativeTextInput::new(opts, theme, cx)
                    .with_theme_provider(Arc::new(move || ctx_theme.theme()))
            });
            let sub = cx.subscribe_in(
                &input,
                window,
                |this, _emitter, ev: &TextInputEvent, window, cx| match ev {
                    TextInputEvent::Changed(query) => this.run_find_query(query, cx),
                    TextInputEvent::Submitted(_) => this.step_find_result(true, cx),
                    TextInputEvent::Cancelled => this.close_find_bar(window, cx),
                    TextInputEvent::Focused | TextInputEvent::Blurred => {}
                },
            );
            self.find_input = Some(input);
            self.find_sub = Some(sub);
        }

        if let Some(ref input) = self.find_input {
            let query = input.read(cx).text().to_owned();
            input.update(cx, |inp, cx| inp.select_all(cx));
            input.read(cx).focus(window);
            self.run_find_query(&query, cx);
        }
        cx.notify();
    }

    fn clear_find_highlights(&mut self, cx: &mut Context<Self>) {
        if let Some(ref sid) = self.find_session_id
            && let Some(canvas) = self.canvases.get(sid)
        {
            canvas.update(cx, |v, cx| v.set_find_highlights(Vec::new(), None, cx));
        }
        self.find_open = false;
        self.find_matches.clear();
        self.find_active_idx = None;
    }

    /// Release the old session's highlights and input subscription without moving focus.
    pub(super) fn reset_find_session(&mut self, cx: &mut Context<Self>) {
        self.clear_find_highlights(cx);
        self.find_session_id = None;
        self.find_sub = None;
        self.find_input = None;
    }

    pub(super) fn close_find_bar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let restore_focus = self.find_open
            && self.find_session_id.is_some()
            && self.find_session_id == self.active_session_id();
        self.clear_find_highlights(cx);
        if restore_focus {
            self.focus_active_pty(window, cx);
        }
        cx.notify();
    }

    pub(super) fn run_find_query(&mut self, query: &str, cx: &mut Context<Self>) {
        let Some(sid) = self.find_session_id.clone() else {
            return;
        };
        if !self.find_open || self.active_session_id().as_ref() != Some(&sid) {
            return;
        }
        if query.is_empty() {
            self.find_matches.clear();
            self.find_active_idx = None;
            if let Some(canvas) = self.canvases.get(&sid) {
                canvas.update(cx, |v, cx| v.set_find_highlights(Vec::new(), None, cx));
            }
            cx.notify();
            return;
        }

        let matches = self
            .lookup_terminal_id(&sid)
            .and_then(|tid| {
                let reg = self.ctx.terminal_registry.read().ok()?;
                let full = reg.search_text(&tid, query).ok().unwrap_or_default();
                if !full.is_empty() {
                    return Some(full);
                }
                let snap = reg.snapshot(&tid).ok()?;
                let row_strings: Vec<String> = snap
                    .rows_data
                    .iter()
                    .map(|r| {
                        r.cells
                            .iter()
                            .filter(|c| !c.wide_spacer() && c.ch != '\0')
                            .map(|c| c.ch)
                            .collect()
                    })
                    .collect();
                let refs: Vec<&str> = row_strings.iter().map(String::as_str).collect();
                Some(find_matches_in_lines(-(snap.display_offset as i32), &refs, query))
            })
            .unwrap_or_default();

        self.find_active_idx = (!matches.is_empty()).then_some(0);
        self.find_matches = matches;
        self.apply_find_highlights_and_scroll(&sid, cx);
        cx.notify();
    }

    pub(super) fn step_find_result(&mut self, forward: bool, cx: &mut Context<Self>) {
        let Some(sid) = self.find_session_id.clone() else {
            return;
        };
        if !self.find_open || self.active_session_id().as_ref() != Some(&sid) {
            return;
        }
        self.find_active_idx =
            step_find_match(self.find_active_idx, self.find_matches.len(), forward);
        self.apply_find_highlights_and_scroll(&sid, cx);
        cx.notify();
    }

    fn apply_find_highlights_and_scroll(&self, sid: &SessionId, cx: &mut Context<Self>) {
        if let Some(active_i) = self.find_active_idx
            && let Some(target) = self.find_matches.get(active_i)
            && let Some(tid) = self.lookup_terminal_id(sid)
            && let Ok(reg) = self.ctx.terminal_registry.read()
            && let Ok(snap) = reg.snapshot(&tid)
        {
            let cur_off = snap.display_offset as i32;
            let visible_top = -cur_off;
            let visible_bottom = (snap.rows as i32).saturating_sub(1) - cur_off;
            if target.grid_line < visible_top || target.grid_line > visible_bottom {
                let desired = if target.grid_line >= 0 {
                    0
                } else {
                    ((snap.rows as i32) / 2 - target.grid_line).clamp(0, snap.history_size as i32)
                };
                if desired != cur_off {
                    let _ = reg.scroll_display(&tid, desired - cur_off);
                }
            }
        }
        if let Some(canvas) = self.canvases.get(sid) {
            let matches = self.find_matches.clone();
            let active = self.find_active_idx;
            canvas.update(cx, |v, cx| v.set_find_highlights(matches, active, cx));
        }
    }

    pub(super) fn render_find_bar(
        &self,
        palette: &ThemePalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = palette.tokens;
        let query_empty = self
            .find_input
            .as_ref()
            .is_none_or(|inp| inp.read(cx).text().is_empty());
        let counter_label = if query_empty {
            String::new()
        } else if self.find_matches.is_empty() {
            "No results".to_owned()
        } else {
            format!(
                "{} / {}",
                self.find_active_idx.map_or(1, |i| i + 1),
                self.find_matches.len()
            )
        };

        let widget_bg = rgba_color(if palette.is_dark {
            ColorRgba::from_rgb(0x202020)
        } else {
            ColorRgba::from_rgb(0xF8F8F8)
        });
        let mut bar = div()
            .id("agent-pty-find-bar")
            .debug_selector(|| "agent-pty-find-bar".to_owned())
            .absolute()
            .top(sp(8.0))
            .right(sp(14.0))
            .px(sp(6.0))
            .py(sp(4.0))
            .rounded(px(4.0))
            .bg(widget_bg)
            .border_1()
            .border_color(palette.menu_border())
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if palette.is_dark { 0.38 } else { 0.16 }),
                offset: point(px(0.0), px(2.0)),
                blur_radius: px(8.0),
                spread_radius: px(0.0),
            }])
            .flex()
            .items_center()
            .gap(sp(4.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());

        if let Some(ref inp) = self.find_input {
            bar = bar.child(div().w(sp(196.0)).child(inp.clone()));
        }
        if !counter_label.is_empty() {
            bar = bar.child(
                div()
                    .px(sp(4.0))
                    .text_size(sp(12.0))
                    .whitespace_nowrap()
                    .text_color(if self.find_matches.is_empty() {
                        palette.status_error()
                    } else {
                        palette.text_secondary()
                    })
                    .child(counter_label),
            );
        }

        let suppress_tips = self.suppress_tooltips();
        bar.child(live_icon_button(
            "agent-pty-find-prev",
            icon::ARROW_UP,
            ICON_ROW_PX,
            22.0,
            theme.text_primary,
            "Previous Match",
            None,
            &theme,
            &self.ctx,
            suppress_tips,
            cx.listener(|this, _, _, cx| this.step_find_result(false, cx)),
        ))
        .child(live_icon_button(
            "agent-pty-find-next",
            icon::ARROW_DOWN,
            ICON_ROW_PX,
            22.0,
            theme.text_primary,
            "Next Match",
            None,
            &theme,
            &self.ctx,
            suppress_tips,
            cx.listener(|this, _, _, cx| this.step_find_result(true, cx)),
        ))
        .child(live_icon_button(
            "agent-pty-find-close",
            icon::CLOSE,
            ICON_ROW_PX,
            22.0,
            theme.text_primary,
            "Close Find Bar",
            Some("Esc".to_owned()),
            &theme,
            &self.ctx,
            suppress_tips,
            cx.listener(|this, _, window, cx| this.close_find_bar(window, cx)),
        ))
        .into_any_element()
    }

    // -------------------------------------------------------------------------
    // Exited Agent PTY `32px` Bottom Bar (Keeps Full Scrollback Readable!)
    // -------------------------------------------------------------------------

    pub(super) fn render_exit_bar(
        &self,
        meta: &ActiveAgentMeta,
        palette: &ThemePalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = palette.tokens;
        let is_remote = !meta.host.is_local();
        let non_zero = meta.exit_code.is_some_and(|c| c != 0);
        let status_text = if is_remote {
            let host_name = meta.host_alias.as_deref().unwrap_or_else(|| meta.host.as_str());
            match meta.exit_code {
                Some(code) => format!("SSH session exited (code {code}) on {host_name}"),
                None => format!("SSH connection lost to {host_name}"),
            }
        } else {
            match meta.exit_code {
                Some(code) => format!("Agent process exited (code {code})"),
                None => "Agent process exited".to_owned(),
            }
        };

        let (sid_resume, sid_close) = (meta.session_id.clone(), meta.session_id.clone());
        let (engine_new, cwd_new, host_new, ws_new) = (
            meta.engine,
            meta.cwd.clone(),
            meta.host.clone(),
            meta.workspace_id.clone(),
        );

        let resume_btn = exit_bar_button(
            "agent-pty-exit-resume-btn",
            if is_remote { "Reconnect & Resume" } else { "Resume Session" },
            true,
            palette,
            cx.listener(move |this, _, window, cx| this.restart_session(&sid_resume, window, cx)),
        );
        let new_btn = exit_bar_button(
            "agent-pty-exit-new-btn",
            "New Session in Project",
            false,
            palette,
            cx.listener(move |this, _, window, cx| {
                let cwd = if cwd_new.trim().is_empty() {
                    this.default_new_session_target().0
                } else {
                    cwd_new.clone()
                };
                match this.ctx.create_and_open_native_session(
                    engine_new,
                    cwd,
                    host_new.clone(),
                    ws_new.clone(),
                ) {
                    Ok(new_sid) => this.open_or_focus_session(new_sid, window, cx),
                    Err(err) => this
                        .ctx
                        .set_status_notice(format!("Failed to start session: {err}"), true),
                }
            }),
        );
        let close_btn = exit_bar_button(
            "agent-pty-exit-close-btn",
            "Close Tab",
            false,
            palette,
            cx.listener(move |this, _, _, cx| {
                let _ = this.ctx.close_center_tab(&CenterTabEntry::session(sid_close.clone()));
                this.close_session_tab_view(&sid_close, cx);
            }),
        );

        let exit_bg = rgba_color(if palette.is_dark {
            ColorRgba::from_rgb(0x252526)
        } else {
            ColorRgba::from_rgb(0xF3F3F3)
        });
        div()
            .id("agent-pty-exit-bar")
            .debug_selector(|| "agent-pty-exit-bar".to_owned())
            .flex_shrink_0()
            .w_full()
            .h(sp(32.0))
            .px(sp(12.0))
            .bg(exit_bg)
            .border_t_1()
            .border_color(palette.border_subtle())
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(8.0))
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .child(codicon(
                        if non_zero { icon::WARNING } else { icon::INFO },
                        ICON_ROW_PX,
                        hsla_color(if non_zero {
                            theme.status_waiting
                        } else {
                            theme.text_secondary
                        }),
                    ))
                    .child(
                        div()
                            .min_w_0()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_size(sp(12.0))
                            .text_color(palette.text_primary())
                            .child(status_text),
                    ),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .child(resume_btn)
                    .child(new_btn)
                    .child(close_btn),
            )
            .into_any_element()
    }

    // -------------------------------------------------------------------------
    // More (`⋯`) & Right-Click Canvas Context Menus
    // -------------------------------------------------------------------------

    pub(super) fn render_active_menu(
        &self,
        meta: &ActiveAgentMeta,
        palette: &ThemePalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let menu_state = self.active_menu.clone()?;
        let (menu_id, anchor, is_canvas, has_selection) = match menu_state {
            AgentMenuState::HeaderMore { session_id, anchor } => {
                if session_id != meta.session_id {
                    return None;
                }
                ("agent-pty-more-menu", anchor, false, false)
            }
            AgentMenuState::CanvasContext {
                session_id,
                anchor,
                has_selection,
            } => {
                if session_id != meta.session_id {
                    return None;
                }
                ("agent-pty-canvas-menu", anchor, true, has_selection)
            }
        };

        let restore_fh = self
            .canvases
            .get(&meta.session_id)
            .map(|c| c.read(cx).focus_handle(cx))
            .or_else(|| Some(self.focus_handle()));

        let pane = self.ctx.bounds_registry.get_bounds("agent-pty-tab-root");
        let x = f32::from(anchor.x) - pane.map_or(0.0, |bounds| bounds.x);
        let y = f32::from(anchor.y) - pane.map_or(0.0, |bounds| bounds.y)
            + if is_canvas { 0.0 } else { 12.0 };
        let mut spec = ContextMenuSpec::new(
            menu_id,
            x,
            y,
            cx.listener(|this, _, _, cx| {
                this.clear_active_menu();
                cx.notify();
            }),
        )
        .min_width(210.0)
        .restore_focus(restore_fh);
        if let Some(pane) = pane {
            spec = spec.constrain_to_pane(size(px(pane.width), px(pane.height)));
        }

        let sid = meta.session_id.clone();
        if is_canvas {
            let (s_copy, s_paste, s_sel) = (sid.clone(), sid.clone(), sid.clone());
            if has_selection {
                spec = spec.action_with_icon("agent-ctx-copy", "Copy", icon::COPY, Some("⌘C"), cx.listener(move |this, _, _, cx| {
                    this.clear_active_menu();
                    if let Some(c) = this.canvases.get(&s_copy) { let _ = c.update(cx, |v, cx| v.copy_selection(cx)); }
                    cx.notify();
                }));
            }
            spec = spec
                .action_with_icon("agent-ctx-paste", "Paste", icon::SEND, Some("⌘V"), cx.listener(move |this, _, _, cx| {
                    this.clear_active_menu();
                    if let Some(c) = this.canvases.get(&s_paste) { c.update(cx, |v, cx| v.paste_clipboard(cx)); }
                    cx.notify();
                }))
                .action_with_icon("agent-ctx-select-all", "Select All", icon::LIST_FLAT, Some("⌘A"), cx.listener(move |this, _, _, cx| {
                    this.clear_active_menu();
                    if let Some(c) = this.canvases.get(&s_sel) { c.update(cx, |v, cx| v.select_all(cx)); }
                    cx.notify();
                }))
                .separator();
        }

        let is_webview = self.ctx.is_session_using_webview(&meta.session_id);
        let read_only = self.ctx.is_codex_read_only_tab(&meta.session_id);
        let can_resume_ro = self.ctx.can_resume_read_only_codex(&meta.session_id);
        let can_use_webview = self.ctx.can_session_use_webview(&meta.session_id);
        let (s_copy_id, s_rename) = (sid.clone(), sid.clone());
        let (s_hide, title_rename, ws_hide, delete_meta) = (
            sid.clone(), meta.title.clone(), meta.workspace_id.clone(), meta.clone(),
        );

        spec = spec
            .action_with_icon("agent-menu-copy-id", "Copy Session ID", icon::COPY, None::<&str>, cx.listener(move |this, _, _, cx| {
                this.clear_active_menu();
                cx.write_to_clipboard(ClipboardItem::new_string(s_copy_id.as_str().to_owned()));
                this.ctx.set_status_notice("Copied session ID to clipboard", false);
                cx.notify();
            }))
            .action_with_icon("agent-menu-rename", "Rename Session…", icon::EDIT, None::<&str>, cx.listener(move |this, _, window, cx| {
                this.start_inline_rename(s_rename.clone(), title_rename.clone(), window, cx);
                this.clear_active_menu();
            }));

        if is_webview {
            let (s_reload, s_cli, s_dispose) = (sid.clone(), sid.clone(), sid);
            spec = spec.action_with_icon(
                "agent-menu-reload-webview",
                if can_resume_ro {
                    "Resume Session in ADE"
                } else if read_only {
                    "Reconnect to Codex"
                } else {
                    "Reload Extension Webview"
                },
                if can_resume_ro {
                    icon::DEBUG_RESTART
                } else {
                    icon::REFRESH
                },
                None::<&str>,
                cx.listener(move |this, _, _, cx| {
                    this.clear_active_menu();
                    this.reload_webview_session(&s_reload, cx);
                }),
            );
            if !read_only {
                spec = spec.action_with_icon("agent-menu-switch-cli", "Switch to CLI Terminal", icon::TERMINAL, None::<&str>, cx.listener(move |this, _, window, cx| {
                    this.clear_active_menu();
                    this.ctx.set_session_cli_terminal_mode(&s_cli, true);
                    this.open_or_focus_session(s_cli.clone(), window, cx);
                }));
            }
            spec = spec
                .separator()
                .action_with_icon("agent-menu-hide", "Hide from Project", icon::EYE_CLOSED, None::<&str>, cx.listener(move |this, _, _, cx| {
                    this.clear_active_menu();
                    if let Err(err) = this.ctx.hide_session(&s_hide, ws_hide.clone()) {
                        this.ctx.set_status_notice(format!("Hide failed: {err}"), true);
                    }
                    cx.notify();
                }))
                .action_with_icon("agent-menu-dispose-webview", "Close & Dispose Webview", icon::DEBUG_STOP, None::<&str>, cx.listener(move |this, _, _, cx| {
                    this.clear_active_menu();
                    this.ctx.close_and_dispose_webview_session(&s_dispose);
                    this.close_session_tab_view(&s_dispose, cx);
                }));
        } else {
            let (s_find, s_clear, s_term, s_wv) = (sid.clone(), sid.clone(), sid.clone(), sid);
            let has_terminal = self.lookup_terminal_id(&meta.session_id).is_some();
            if has_terminal && self.canvases.contains_key(&meta.session_id) {
                spec = spec
                    .action_with_icon("agent-menu-find", "Find in Terminal", icon::SEARCH, Some("⌘F"), cx.listener(move |this, _, window, cx| {
                        this.clear_active_menu();
                        this.open_find_bar(s_find.clone(), window, cx);
                    }))
                    .action_with_icon("agent-menu-clear", "Clear Scrollback", icon::CLEAR_ALL, Some("⌘K"), cx.listener(move |this, _, _, cx| {
                        this.clear_active_menu();
                        if let Some(c) = this.canvases.get(&s_clear) { c.update(cx, |v, cx| v.clear_scrollback(cx)); }
                        cx.notify();
                    }));
            }
            if can_use_webview {
                spec = spec.action_with_icon("agent-menu-switch-webview", "Switch to Extension Webview", icon::SPARKLE, None::<&str>, cx.listener(move |this, _, window, cx| {
                    this.clear_active_menu();
                    this.ctx.set_session_cli_terminal_mode(&s_wv, false);
                    this.open_or_focus_session(s_wv.clone(), window, cx);
                }));
            }
            spec = spec
                .separator()
                .action_with_icon("agent-menu-hide", "Hide from Project", icon::EYE_CLOSED, None::<&str>, cx.listener(move |this, _, _, cx| {
                    this.clear_active_menu();
                    if let Err(err) = this.ctx.hide_session(&s_hide, ws_hide.clone()) {
                        this.ctx.set_status_notice(format!("Hide failed: {err}"), true);
                    }
                    cx.notify();
                }));
            if has_terminal && meta.running {
                spec = spec.action_with_icon("agent-menu-terminate", "Terminate Process", icon::DEBUG_STOP, None::<&str>, cx.listener(move |this, _, _, cx| {
                    this.clear_active_menu();
                    let res = this.ctx.terminate_session_pty_in_place(&s_term).or_else(|_| this.ctx.terminate_session_pty(&s_term));
                    if let Err(err) = res {
                        this.ctx.set_status_notice(format!("Terminate failed: {err}"), true);
                    }
                    cx.notify();
                }));
            }
        }

        spec = spec
            .separator()
            .danger_with_icon("agent-menu-delete", "Delete Permanently…", icon::TRASH, None::<&str>, cx.listener(move |this, _, _, cx| {
                this.clear_active_menu();
                this.ctx.open_workbench_overlay(WorkbenchOverlay::DeleteSessionModal {
                    session_id: delete_meta.session_id.clone(),
                    title: delete_meta.title.clone(),
                    engine: delete_meta.engine,
                    project_name: delete_meta.project_name.clone(),
                    source_path: delete_meta.source_path.clone(),
                    workspace_id: delete_meta.workspace_id.clone(),
                });
                cx.notify();
            }));

        Some(render_context_menu(spec, &palette.tokens, &self.menu_nav, window, cx.entity_id()))
    }
}

fn exit_bar_button(
    id: &'static str,
    label: &'static str,
    primary: bool,
    palette: &ThemePalette,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    let (sec_bg, sec_border, sec_hover) = secondary_button_colors(palette);
    let hover = if primary {
        palette.button_hover_bg()
    } else {
        sec_hover
    };
    div()
        .id(id)
        .h(sp(22.0))
        .px(sp(10.0))
        .rounded(px(4.0))
        .bg(if primary { palette.button_bg() } else { sec_bg })
        .when(!primary, |el| el.border_1().border_color(sec_border))
        .hover(move |s| s.bg(hover))
        .cursor_pointer()
        .flex()
        .items_center()
        .text_size(sp(12.0))
        .when(primary, |el| el.font_weight(FontWeight::MEDIUM))
        .text_color(if primary {
            rgb(0xFFFFFF)
        } else {
            palette.text_primary()
        })
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(move |ev, window, cx| on_click(ev, window, cx))
        .child(label)
        .into_any_element()
}
