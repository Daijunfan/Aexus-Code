//! ADE Left Sidebar row renderers for Project Folders, Agent Sessions, linked Git Worktrees,
//! and inline rename/create inputs — 100% WCAG high-contrast selected rows (`#04395E` Dark /
//! `#0060C0` Light), 1Hz breathing `Running` status + `PID` + `CTX %` telemetry, official VS Code
//! solid badges (`>= 11.0px`), and ZERO `opacity(0.0)` click-traps (VIS-03).

use std::sync::Arc;

use aexus_contract::{ActiveSessionActivity, SessionState};
use aexus_design::geometry::{
    ADE_PROJECT_ROW_HEIGHT, ADE_SESSION_ROW_HEIGHT, SIDEBAR_HEADER_HEIGHT,
};
use gpui::prelude::*;
use gpui::{
    AnyElement, ClickEvent, Context, FontWeight, MouseButton, MouseDownEvent, SharedString, Window,
    div, px,
};

use super::{AdeRowKey, FlatAdeItem};
use crate::assets::{
    chrome_tooltip_live, codicon, color_svg_icon, engine_icon_path, icon, os_icon_path,
};
use crate::components::{TreeRowDensity, TreeRowProps, TreeRowTwistie, render_tree_row};
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::{
    DragAdeSessionItem, DragReorderGhost, DragWorkspaceItem, SidebarContextMenu,
    SidebarMenuTarget, SidebarSelectedColors, activity_dot_color, bounds_canvas,
    live_breathing_phase_on, live_icon_button, render_live_status_indicator, render_vscode_badge,
};
use crate::state::FocusTarget;
use crate::theme::{ICON_BADGE_PX, ICON_ROW_PX, hsla_color, rgba_color, sp};
use crate::ui_utils::format_relative_time_short;

