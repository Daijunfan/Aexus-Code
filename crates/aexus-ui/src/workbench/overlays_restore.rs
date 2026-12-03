//! Scrollable "Add Sessions to Project" picker (`WorkbenchOverlay::RestoreHiddenSessionsModal`,
//! `420px × max 470px`, `gpui::uniform_list` + `10px` sharp scrollbar, search + 8-Engine filter
//! chips, ZERO `.take(12)` cap) mounted at the root of [`super::AexusWorkbench`].

use std::collections::HashSet;
use std::ops::Range;

use aexus_contract::{EngineKind, SessionId, SessionState, SessionSummary, WorkspaceId};
use aexus_design::{ColorRgba, Radii, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, BoxShadow, Context, FontWeight, KeyDownEvent, MouseButton, ScrollStrategy,
    SharedString, Window, div, hsla, point, px, rgb, uniform_list,
};

use super::AexusWorkbench;
use crate::assets::{codicon, color_svg_icon, engine_icon_path, icon};
use crate::chrome::bounds_probe;
use crate::components::{render_scrollbar_for_uniform_list, status_dot};
use crate::theme::{ICON_ROW_PX, ThemePalette, hsla_color, rgba_color, sp, ui_font, zoom_from_window};
use crate::ui_utils::{contains_ascii_ci, format_relative_time_short};

const RESTORE_ROW_HEIGHT_PX: f32 = 30.0;
const RESTORE_LIST_MAX_HEIGHT_PX: f32 = 300.0;

#[derive(Clone, Debug)]
pub(crate) enum RestoreModalRow {
    EmptyPrimary(String),
    AddSession {
        session: SessionSummary,
        target_ws: WorkspaceId,
    },
    RestoreHidden(SessionSummary),
    OtherHeader(usize),
}

