//! Rendering helpers for [`IdeSessionsLauncherView`]:
//! - Compact native VS Code ~83px chrome:
//!   - `35px` borderless header (`AI SESSIONS` + `+`, Refresh, `⋯`)
//!   - `24px` sleek filter input with right-aligned match count (zero divider wall)
//!   - `24px` single-row borderless 8-engine icon filter strip (zero boxed chip wall)
//! - `24px` session rows with multi-select, double-click open, and drag reordering.

use std::sync::Arc;

use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, CenterViewKind, EngineKind, SessionId,
    SessionSummary,
};
use gpui::prelude::*;
use gpui::{AnyElement, Context, FontWeight, MouseButton, MouseDownEvent, SharedString, div, px};

use crate::assets::{
    chrome_tooltip_live, color_svg_icon, engine_icon_path, icon,
};
use crate::components::status_dot;
use crate::state::FocusTarget;
use crate::theme::{
    ICON_ROW_PX, ICON_TOOLBAR_PX, ThemePalette, sp,
};
use crate::ui_utils::format_relative_time_short;

use super::ide_sessions_launcher::{IdeLauncherMenu, IdeSessionsLauncherView};
use super::{
    DragSessionGhost, IDE_ENGINE_STRIP_HEIGHT, IDE_FILTER_BAR_HEIGHT,
    IDE_SESSION_ROW_HEIGHT, RIGHT_SIDEBAR_HEADER_HEIGHT, active_tier_visuals, bounds_probe,
    count_by_engine, live_icon_button, render_header_menu_trigger, resolve_project_label,
};

#[derive(Clone)]
struct DragIdeSessionItem {
    scope_key: String,
    session_ids: Vec<SessionId>,
    label: String,
}

impl IdeSessionsLauncherView {
    pub(super) fn render_header(&self, has_workspace: bool, palette: &ThemePalette, cx: &mut Context<Self>) -> AnyElement {
        let theme = palette.tokens;
        let compact = super::narrow_header(&self.ctx);
        let suppress_tips = self.suppress_tooltips();
        let (e_add, e_more) = (cx.entity(), cx.entity());

        let add_btn = render_header_menu_trigger(
            "ide-sessions-new-btn",
            icon::ADD,
            "New Native Agent Tab…",
            palette,
            &self.ctx,
            suppress_tips,
            move |pos, window, cx| {
                e_add.update(cx, |v, cx| {
                    v.active_menu = Some(IdeLauncherMenu::EngineLauncher(pos));
                    window.focus(&v.focus_handle);
                    v.ctx.set_focused_target(FocusTarget::RightSidebar);
                    cx.notify();
                });
            },
        );
        let refresh_btn = live_icon_button(
            "ide-sessions-refresh-btn", icon::REFRESH, ICON_TOOLBAR_PX, 22.0, theme.text_primary,
            "Refresh Project Sessions", None, &theme, &self.ctx, suppress_tips,
            cx.listener(|this, _, _, cx| { this.trigger_rescan(); cx.notify(); }),
        );
        let more_btn = render_header_menu_trigger(
            "ide-sessions-more-btn",
            icon::ELLIPSIS,
            "More Actions…",
            palette,
            &self.ctx,
            suppress_tips,
            move |pos, _, cx| {
                e_more.update(cx, |v, cx| {
                    v.active_menu = Some(IdeLauncherMenu::HeaderMore(pos));
                    cx.notify();
                });
            },
        );

        div()
            .w_full().h(sp(RIGHT_SIDEBAR_HEADER_HEIGHT)).pl(sp(if compact { 10.0 } else { 20.0 })).pr(sp(8.0)).flex_shrink_0()
            .flex().items_center().justify_between().gap(sp(4.0))
            .child(
                div()
                    .flex_1().min_w_0().truncate()
                    .text_size(sp(11.0)).font_weight(FontWeight::NORMAL)
                    .text_color(palette.text_primary())
                    .child(if compact { "SESSIONS" } else { "AI SESSIONS" }),
            )
            .child(
                div().flex_shrink_0().flex().items_center().gap(sp(2.0))
                    .when(has_workspace, |el| el.child(add_btn))
                    .when(has_workspace && !compact, |el| el.child(refresh_btn))
                    .child(more_btn),
            )
            .into_any_element()
    }