impl SidebarView {
    pub(crate) fn render_ade_item(
        &mut self,
        idx: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(item) = self.ade.flat_items.get(idx).cloned() else {
            return div().into_any_element();
        };
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let focused = self.focus_handle.is_focused(window)
            || (!window.is_window_active()
                && self.ctx.focused_target() == FocusTarget::LeftSidebar);
        let suppress_tips = self.suppress_tooltips();
        let pulse_on = live_breathing_phase_on();

        match item {
            FlatAdeItem::Project { item, has_children, host_label, live_activity, hidden_wt_count } => {
                let ws_id = item.folder.id.clone();
                let ws_name = item.folder.name.clone();
                let root_path = item.folder.root.path.clone();
                let host = item.folder.root.host.clone();
                let key = AdeRowKey::Project(ws_id.clone());
                let is_hovered = self.ade.hovered_key.as_ref() == Some(&key);
                let is_sel = self.ade.selected_key.as_ref() == Some(&key);
                let sel_colors = SidebarSelectedColors::resolve(is_sel, focused, is_dark);
                let brand_dark = sel_colors.map_or(is_dark, |c| c.use_dark_brand_icon);
                let hover_btn_col = sel_colors.map_or(t.text_primary, |c| c.icon_fg);
                let os_kind = self.ctx.resolve_os_icon_for_host(&host);
                let sel_id = format!("ade-project-{}", ws_id.as_str());

                let (w_new, h_new, p_new, n_new) = (ws_id.clone(), host.clone(), root_path.clone(), ws_name.clone());
                let (w_more, n_more, h_more, p_more) = (ws_id.clone(), ws_name.clone(), host.clone(), root_path.clone());

                let hover_acts = div()
                    .flex()
                    .items_center()
                    .gap(px(1.0))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(live_icon_button(
                        format!("adep-new-{}", ws_id.as_str()),
                        icon::ADD,
                        ICON_ROW_PX,
                        20.0,
                        hover_btn_col,
                        "New Agent Session in Project…",
                        None,
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, ev: &ClickEvent, _, cx| {
                            let y = f32::from(ev.position().y).max(SIDEBAR_HEADER_HEIGHT + 8.0);
                            this.open_engine_picker(Some(w_new.clone()), h_new.clone(), p_new.clone(), n_new.clone(), 16.0, y, cx);
                        }),
                    ))
                    .child(live_icon_button(
                        format!("adep-more-{}", ws_id.as_str()),
                        icon::ELLIPSIS,
                        ICON_ROW_PX,
                        20.0,
                        hover_btn_col,
                        "Project Actions…",
                        None,
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, ev: &ClickEvent, _, cx| {
                            this.context_menu = Some(SidebarContextMenu {
                                anchor_x: f32::from(ev.position().x),
                                anchor_y: f32::from(ev.position().y),
                                target: SidebarMenuTarget::AdeProject {
                                    ws_id: w_more.clone(),
                                    ws_name: n_more.clone(),
                                    host: h_more.clone(),
                                    root_path: p_more.clone(),
                                    hidden_wt_count,
                                },
                            });
                            cx.notify();
                        }),
                    ));

                let mut meta = div().flex().items_center().gap(sp(5.0));
                if let Some((act, exit_code)) = live_activity
                    && let Some(dot_col) = activity_dot_color(act, exit_code, &t)
                {
                    let proj_running = matches!(
                        act,
                        ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming
                    );
                    meta = meta.child(render_live_status_indicator(
                        dot_col,
                        proj_running,
                        pulse_on,
                        sel_colors,
                        is_dark,
                    ));
                }
                if item.hidden_session_count > 0 {
                    let (w_hid, n_hid) = (ws_id.clone(), ws_name.clone());
                    let hid_fg = sel_colors.map_or(t.text_muted, |c| c.secondary_fg);
                    let hid_hover_fg = sel_colors.map_or(t.text_strong, |c| c.primary_fg);
                    let hid_hover_bg = rgba_color(t.toolbar_hover_bg);
                    meta = meta.child(
                        div()
                            .id(SharedString::from(format!("adep-hidden-{}", ws_id.as_str())))
                            .px(sp(4.0))
                            .h(sp(18.0))
                            .rounded(px(4.0))
                            .cursor_pointer()
                            .flex()
                            .items_center()
                            .text_size(sp(11.0))
                            .text_color(rgba_color(hid_fg))
                            .hover(move |s| s.bg(hid_hover_bg).text_color(rgba_color(hid_hover_fg)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    this.open_restore_hidden_modal(
                                        Some(w_hid.clone()),
                                        n_hid.clone(),
                                        cx,
                                    );
                                }),
                            )
                            .child(format!("{} hidden", item.hidden_session_count)),
                    );
                }
                if item.session_count > 0 {
                    meta = meta.child(render_vscode_badge(
                        item.session_count.to_string(),
                        is_dark,
                        sel_colors.is_some_and(|c| c.on_deep_selection),
                    ));
                }

                let mut proj_tip = format!("{ws_name} — {root_path}");
                if item.active_session_count > 0 {
                    proj_tip.push_str(&format!(" · {} active", item.active_session_count));
                }
                if item.hidden_session_count > 0 {
                    proj_tip.push_str(&format!(" · {} hidden", item.hidden_session_count));
                }
                let ctx_proj_tip = Arc::clone(&self.ctx);

                let (w_tog, collapsed_now) = (ws_id.clone(), item.collapsed);
                let (w_ctx, n_ctx, h_ctx, p_ctx) = (ws_id.clone(), ws_name.clone(), host.clone(), root_path.clone());
                let (w_drop_ws, w_drop_sess) = (ws_id.clone(), ws_id.clone());
                let (key_h, key_c) = (key.clone(), key);