impl AexusWorkbench {
    pub(super) fn render_restore_hidden_sessions_overlay(
        &mut self,
        workspace_id: WorkspaceId,
        workspace_name: String,
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let palette = ThemePalette::from_tokens(*theme);
        let is_dark = palette.is_dark;
        let ws_filter = (!workspace_id.as_str().trim().is_empty()).then_some(workspace_id);
        let engine_filter = self.overlay_state.restore_engine_filter;
        let query = self
            .overlay_state
            .restore_filter_input
            .read(cx)
            .text()
            .trim()
            .to_owned();

        let matches_filters = |s: &SessionSummary| -> bool {
            if let Some(eng) = engine_filter
                && s.engine != eng
            {
                return false;
            }
            query.is_empty()
                || contains_ascii_ci(s.effective_title(), &query)
                || contains_ascii_ci(s.engine.display_name(), &query)
                || contains_ascii_ci(&s.cwd, &query)
        };

        let mut rows: Vec<RestoreModalRow> = Vec::new();
        let (header_title, sub_heading, primary_count, primary_add_ids): (
            String,
            String,
            usize,
            Vec<SessionId>,
        ) = if let Some(ref target_ws) = ws_filter {
            let curated_set: HashSet<SessionId> = self
                .ctx
                .ade_folder_session_ids(target_ws)
                .into_iter()
                .collect();

            let mut in_project: Vec<SessionSummary> = Vec::new();
            let mut other_projects: Vec<SessionSummary> = Vec::new();
            for s in self.ctx.cached_sessions().iter() {
                if curated_set.contains(&s.id) || !matches_filters(s) {
                    continue;
                }
                let belongs_to_target = self
                    .ctx
                    .resolve_workspace_for_session(&s.host, &s.cwd, s.workspace_id.as_ref())
                    .is_some_and(|w| &w.id == target_ws);
                if belongs_to_target {
                    in_project.push(s.clone());
                } else {
                    other_projects.push(s.clone());
                }
            }
            in_project.sort_by(|a, b| {
                b.updated_at_ms
                    .cmp(&a.updated_at_ms)
                    .then_with(|| a.id.as_str().cmp(b.id.as_str()))
            });
            other_projects.sort_by(|a, b| {
                b.updated_at_ms
                    .cmp(&a.updated_at_ms)
                    .then_with(|| a.id.as_str().cmp(b.id.as_str()))
            });

            let in_count = in_project.len();
            let in_ids: Vec<SessionId> = in_project.iter().map(|s| s.id.clone()).collect();
            if in_project.is_empty() {
                rows.push(RestoreModalRow::EmptyPrimary(
                    "No unadded sessions found in this project.".to_owned(),
                ));
            } else {
                for session in in_project {
                    rows.push(RestoreModalRow::AddSession {
                        session,
                        target_ws: target_ws.clone(),
                    });
                }
            }
            if !other_projects.is_empty() {
                rows.push(RestoreModalRow::OtherHeader(other_projects.len()));
                for session in other_projects {
                    rows.push(RestoreModalRow::AddSession {
                        session,
                        target_ws: target_ws.clone(),
                    });
                }
            }

            let title = if workspace_name.trim().is_empty() {
                "Add / Restore Sessions".to_owned()
            } else {
                format!("Add Sessions — {workspace_name}")
            };
            (
                title,
                format!("IN THIS PROJECT ({in_count})"),
                in_count,
                in_ids,
            )
        } else {
            let mut hidden: Vec<SessionSummary> = self
                .ctx
                .hidden_cached_sessions(None)
                .into_iter()
                .filter(matches_filters)
                .collect();
            hidden.sort_by(|a, b| {
                b.updated_at_ms
                    .cmp(&a.updated_at_ms)
                    .then_with(|| a.id.as_str().cmp(b.id.as_str()))
            });
            let count = hidden.len();
            if hidden.is_empty() {
                rows.push(RestoreModalRow::EmptyPrimary(
                    "No hidden sessions match.".to_owned(),
                ));
            } else {
                rows.extend(hidden.into_iter().map(RestoreModalRow::RestoreHidden));
            }
            (
                "Add / Restore Sessions".to_owned(),
                format!("ALL HIDDEN SESSIONS ({count})"),
                count,
                Vec::new(),
            )
        };

        self.overlay_state.restore_rows_cache = rows;
        let row_count = self.overlay_state.restore_rows_cache.len();
        let zoom = zoom_from_window(window).clamp(0.5, 3.0);
        // The virtual list and its scrollbar must agree on the actual height.
        // Reserve the header, search, engine filters, bulk action and dialog padding
        // before sizing the list, so maximum zoom never pushes rows off-screen.
        let viewport_h = (f32::from(window.viewport_size().height) / zoom).floor();
        let dialog_h = (viewport_h - 32.0).floor().clamp(1.0, 472.0);
        let max_list_h = (dialog_h - 172.0).floor().clamp(48.0, RESTORE_LIST_MAX_HEIGHT_PX);
        let list_h = ((row_count as f32) * RESTORE_ROW_HEIGHT_PX)
            .max(64.0)
            .min(max_list_h);

        let ws_for_all = ws_filter.clone();
        let all_btn_label = if ws_filter.is_some() {
            "Add All"
        } else {
            "Restore All"
        };

        let engine_chip_row = self.render_restore_engine_chips(engine_filter, theme, cx);

        let list_el = uniform_list(
            "ade-restore-sessions-list",
            row_count,
            cx.processor(|wb, range: Range<usize>, _window, cx| {
                wb.render_restore_modal_rows(range, cx)
            }),
        )
        .track_scroll(self.overlay_state.restore_list_scroll.clone())
        .w_full()
        .h_full();

        let scroll_area = div()
            .id("ade-restore-sessions-scroll")
            .debug_selector(|| "ade-restore-sessions-scroll".to_owned())
            .relative()
            .w_full()
            .h(sp(list_h))
            .flex_shrink_0()
            .max_h(sp(max_list_h))
            .flex()
            .flex_col()
            .overflow_hidden()
            .rounded(px(Radii::SM))
            .bg(rgba_color(theme.surface_2))
            .border_1()
            .border_color(rgba_color(theme.border_subtle))
            .child(list_el)
            .child(render_scrollbar_for_uniform_list(
                *theme,
                &self.overlay_state.restore_list_scroll,
                row_count,
                RESTORE_ROW_HEIGHT_PX * zoom,
                list_h * zoom,
            ));

        let dialog = div()
            .id("ade-restore-sessions-modal")
            .debug_selector(|| "ade-restore-sessions-modal".to_owned())
            .relative()
            .track_focus(&self.overlay_state.restore_focus_handle)
            .w(sp(420.0))
            .max_w_full()
            .max_h(sp(dialog_h))
            .p(sp(14.0))
            .rounded(px(Radii::MD))
            .bg(rgba_color(theme.menu_bg))
            .border_1()
            .border_color(rgba_color(theme.menu_border))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if is_dark { 0.48 } else { 0.22 }),
                offset: point(px(0.0), px(4.0)),
                blur_radius: px(16.0),
                spread_radius: px(0.0),
            }])
            .font(ui_font())
            .flex()
            .flex_col()
            .gap(sp(8.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_key_down(cx.listener(|wb, ev: &KeyDownEvent, window, cx| {
                if ev.keystroke.key == "escape" {
                    cx.stop_propagation();
                    wb.dismiss_workbench_overlay(window, cx);
                }
            }))
            .child(bounds_probe(
                "ade-restore-sessions-modal",
                &self.ctx.bounds_registry,
            ))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(sp(8.0))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .truncate()
                            .text_size(sp(13.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_strong))
                            .child(header_title),
                    )
                    .child(
                        div()
                            .id("ade-restore-sessions-close")
                            .size(sp(22.0))
                            .rounded(px(Radii::SM))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                            .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|wb, _, window, cx| {
                                    cx.stop_propagation();
                                    wb.dismiss_workbench_overlay(window, cx);
                                }),
                            )
                            .child(codicon(icon::CLOSE, ICON_ROW_PX, hsla_color(theme.text_secondary))),
                    ),
            )
            .child(self.overlay_state.restore_filter_input.clone())
            .child(engine_chip_row)
            .child(
                div()
                    .h(sp(22.0))
                    .px(sp(4.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(sp(8.0))
                    .child(
                        div()
                            .min_w_0()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .truncate()
                            .text_size(sp(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_muted))
                            .child(sub_heading),
                    )
                    .when(primary_count > 0, |el| {
                        let all_btn_surface = if is_dark {
                            theme.menu_bg
                        } else {
                            theme.button_sec_bg
                        };
                        let all_btn_fg = palette.readable_on(theme.accent, all_btn_surface);
                        el.child(
                            div()
                                .id("ade-restore-all-btn")
                                .debug_selector(|| "ade-restore-all-btn".to_owned())
                                .relative()
                                .flex_shrink_0()
                                .px(sp(8.0))
                                .h(sp(22.0))
                                .rounded(px(Radii::SM))
                                .bg(rgba_color(theme.button_sec_bg))
                                .border_1()
                                .border_color(rgba_color(theme.menu_border))
                                .flex()
                                .items_center()
                                .cursor_pointer()
                                .text_size(sp(11.0))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(all_btn_fg)
                                .hover(|s| {
                                    s.bg(rgba_color(theme.button_bg)).text_color(rgb(0xFFFFFF))
                                })
                                .active(|s| {
                                    s.bg(rgba_color(theme.button_hover_bg)).text_color(rgb(0xFFFFFF))
                                })
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |wb, _, _, cx| {
                                        cx.stop_propagation();
                                        if let Some(ref wid) = ws_for_all {
                                            let added = wb.ctx.add_sessions_to_ade_folder_batch(
                                                wid,
                                                &primary_add_ids,
                                            );
                                            if added > 0 && wb.ctx.is_workspace_collapsed(wid) {
                                                wb.ctx.set_workspace_collapsed(wid, false);
                                            }
                                        } else {
                                            let _ = wb.ctx.restore_all_hidden(None);
                                        }
                                        wb.sidebar.update(cx, |s, cx| s.refresh_all(cx));
                                        cx.notify();
                                    }),
                                )
                                .child(bounds_probe(
                                    "ade-restore-all-btn",
                                    &self.ctx.bounds_registry,
                                ))
                                .child(all_btn_label),
                        )
                    }),
            )
            .child(scroll_area);

        div()
            .id("ade-restore-sessions-modal-backdrop")
            .occlude()
            .absolute()
            .inset_0()
            .px(sp(16.0))
            .bg(rgba_color(ColorRgba::from_rgba(0, 0, 0, 115)))
            .flex()
            .items_center()
            .justify_center()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|wb, _, window, cx| {
                    cx.stop_propagation();
                    wb.dismiss_workbench_overlay(window, cx);
                }),
            )
            .child(dialog)
            .into_any_element()
    }

    fn render_restore_engine_chips(
        &self,
        selected: Option<EngineKind>,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_dark = theme.appearance.is_dark();
        let active_bg = rgba_color(theme.button_bg);
        let active_hover_bg = rgba_color(theme.button_hover_bg);
        let idle_bg = rgba_color(theme.surface_2);
        let hover_bg = rgba_color(theme.toolbar_hover_bg);
        let press_bg = rgba_color(theme.toolbar_active_bg);
        let border_col = rgba_color(theme.border_subtle);
        let focus_border = rgba_color(theme.border_focus);

        let all_active = selected.is_none();
        let mut row = div()
            .id("ade-restore-engine-filter-row")
            .w_full()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(sp(4.0))
            .child(
                div()
                    .id("ade-restore-engine-all")
                    .h(sp(24.0))
                    .px(sp(8.0))
                    .rounded(px(Radii::SM))
                    .border_1()
                    .border_color(if all_active { focus_border } else { border_col })
                    .bg(if all_active { active_bg } else { idle_bg })
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .text_size(sp(11.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(if all_active {
                        rgb(0xFFFFFF)
                    } else {
                        rgba_color(theme.text_primary)
                    })
                    .when(all_active, |el| el.hover(move |s| s.bg(active_hover_bg)))
                    .when(!all_active, |el| {
                        el.hover(move |s| s.bg(hover_bg))
                            .active(move |s| s.bg(press_bg))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|wb, _, _, cx| {
                            cx.stop_propagation();
                            wb.overlay_state.restore_engine_filter = None;
                            wb.overlay_state
                                .restore_list_scroll
                                .scroll_to_item(0, ScrollStrategy::Top);
                            cx.notify();
                        }),
                    )
                    .child("All"),
            );

        for engine in EngineKind::ALL {
            let is_active = selected == Some(engine);
            row = row.child(
                div()
                    .id(SharedString::from(format!(
                        "ade-restore-engine-{}",
                        engine.as_str()
                    )))
                    .h(sp(24.0))
                    .w(sp(28.0))
                    .rounded(px(Radii::SM))
                    .border_1()
                    .border_color(if is_active { focus_border } else { border_col })
                    .bg(if is_active { active_bg } else { idle_bg })
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .when(is_active, |el| el.hover(move |s| s.bg(active_hover_bg)))
                    .when(!is_active, |el| {
                        el.hover(move |s| s.bg(hover_bg))
                            .active(move |s| s.bg(press_bg))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |wb, _, _, cx| {
                            cx.stop_propagation();
                            wb.overlay_state.restore_engine_filter =
                                if wb.overlay_state.restore_engine_filter == Some(engine) {
                                    None
                                } else {
                                    Some(engine)
                                };
                            wb.overlay_state
                                .restore_list_scroll
                                .scroll_to_item(0, ScrollStrategy::Top);
                            cx.notify();
                        }),
                    )
                    .child(color_svg_icon(
                        engine_icon_path(engine, is_dark || is_active),
                        14.0,
                    )),
            );
        }

        row.into_any_element()
    }

    fn render_restore_modal_rows(
        &mut self,
        range: Range<usize>,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let theme = self.ctx.theme();
        let is_dark = theme.appearance.is_dark();
        let row_hover = rgba_color(theme.list_hover_bg);
        let row_active = rgba_color(theme.toolbar_active_bg);
        let btn_bg = rgba_color(theme.button_sec_bg);
        let btn_hover = rgba_color(theme.button_bg);
        let btn_active = rgba_color(theme.button_hover_bg);
        let btn_border = rgba_color(theme.menu_border);
        let mut out = Vec::with_capacity(range.len());

        for idx in range {
            let Some(row) = self.overlay_state.restore_rows_cache.get(idx).cloned() else {
                continue;
            };
            let el = match row {
                RestoreModalRow::EmptyPrimary(msg) => div()
                    .w_full()
                    .h(sp(RESTORE_ROW_HEIGHT_PX))
                    .px(sp(10.0))
                    .flex()
                    .items_center()
                    .text_size(sp(12.0))
                    .text_color(rgba_color(theme.text_muted))
                    .child(msg)
                    .into_any_element(),
                RestoreModalRow::OtherHeader(count) => div()
                    .w_full()
                    .h(sp(RESTORE_ROW_HEIGHT_PX))
                    .px(sp(8.0))
                    .border_t_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .flex()
                    .items_center()
                    .text_size(sp(11.0))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(theme.text_muted))
                    .child(format!("OTHER PROJECTS ({count})"))
                    .into_any_element(),
                RestoreModalRow::AddSession { session, target_ws } => {
                    let sid = session.id.clone();
                    let (sid_row, target_ws_row) = (sid.clone(), target_ws.clone());
                    let is_running = session.state == SessionState::Running
                        || self.ctx.session_manager.external_session_running(&session);
                    let row_sel = format!("ade-restore-row-{}", sid.as_str());
                    let row_sel_dbg = row_sel.clone();
                    let btn_id = format!("ade-restore-session-btn-{}", sid.as_str());
                    let btn_sel = btn_id.clone();
                    let rel_time = format_relative_time_short(session.updated_at_ms);

                    div()
                        .id(SharedString::from(row_sel.clone()))
                        .debug_selector(move || row_sel_dbg.clone())
                        .relative()
                        .w_full()
                        .h(sp(RESTORE_ROW_HEIGHT_PX))
                        .pl(sp(8.0))
                        .pr(sp(14.0))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(sp(8.0))
                        .cursor_pointer()
                        .hover(move |s| s.bg(row_hover))
                        .active(move |s| s.bg(row_active))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |wb, _, _, cx| {
                                cx.stop_propagation();
                                if wb.ctx.add_session_to_ade_folder(&target_ws_row, &sid_row)
                                    && wb.ctx.is_workspace_collapsed(&target_ws_row)
                                {
                                    wb.ctx.set_workspace_collapsed(&target_ws_row, false);
                                }
                                wb.sidebar.update(cx, |s, cx| s.refresh_all(cx));
                                cx.notify();
                            }),
                        )
                        .child(bounds_probe(row_sel, &self.ctx.bounds_registry))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .flex()
                                .items_center()
                                .gap(sp(6.0))
                                .child(color_svg_icon(
                                    engine_icon_path(session.engine, is_dark),
                                    ICON_ROW_PX,
                                ))
                                .child(
                                    div()
                                        .min_w_0()
                                        .flex_1()
                                        .overflow_hidden()
                                        .whitespace_nowrap()
                                        .truncate()
                                        .text_size(sp(12.0))
                                        .text_color(rgba_color(theme.text_primary))
                                        .child(session.effective_title().to_owned()),
                                )
                                .when(is_running, |el| {
                                    el.child(status_dot(theme.status_running, 6.0))
                                })
                                .child(
                                    div()
                                        .flex_shrink_0()
                                        .text_size(sp(11.0))
                                        .text_color(rgba_color(theme.text_muted))
                                        .child(rel_time),
                                ),
                        )
                        .child(
                            div()
                                .id(SharedString::from(btn_id.clone()))
                                .debug_selector(move || btn_sel.clone())
                                .relative()
                                .flex_shrink_0()
                                .h(sp(22.0))
                                .px(sp(9.0))
                                .rounded(px(Radii::SM))
                                .bg(btn_bg)
                                .border_1()
                                .border_color(btn_border)
                                .flex()
                                .items_center()
                                .whitespace_nowrap()
                                .cursor_pointer()
                                .text_size(sp(11.0))
                                .text_color(rgba_color(theme.text_primary))
                                .hover(move |s| s.bg(btn_hover).text_color(rgb(0xFFFFFF)))
                                .active(move |s| s.bg(btn_active).text_color(rgb(0xFFFFFF)))
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |wb, _, _, cx| {
                                        cx.stop_propagation();
                                        if wb.ctx.add_session_to_ade_folder(&target_ws, &sid)
                                            && wb.ctx.is_workspace_collapsed(&target_ws)
                                        {
                                            wb.ctx.set_workspace_collapsed(&target_ws, false);
                                        }
                                        wb.sidebar.update(cx, |s, cx| s.refresh_all(cx));
                                        cx.notify();
                                    }),
                                )
                                .child(bounds_probe(btn_id, &self.ctx.bounds_registry))
                                .child("+ Add"),
                        )
                        .into_any_element()
                }
                RestoreModalRow::RestoreHidden(sess) => {
                    let sid = sess.id.clone();
                    let sid_row = sid.clone();
                    let is_running = sess.state == SessionState::Running
                        || self.ctx.session_manager.external_session_running(&sess);
                    let row_sel = format!("ade-restore-row-{}", sid.as_str());
                    let row_sel_dbg = row_sel.clone();
                    let btn_id = format!("ade-restore-session-btn-{}", sid.as_str());
                    let btn_sel = btn_id.clone();
                    let rel_time = format_relative_time_short(sess.updated_at_ms);

                    div()
                        .id(SharedString::from(row_sel.clone()))
                        .debug_selector(move || row_sel_dbg.clone())
                        .relative()
                        .w_full()
                        .h(sp(RESTORE_ROW_HEIGHT_PX))
                        .pl(sp(8.0))
                        .pr(sp(14.0))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(sp(8.0))
                        .cursor_pointer()
                        .hover(move |s| s.bg(row_hover))
                        .active(move |s| s.bg(row_active))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |wb, _, _, cx| {
                                cx.stop_propagation();
                                let _ = wb.ctx.restore_session(&sid_row);
                                wb.sidebar.update(cx, |s, cx| s.refresh_all(cx));
                                cx.notify();
                            }),
                        )
                        .child(bounds_probe(row_sel, &self.ctx.bounds_registry))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .flex()
                                .items_center()
                                .gap(sp(6.0))
                                .child(color_svg_icon(
                                    engine_icon_path(sess.engine, is_dark),
                                    ICON_ROW_PX,
                                ))
                                .child(
                                    div()
                                        .min_w_0()
                                        .flex_1()
                                        .overflow_hidden()
                                        .whitespace_nowrap()
                                        .truncate()
                                        .text_size(sp(12.0))
                                        .text_color(rgba_color(theme.text_primary))
                                        .child(sess.effective_title().to_owned()),
                                )
                                .when(is_running, |el| {
                                    el.child(status_dot(theme.status_running, 6.0))
                                })
                                .child(
                                    div()
                                        .flex_shrink_0()
                                        .text_size(sp(11.0))
                                        .text_color(rgba_color(theme.text_muted))
                                        .child(rel_time),
                                ),
                        )
                        .child(
                            div()
                                .id(SharedString::from(btn_id.clone()))
                                .debug_selector(move || btn_sel.clone())
                                .relative()
                                .flex_shrink_0()
                                .h(sp(22.0))
                                .px(sp(9.0))
                                .rounded(px(Radii::SM))
                                .bg(btn_bg)
                                .border_1()
                                .border_color(btn_border)
                                .flex()
                                .items_center()
                                .whitespace_nowrap()
                                .cursor_pointer()
                                .text_size(sp(11.0))
                                .text_color(rgba_color(theme.text_primary))
                                .hover(move |s| s.bg(btn_hover).text_color(rgb(0xFFFFFF)))
                                .active(move |s| s.bg(btn_active).text_color(rgb(0xFFFFFF)))
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |wb, _, _, cx| {
                                        cx.stop_propagation();
                                        let _ = wb.ctx.restore_session(&sid);
                                        wb.sidebar.update(cx, |s, cx| s.refresh_all(cx));
                                        cx.notify();
                                    }),
                                )
                                .child(bounds_probe(btn_id, &self.ctx.bounds_registry))
                                .child("Restore"),
                        )
                        .into_any_element()
                }
            };
            out.push(el);
        }
        out
    }
}