    pub(super) fn render_filter_bar(
        &self,
        match_count: usize,
        palette: &ThemePalette,
    ) -> AnyElement {
        div()
            .w_full().h(sp(IDE_FILTER_BAR_HEIGHT)).px(sp(8.0)).flex_shrink_0()
            .flex().items_center().gap(sp(6.0))
            .child(div().min_w_0().flex_1().rounded(px(2.0)).overflow_hidden().child(self.filter_input.clone()))
            .child(
                div()
                    .flex_shrink_0()
                    .text_size(sp(10.5))
                    .whitespace_nowrap()
                    .text_color(palette.text_muted())
                    .child(match_count.to_string()),
            )
            .into_any_element()
    }

    pub(super) fn render_engine_chips(
        &self,
        scoped: &[SessionSummary],
        palette: &ThemePalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let counts = count_by_engine(scoped.iter().map(|s| s.engine));
        let hover_bg = palette.list_hover_bg();
        let focus_border = palette.border_focus();
        let is_dark = palette.is_dark;
        let all_active = self.engine_filter.is_none();
        let suppress_tips = self.suppress_tooltips();

        let mut bar = div()
            .id("ide-sessions-engine-chips")
            .debug_selector(|| "ide-sessions-engine-chips".to_owned())
            .w_full().min_h(sp(IDE_ENGINE_STRIP_HEIGHT)).px(sp(8.0)).flex_shrink_0()
            .flex().flex_wrap().items_center().gap_x(sp(2.0))
            .child(
                div()
                    .id("ide-engine-chip-all")
                    .debug_selector(|| "ide-engine-chip-all".to_owned())
                    .relative().h(sp(20.0)).px(px(4.0))
                    .cursor_pointer().flex_shrink_0().flex().items_center()
                    .text_size(sp(10.5)).whitespace_nowrap()
                    .when(all_active, |el| {
                        el.border_b_2().border_color(focus_border)
                            .font_weight(FontWeight::MEDIUM).text_color(palette.text_strong())
                    })
                    .when(!all_active, |el| {
                        el.text_color(palette.text_muted())
                            .hover(move |s| s.bg(hover_bg).text_color(palette.text_primary()))
                    })
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                        cx.stop_propagation();
                        this.engine_filter = None;
                        this.list_state.reset(0);
                        this.list_structure_sig = 0;
                        cx.notify();
                    }))
                    .child(bounds_probe(self.ctx.bounds_registry.clone(), "ide-engine-chip-all"))
                    .child("All"),
            );

        for (idx, engine) in EngineKind::ALL.iter().copied().enumerate() {
            let count = counts[idx];
            let active = self.engine_filter == Some(engine);
            let chip_id = format!("ide-engine-chip-{}", engine.as_str());
            let chip_sel = chip_id.clone();
            let tip = format!("{} ({count})", engine.display_name());
            let ctx_tip = Arc::clone(&self.ctx);
            let chip = div()
                .id(SharedString::from(chip_id.clone()))
                .debug_selector(move || chip_sel.clone())
                .relative().h(sp(20.0)).w(sp(23.0))
                .cursor_pointer().flex_shrink_0().flex().items_center().justify_center()
                .when(active, |el| {
                    el.border_b_2().border_color(focus_border)
                })
                .when(!active, |el| {
                    el.when(count == 0, |e| e.opacity(0.45))
                        .hover(move |s| s.bg(hover_bg).opacity(1.0))
                })
                .when(!suppress_tips, move |el| {
                    el.tooltip(chrome_tooltip_live(tip, None, ctx_tip))
                })
                .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| {
                    cx.stop_propagation();
                    this.engine_filter =
                        if this.engine_filter == Some(engine) { None } else { Some(engine) };
                    this.list_state.reset(0);
                    this.list_structure_sig = 0;
                    cx.notify();
                }))
                .child(bounds_probe(self.ctx.bounds_registry.clone(), chip_id))
                .child(color_svg_icon(engine_icon_path(engine, is_dark), 14.0));
            bar = bar.child(chip);
        }

        bar.into_any_element()
    }

    pub(super) fn render_session_row(
        &self,
        sess: &SessionSummary,
        scope_key: &str,
        active_snap: Option<&ActiveSessionSnapshot>,
        palette: &ThemePalette,
        is_panel_focused: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (theme, is_dark, sid) = (palette.tokens, palette.is_dark, sess.id.clone());
        let is_center_active = matches!(
            self.ctx.active_center_view(),
            CenterViewKind::Session { session_id } if session_id == sid
        );
        let is_selected = self.selected_sessions.contains(&sid);
        let row_bg = if is_selected {
            Some(if is_panel_focused {
                palette.list_active_selection_bg()
            } else {
                palette.list_inactive_selection_bg()
            })
        } else {
            None
        };
        let hover_bg = palette.list_hover_bg();
        let proj =
            resolve_project_label(&self.ctx, &sess.host, &sess.cwd, None, sess.workspace_id.as_ref());
        let rel_time = format_relative_time_short(sess.updated_at_ms);
        let full_title = sess.effective_title().to_owned();
        let mut tip_text =
            format!("{full_title} — {proj} · {} ({rel_time})", sess.engine.display_name());
        if sess.hidden {
            tip_text.push_str(" · Hidden");
        }

        let is_renaming = self.rename.is_renaming(&sid);
        let title_el: AnyElement = if is_renaming && let Some(ref inp) = self.rename.input {
            div().min_w_0().flex_1().child(inp.clone()).into_any_element()
        } else {
            div()
                .min_w_0().flex_1().truncate()
                .text_size(sp(12.5))
                .font_weight(if is_center_active { FontWeight::MEDIUM } else { FontWeight::NORMAL })
                .text_color(if is_selected && is_panel_focused {
                    palette.list_active_selection_fg()
                } else if is_center_active {
                    palette.text_strong()
                } else {
                    palette.text_primary()
                })
                .child(full_title.clone())
                .into_any_element()
        };

        let drag_ids: Vec<SessionId> = if is_selected && self.selected_sessions.len() > 1 {
            self.visible_session_order
                .iter()
                .filter(|id| self.selected_sessions.contains(*id))
                .cloned()
                .collect()
        } else {
            vec![sid.clone()]
        };
        let drag_label =
            if drag_ids.len() > 1 { format!("{} sessions", drag_ids.len()) } else { full_title };
        let drag_payload = DragIdeSessionItem {
            scope_key: scope_key.to_owned(),
            session_ids: drag_ids,
            label: drag_label,
        };

        let row_sel = format!("ide-session-row-{}", sid.as_str());
        let (sid_click, sid_drop, sess_ctx) = (sid.clone(), sid.clone(), sess.clone());
        let (scope_over, scope_drop) = (scope_key.to_owned(), scope_key.to_owned());
        let border_focus = palette.border_focus();
        let suppress_tips = self.suppress_tooltips() || is_renaming;
        let ctx_tip = Arc::clone(&self.ctx);

        // CRITICAL GPUI 0.2.2: Do NOT call `cx.stop_propagation()` in left `on_mouse_down`
        // on rows with `.on_drag(...)`, or drag initiation will be killed!
        let mut row = div()
            .id(SharedString::from(row_sel.clone()))
            .debug_selector(move || row_sel.clone())
            .relative().w_full().h(sp(IDE_SESSION_ROW_HEIGHT))
            .pl(sp(8.0)).pr(sp(12.0))
            .when_some(row_bg, |el, bg| el.bg(bg))
            .when(row_bg.is_none(), |el| el.hover(move |s| s.bg(hover_bg)))
            .cursor_pointer().flex().items_center().justify_between().gap(sp(6.0))
            .when(!suppress_tips, move |el| {
                el.tooltip(chrome_tooltip_live(tip_text, None, ctx_tip))
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    if this.rename.is_renaming(&sid_click) {
                        return;
                    }
                    window.focus(&this.focus_handle);
                    this.ctx.set_focused_target(FocusTarget::RightSidebar);
                    let toggle_modifier = if cfg!(target_os = "macos") {
                        ev.modifiers.platform
                    } else {
                        ev.modifiers.control
                    };
                    if ev.click_count >= 2 {
                        this.selected_sessions.clear();
                        this.selected_sessions.insert(sid_click.clone());
                        this.selection_anchor = Some(sid_click.clone());
                        this.open_session_with_notice(sid_click.clone());
                    } else if toggle_modifier {
                        if !this.selected_sessions.remove(&sid_click) {
                            this.selected_sessions.insert(sid_click.clone());
                            this.selection_anchor = Some(sid_click.clone());
                        } else if this.selection_anchor.as_ref() == Some(&sid_click) {
                            this.selection_anchor = this.visible_session_order.iter()
                                .find(|id| this.selected_sessions.contains(*id)).cloned();
                        }
                    } else if ev.modifiers.shift {
                        if let Some(ref anchor) = this.selection_anchor
                            && let Some(a_idx) =
                                this.visible_session_order.iter().position(|id| id == anchor)
                            && let Some(b_idx) =
                                this.visible_session_order.iter().position(|id| id == &sid_click)
                        {
                            let (lo, hi) =
                                if a_idx <= b_idx { (a_idx, b_idx) } else { (b_idx, a_idx) };
                            this.selected_sessions.clear();
                            for id in &this.visible_session_order[lo..=hi] {
                                this.selected_sessions.insert(id.clone());
                            }
                        } else {
                            this.selected_sessions.clear();
                            this.selected_sessions.insert(sid_click.clone());
                            this.selection_anchor = Some(sid_click.clone());
                        }
                    } else {
                        this.selected_sessions.clear();
                        this.selected_sessions.insert(sid_click.clone());
                        this.selection_anchor = Some(sid_click.clone());
                    }
                    cx.notify();
                }),
            )
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    window.focus(&this.focus_handle);
                    this.ctx.set_focused_target(FocusTarget::RightSidebar);
                    if !this.selected_sessions.contains(&sess_ctx.id) {
                        this.selected_sessions.clear();
                        this.selected_sessions.insert(sess_ctx.id.clone());
                        this.selection_anchor = Some(sess_ctx.id.clone());
                    }
                    this.active_menu = Some(IdeLauncherMenu::RowContext {
                        session: Box::new(sess_ctx.clone()),
                        anchor: ev.position,
                    });
                    cx.notify();
                }),
            )
            .on_drag(drag_payload, move |drag, _, _, cx| {
                cx.new(|_| DragSessionGhost {
                    label: SharedString::from(drag.label.clone()),
                    theme,
                })
            })
            .drag_over::<DragIdeSessionItem>(move |s, drag, _, _| {
                if drag.scope_key == scope_over {
                    s.border_t_2().border_color(border_focus)
                } else {
                    s
                }
            })
            .on_drop(cx.listener(move |this, drag: &DragIdeSessionItem, _, cx| {
                if drag.scope_key == scope_drop {
                    if this.ctx.reorder_sessions_in_scope(
                        &scope_drop,
                        &this.visible_session_order,
                        &drag.session_ids,
                        &sid_drop,
                    ) {
                        this.list_structure_sig = 0;
                        cx.notify();
                    }
                }
            }))
            .child(bounds_probe(
                self.ctx.bounds_registry.clone(),
                format!("ide-session-row-{}", sid.as_str()),
            ));

        if is_center_active {
            row = row.child(
                div().absolute().left_0().top_0().bottom_0().w(px(2.0))
                    .bg(palette.activity_bar_active_border()),
            );
        }

        let mut trailing = div().flex_shrink_0().flex().items_center().gap(sp(5.0));
        if let Some(a) = active_snap
            && (a.activity != ActiveSessionActivity::Exited || a.exit_code.unwrap_or(0) != 0)
        {
            let (dot_col, _, _) = active_tier_visuals(a, &theme);
            trailing = trailing.child(status_dot(dot_col, 6.0));
        }
        trailing = trailing.child(
            div().text_size(sp(11.0)).whitespace_nowrap()
                .text_color(palette.text_muted()).child(rel_time),
        );

        row.child(
            div().min_w_0().flex_1().flex().items_center().gap(sp(6.0))
                .child(color_svg_icon(engine_icon_path(sess.engine, is_dark), ICON_ROW_PX))
                .child(title_el),
        )
        .child(trailing)
        .into_any_element()
    }
}