                let mut props = TreeRowProps::new(sel_id.clone(), TreeRowDensity::AdeProject, ws_name.clone())
                    .debug_selector(sel_id.clone())
                    .base_indent(6.0)
                    .twistie(match (has_children, item.collapsed) {
                        (false, _) => TreeRowTwistie::Spacer,
                        (true, true) => TreeRowTwistie::Collapsed,
                        (true, false) => TreeRowTwistie::Expanded,
                    })
                    .leading_icon(color_svg_icon(os_icon_path(os_kind, brand_dark), ICON_ROW_PX).into_any_element())
                    .title_strong(true)
                    .selected(is_sel, focused)
                    .hovered(is_hovered)
                    .trailing_meta(meta.into_any_element())
                    .hover_actions(hover_acts.into_any_element())
                    .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                        let next = hovered.then(|| key_h.clone());
                        if this.ade.hovered_key != next {
                            this.ade.hovered_key = next;
                            cx.notify();
                        }
                    }))
                    .on_mouse_down(cx.listener(move |this, _, window, cx| {
                        window.focus(&this.focus_handle);
                        this.ctx.set_focused_target(FocusTarget::LeftSidebar);
                        this.ctx.select_workspace(&w_tog);
                        this.ade.selected_sessions.clear();
                        this.ade.selection_anchor = None;
                        this.ade.selected_key = Some(key_c.clone());
                        if has_children && this.ade.filter_input.read(cx).text().trim().is_empty() {
                            this.ctx.set_workspace_collapsed(&w_tog, !collapsed_now);
                        }
                        this.rebuild_ade_items_with_cx(cx);
                        cx.notify();
                    }))
                    .on_right_click(cx.listener(move |this, ev: &MouseDownEvent, _, cx| {
                        cx.stop_propagation();
                        this.ctx.select_workspace(&w_ctx);
                        this.ade.selected_sessions.clear();
                        this.ade.selection_anchor = None;
                        this.ade.selected_key = Some(AdeRowKey::Project(w_ctx.clone()));
                        this.context_menu = Some(SidebarContextMenu {
                            anchor_x: f32::from(ev.position.x),
                            anchor_y: f32::from(ev.position.y),
                            target: SidebarMenuTarget::AdeProject {
                                ws_id: w_ctx.clone(),
                                ws_name: n_ctx.clone(),
                                host: h_ctx.clone(),
                                root_path: p_ctx.clone(),
                                hidden_wt_count,
                            },
                        });
                        cx.notify();
                    }));
                if let Some(sel) = sel_colors {
                    props = props.title_color(sel.primary_fg);
                }
                if let Some(hl) = host_label {
                    props = props.subtitle(hl);
                }

                let drag_ws = DragWorkspaceItem { ws_id, label: ws_name };
                render_tree_row(props, &t)
                    .when(!suppress_tips, move |el| {
                        el.tooltip(chrome_tooltip_live(proj_tip, None, ctx_proj_tip))
                    })
                    .child(bounds_canvas(self.ctx.bounds_registry.clone(), sel_id))
                    .on_drag(drag_ws, move |drag, _, _, cx| {
                        let lbl = SharedString::from(drag.label.clone());
                        cx.new(|_| DragReorderGhost { label: lbl, icon_path: icon::FOLDER, theme: t })
                    })
                    .drag_over::<DragWorkspaceItem>(move |s, _, _, _| s.border_t_2().border_color(rgba_color(t.border_focus)))
                    .on_drop(cx.listener(move |this, drag: &DragWorkspaceItem, _, cx| {
                        if this.ctx.reorder_workspace(&drag.ws_id, &w_drop_ws) {
                            this.rebuild_ade_items_with_cx(cx);
                            cx.notify();
                        }
                    }))
                    .drag_over::<DragAdeSessionItem>(move |s, _, _, _| s.bg(rgba_color(t.list_hover_bg)))
                    .on_drop(cx.listener(move |this, drag: &DragAdeSessionItem, _, cx| {
                        if this.ctx.move_sessions_between_ade_folders(
                            drag.source_workspace_id.as_ref(),
                            &w_drop_sess,
                            &drag.session_ids,
                            None,
                        ) {
                            this.ctx.set_workspace_collapsed(&w_drop_sess, false);
                            this.rebuild_ade_items_with_cx(cx);
                            cx.notify();
                        }
                    }))
                    .into_any_element()
            }
            FlatAdeItem::InlineProjectRename { .. } => self
                .ade
                .inline_rename
                .as_ref()
                .map(|ren| {
                    div()
                        .w_full()
                        .h(sp(ADE_PROJECT_ROW_HEIGHT))
                        .pl(sp(24.0))
                        .pr(sp(8.0))
                        .flex()
                        .items_center()
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .child(ren.input.clone())
                        .into_any_element()
                })
                .unwrap_or_else(|| div().into_any_element()),
            FlatAdeItem::Session { summary, workspace_id, live_activity, is_center_active } => {
                let sid = summary.id.clone();
                let key = AdeRowKey::Session(sid.clone());
                let is_hovered = self.ade.hovered_key.as_ref() == Some(&key);
                let is_sel = self.ade.selected_sessions.contains(&sid)
                    || self.ade.selected_key.as_ref() == Some(&key);
                let sel_colors = SidebarSelectedColors::resolve(is_sel, focused, is_dark);
                let brand_dark = sel_colors.map_or(is_dark, |c| c.use_dark_brand_icon);
                let hover_btn_col = sel_colors.map_or(t.text_primary, |c| c.icon_fg);
                let title = summary.effective_title().to_owned();
                let rel_time = if summary.updated_at_ms > 0 {
                    format_relative_time_short(summary.updated_at_ms)
                } else {
                    String::new()
                };
                let is_running = summary.state == SessionState::Running
                    || live_activity.is_some_and(|(act, _)| {
                        matches!(
                            act,
                            ActiveSessionActivity::Streaming | ActiveSessionActivity::Starting
                        )
                    })
                    || self.ctx.session_manager.external_session_running(&summary);
                let is_needs_input = !is_running
                    && live_activity
                        .is_some_and(|(act, _)| act == ActiveSessionActivity::NeedsAttention);
                let live_pid = summary
                    .pid
                    .or_else(|| self.ctx.session_manager.external_session_pid(&summary));
                let ctx_pct = (summary.context_window_tokens > 0 && summary.context_used_tokens > 0)
                    .then(|| {
                        ((summary.context_used_tokens.saturating_mul(100))
                            / summary.context_window_tokens)
                            .min(100)
                    });
                let compact_meta = self.sidebar_width_px < 236.0;

                let sel_id = format!("ade-session-{}", sid.as_str());
                let is_active = is_running
                    || live_activity
                        .is_some_and(|(act, _)| act != ActiveSessionActivity::Exited);

                let mut tip_text = format!("{title} — {}", summary.engine.display_name());
                if is_running {
                    tip_text.push_str(" · Running");
                } else if is_needs_input {
                    tip_text.push_str(" · Waiting for input");
                }
                if let Some(pid) = live_pid {
                    tip_text.push_str(&format!(" · PID {pid}"));
                }
                if let Some(pct) = ctx_pct {
                    tip_text.push_str(&format!(" · CTX {pct}%"));
                }
                if !rel_time.is_empty() {
                    tip_text.push_str(&format!(" ({rel_time})"));
                }
                if !summary.cwd.trim().is_empty() {
                    tip_text.push_str(&format!("\n{}", summary.cwd));
                }
                let ctx_sess_tip = Arc::clone(&self.ctx);

                let s_open_btn = sid.clone();
                let (s_ren, t_ren) = (sid.clone(), title.clone());
                let (s_rem, w_rem) = (sid.clone(), workspace_id.clone());
                let (sess_more, w_more) = (summary.clone(), workspace_id.clone());

                // ZERO unguarded Trash icon on hover (CRIT-05), conditionally mounted ONLY when hovered (VIS-03),
                // and stops propagation on BOTH mouse_down & click so row click NEVER steals focus (`C-4`)!
                let hover_acts = div()
                    .flex()
                    .items_center()
                    .gap(px(1.0))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(live_icon_button(
                        format!("ades-open-{}", sid.as_str()),
                        icon::GO_TO_FILE,
                        ICON_BADGE_PX,
                        18.0,
                        hover_btn_col,
                        "Open in Main Area",
                        Some("Enter".into()),
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            if let Err(err) = this.ctx.open_or_focus_agent_session_tab(s_open_btn.clone()) {
                                this.ctx.set_status_notice(format!("Failed to open session: {err}"), true);
                            }
                            cx.notify();
                        }),
                    ))
                    .child(live_icon_button(
                        format!("ades-ren-{}", sid.as_str()),
                        icon::EDIT,
                        ICON_BADGE_PX,
                        18.0,
                        hover_btn_col,
                        "Rename Session",
                        Some("F2".into()),
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, _, w, cx| {
                            cx.stop_propagation();
                            this.start_ade_session_rename(s_ren.clone(), t_ren.clone(), w, cx);
                        }),
                    ))
                    .child(live_icon_button(
                        format!("ades-hide-{}", sid.as_str()),
                        icon::CLOSE,
                        ICON_BADGE_PX,
                        18.0,
                        hover_btn_col,
                        "Remove from Project (Can Add Back)",
                        Some(if cfg!(target_os = "macos") { "⌫".into() } else { "Backspace".into() }),
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.remove_ade_session_from_folder(w_rem.clone(), s_rem.clone(), cx);
                        }),
                    ))
                    .child(live_icon_button(
                        format!("ades-more-{}", sid.as_str()),
                        icon::ELLIPSIS,
                        ICON_BADGE_PX,
                        18.0,
                        hover_btn_col,
                        "Session Actions…",
                        None,
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, ev: &ClickEvent, _, cx| {
                            cx.stop_propagation();
                            let target = if this.ade.selected_sessions.contains(&sess_more.id)
                                && this.ade.selected_sessions.len() > 1
                            {
                                SidebarMenuTarget::AdeSessionsBatch {
                                    session_ids: this.selected_ade_session_ids_in_visible_order(),
                                    workspace_id: this.selected_ade_sessions_common_workspace(),
                                }
                            } else {
                                SidebarMenuTarget::AdeSession {
                                    session: sess_more.clone(),
                                    workspace_id: w_more.clone(),
                                    is_active,
                                }
                            };
                            this.context_menu = Some(SidebarContextMenu {
                                anchor_x: f32::from(ev.position().x),
                                anchor_y: f32::from(ev.position().y),
                                target,
                            });
                            cx.notify();
                        }),
                    ));

                let mut trailing_meta = div().flex().items_center().gap(sp(4.0));
                if is_running {
                    trailing_meta = trailing_meta.child(render_live_status_indicator(
                        t.status_running,
                        true,
                        pulse_on,
                        sel_colors,
                        is_dark,
                    ));
                    let run_lbl = if !compact_meta
                        && let Some(pid) = live_pid
                    {
                        format!("Running · PID {pid}")
                    } else {
                        "Running".to_owned()
                    };
                    let run_col = sel_colors.map_or(t.status_running, |c| c.running_fg);
                    trailing_meta = trailing_meta.child(
                        div()
                            .text_size(sp(11.0))
                            .font_weight(FontWeight::MEDIUM)
                            .whitespace_nowrap()
                            .text_color(rgba_color(run_col))
                            .child(run_lbl),
                    );
                } else if is_needs_input {
                    trailing_meta = trailing_meta.child(render_live_status_indicator(
                        t.status_waiting,
                        false,
                        false,
                        sel_colors,
                        is_dark,
                    ));
                    let wait_col = sel_colors.map_or(t.status_waiting, |c| c.waiting_fg);
                    trailing_meta = trailing_meta.child(
                        div()
                            .text_size(sp(11.0))
                            .font_weight(FontWeight::MEDIUM)
                            .whitespace_nowrap()
                            .text_color(rgba_color(wait_col))
                            .child("Input"),
                    );
                } else {
                    if let Some((act, exit_code)) = live_activity
                        && let Some(dot_col) = activity_dot_color(act, exit_code, &t)
                    {
                        trailing_meta = trailing_meta.child(render_live_status_indicator(
                            dot_col,
                            false,
                            false,
                            sel_colors,
                            is_dark,
                        ));
                    }
                    if !compact_meta
                        && let Some(pct) = ctx_pct
                    {
                        let hi_col = sel_colors.map_or(t.text_secondary, |c| c.highlight_fg);
                        trailing_meta = trailing_meta.child(
                            div()
                                .text_size(sp(11.0))
                                .whitespace_nowrap()
                                .text_color(rgba_color(hi_col))
                                .child(format!("CTX {pct}%")),
                        );
                    }
                    if !rel_time.is_empty() {
                        let time_col = sel_colors.map_or(t.text_muted, |c| c.secondary_fg);
                        trailing_meta = trailing_meta.child(
                            div()
                                .text_size(sp(11.0))
                                .whitespace_nowrap()
                                .text_color(rgba_color(time_col))
                                .child(rel_time),
                        );
                    }
                }

                let (s_open, w_click) = (sid.clone(), workspace_id.clone());
                let (sess_ctx, w_ctx) = (summary.clone(), workspace_id.clone());
                let (sid_drop, w_drop) = (sid.clone(), workspace_id.clone());
                let (key_h, key_c) = (key.clone(), key);

                let mut props = TreeRowProps::new(sel_id.clone(), TreeRowDensity::AdeSession, title.clone())
                    .debug_selector(sel_id.clone())
                    .base_indent(22.0)
                    .leading_icon(color_svg_icon(engine_icon_path(summary.engine, brand_dark), ICON_ROW_PX).into_any_element())
                    .title_strong(is_center_active || is_running)
                    .selected(is_sel, focused)
                    .hovered(is_hovered)
                    .active_bar(is_center_active)
                    .trailing_meta(trailing_meta.into_any_element())
                    .hover_actions(hover_acts.into_any_element())
                    .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                        let next = hovered.then(|| key_h.clone());
                        if this.ade.hovered_key != next {
                            this.ade.hovered_key = next;
                            cx.notify();
                        }
                    }))
                    .on_mouse_down(cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                        window.focus(&this.focus_handle);
                        this.ctx.set_focused_target(FocusTarget::LeftSidebar);
                        this.ctx.select_workspace(&w_click);
                        if ev.click_count >= 2 {
                            this.ade.selected_sessions.clear();
                            this.ade.selected_sessions.insert(s_open.clone());
                            this.ade.selection_anchor = Some(s_open.clone());
                            this.ade.selected_key = Some(key_c.clone());
                            if let Err(err) = this.ctx.open_or_focus_agent_session_tab(s_open.clone()) {
                                this.ctx.set_status_notice(format!("Failed to open session: {err}"), true);
                            }
                        } else {
                            let toggle_mod = if cfg!(target_os = "macos") {
                                ev.modifiers.platform
                            } else {
                                ev.modifiers.control
                            };
                            if toggle_mod {
                                if this.ade.selected_sessions.remove(&s_open) {
                                    if this.ade.selected_key.as_ref() == Some(&key_c)
                                        || this.ade.selection_anchor.as_ref() == Some(&s_open)
                                    {
                                        let next = this.visible_ade_session_ids().into_iter()
                                            .find(|id| this.ade.selected_sessions.contains(id));
                                        this.ade.selected_key = next.clone().map(AdeRowKey::Session);
                                        this.ade.selection_anchor = next;
                                    }
                                } else {
                                    this.ade.selected_sessions.insert(s_open.clone());
                                    this.ade.selected_key = Some(key_c.clone());
                                    this.ade.selection_anchor = Some(s_open.clone());
                                }
                            } else if ev.modifiers.shift {
                                this.select_ade_session_range(&s_open);
                            } else {
                                this.ade.selected_sessions.clear();
                                this.ade.selected_sessions.insert(s_open.clone());
                                this.ade.selection_anchor = Some(s_open.clone());
                                this.ade.selected_key = Some(key_c.clone());
                                let already_open = this.ctx.ui_state.read().is_ok_and(|ui| {
                                    ui.center_tabs.session_tabs().contains(&s_open)
                                });
                                if already_open {
                                    let _ = this.ctx.open_agent_session_tab_keep_focus(s_open.clone());
                                }
                            }
                        }
                        cx.notify();
                    }))
                    .on_right_click(cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                        cx.stop_propagation();
                        window.focus(&this.focus_handle);
                        this.ctx.select_workspace(&w_ctx);
                        if !this.ade.selected_sessions.contains(&sess_ctx.id) {
                            this.ade.selected_sessions.clear();
                            this.ade.selected_sessions.insert(sess_ctx.id.clone());
                            this.ade.selection_anchor = Some(sess_ctx.id.clone());
                        }
                        this.ade.selected_key = Some(AdeRowKey::Session(sess_ctx.id.clone()));
                        let target = if this.ade.selected_sessions.len() > 1 {
                            SidebarMenuTarget::AdeSessionsBatch {
                                session_ids: this.selected_ade_session_ids_in_visible_order(),
                                workspace_id: this.selected_ade_sessions_common_workspace(),
                            }
                        } else {
                            SidebarMenuTarget::AdeSession {
                                session: sess_ctx.clone(),
                                workspace_id: w_ctx.clone(),
                                is_active,
                            }
                        };
                        this.context_menu = Some(SidebarContextMenu {
                            anchor_x: f32::from(ev.position.x),
                            anchor_y: f32::from(ev.position.y),
                            target,
                        });
                        cx.notify();
                    }));

                if let Some(sel) = sel_colors {
                    props = props.title_color(sel.primary_fg);
                }

                let drag_ids = if self.ade.selected_sessions.contains(&sid)
                    && self.ade.selected_sessions.len() > 1
                {
                    self.selected_ade_session_ids_in_visible_order()
                } else {
                    vec![sid]
                };
                let drag_label = if drag_ids.len() > 1 {
                    format!("{} sessions", drag_ids.len())
                } else {
                    title
                };
                let drag_sess = DragAdeSessionItem {
                    session_ids: drag_ids,
                    source_workspace_id: Some(workspace_id),
                    label: drag_label,
                };
                render_tree_row(props, &t)
                    .when(!suppress_tips, move |el| {
                        el.tooltip(chrome_tooltip_live(tip_text, None, ctx_sess_tip))
                    })
                    .child(bounds_canvas(self.ctx.bounds_registry.clone(), sel_id))
                    .on_drag(drag_sess, move |drag, _, _, cx| {
                        let lbl = SharedString::from(drag.label.clone());
                        cx.new(|_| DragReorderGhost { label: lbl, icon_path: icon::TERMINAL, theme: t })
                    })
                    .drag_over::<DragAdeSessionItem>(move |s, _, _, _| {
                        s.border_t_2().border_color(rgba_color(t.border_focus))
                    })
                    .on_drop(cx.listener(move |this, drag: &DragAdeSessionItem, _, cx| {
                        let changed = if drag.source_workspace_id.as_ref() == Some(&w_drop) {
                            this.ctx.reorder_ade_folder_sessions(&w_drop, &drag.session_ids, &sid_drop)
                        } else {
                            this.ctx.move_sessions_between_ade_folders(
                                drag.source_workspace_id.as_ref(),
                                &w_drop,
                                &drag.session_ids,
                                Some(&sid_drop),
                            )
                        };
                        if changed {
                            this.rebuild_ade_items_with_cx(cx);
                            cx.notify();
                        }
                    }))
                    .into_any_element()
            }
            FlatAdeItem::InlineSessionRename { engine, .. } => self
                .ade
                .inline_rename
                .as_ref()
                .map(|ren| {
                    div()
                        .w_full()
                        .h(sp(ADE_SESSION_ROW_HEIGHT))
                        .pl(sp(22.0))
                        .pr(sp(8.0))
                        .flex()
                        .items_center()
                        .gap(sp(5.0))
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .child(color_svg_icon(engine_icon_path(engine, is_dark), ICON_ROW_PX))
                        .child(div().min_w_0().flex_1().child(ren.input.clone()))
                        .into_any_element()
                })
                .unwrap_or_else(|| div().into_any_element()),
            FlatAdeItem::WorktreeRow { ws_id, repo_root, info } => {
                let label = aexus_fs::format_worktree_label(&info);
                let key = AdeRowKey::Worktree(info.path.clone());
                let is_hovered = self.ade.hovered_key.as_ref() == Some(&key);
                let is_sel = self.ade.selected_key.as_ref() == Some(&key);
                let sel_colors = SidebarSelectedColors::resolve(is_sel, focused, is_dark);
                let wt_icon_col = sel_colors.map_or(t.text_muted, |c| c.icon_fg);
                let wt_title_col = sel_colors.map_or(t.text_secondary, |c| c.primary_fg);
                let (b_term, p_term) = (label.clone(), info.path.clone());
                let (b_dbl, p_dbl) = (label.clone(), info.path.clone());
                let w_click_wt = ws_id.clone();
                let (w_ctx, r_ctx, p_ctx, l_ctx) = (ws_id, repo_root, info.path.clone(), label.clone());
                let (key_h, key_c) = (key.clone(), key);

                let hover_acts = div()
                    .flex()
                    .items_center()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(live_icon_button(
                        format!("adewt-term-{idx}"),
                        icon::TERMINAL,
                        ICON_BADGE_PX,
                        18.0,
                        wt_icon_col,
                        "Open Worktree Terminal",
                        None,
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, _, _, cx| this.open_or_focus_worktree_terminal(&b_term, &p_term, cx)),
                    ))
                    .into_any_element();

                let props = TreeRowProps::new(format!("ade-wt-{idx}"), TreeRowDensity::Compact, label)
                    .base_indent(22.0)
                    .leading_icon(codicon(icon::GIT_BRANCH, ICON_BADGE_PX, hsla_color(wt_icon_col)).into_any_element())
                    .title_color(wt_title_col)
                    .selected(is_sel, focused)
                    .hovered(is_hovered)
                    .hover_actions(hover_acts)
                    .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                        let next = hovered.then(|| key_h.clone());
                        if this.ade.hovered_key != next {
                            this.ade.hovered_key = next;
                            cx.notify();
                        }
                    }))
                    .on_mouse_down(cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                        cx.stop_propagation();
                        window.focus(&this.focus_handle);
                        this.ctx.set_focused_target(FocusTarget::LeftSidebar);
                        this.ctx.select_workspace(&w_click_wt);
                        this.ade.selected_sessions.clear();
                        this.ade.selection_anchor = None;
                        this.ade.selected_key = Some(key_c.clone());
                        if ev.click_count >= 2 {
                            this.open_or_focus_worktree_terminal(&b_dbl, &p_dbl, cx);
                        } else {
                            cx.notify();
                        }
                    }))
                    .on_right_click(cx.listener(move |this, ev: &MouseDownEvent, _, cx| {
                        cx.stop_propagation();
                        this.ctx.select_workspace(&w_ctx);
                        this.ade.selected_sessions.clear();
                        this.ade.selected_key = Some(AdeRowKey::Worktree(p_ctx.clone()));
                        this.context_menu = Some(SidebarContextMenu {
                            anchor_x: f32::from(ev.position.x),
                            anchor_y: f32::from(ev.position.y),
                            target: SidebarMenuTarget::AdeWorktree {
                                ws_id: w_ctx.clone(),
                                repo_root: r_ctx.clone(),
                                wt_path: p_ctx.clone(),
                                branch_label: l_ctx.clone(),
                            },
                        });
                        cx.notify();
                    }));
                render_tree_row(props, &t).into_any_element()
            }
            FlatAdeItem::InlineCreateWorktree { .. } => self
                .ade
                .create_worktree
                .as_ref()
                .map(|cw| {
                    div()
                        .w_full()
                        .h(sp(ADE_SESSION_ROW_HEIGHT))
                        .pl(sp(22.0))
                        .pr(sp(8.0))
                        .flex()
                        .items_center()
                        .gap(sp(5.0))
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .child(codicon(icon::GIT_BRANCH, ICON_BADGE_PX, hsla_color(t.text_muted)))
                        .child(div().min_w_0().flex_1().child(cw.input.clone()))
                        .into_any_element()
                })
                .unwrap_or_else(|| div().into_any_element()),
        }
    }
}
