//! IDE Source Control renderer:
//! - Single crisp `35px` `SOURCE CONTROL` header with official VS Code change count badge
//! - Native commit `NativeTextInput` + primary `[Commit]` button
//! - Virtualized `uniform_list` of Staged / Changes / Untracked items with 100% WCAG high-contrast
//!   selected rows (`#04395E` Dark / `#0060C0` Light) and conditional hover Stage/Unstage/Discard/Open-Diff.

use std::ops::Range;
use std::path::PathBuf;
use std::sync::Arc;

use aexus_design::ColorRgba;
use aexus_design::geometry::{EXPLORER_ROW_HEIGHT, SIDEBAR_HEADER_HEIGHT};
use gpui::prelude::*;
use gpui::{
    AnyElement, Bounds, Context, FontWeight, MouseButton, MouseDownEvent, Pixels, SharedString,
    Window, canvas, div, px, rgb, uniform_list,
};

use super::{FlatScmItem, ScmGroupKind};
use crate::assets::{codicon, icon};
use crate::components::scrollbar::render_scrollbar_for_uniform_list;
use crate::components::{SectionHeaderProps, render_section_header};
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::{
    SidebarConfirmModal, SidebarContextMenu, SidebarMenuTarget, SidebarSelectedColors,
    git_badge_letter, git_decoration_color, live_icon_button, render_vscode_badge,
};
use crate::state::FocusTarget;
use crate::theme::{
    ICON_BADGE_PX, ICON_ROW_PX, ICON_TOOLBAR_PX, hsla_color, rgba_color, sp, ui_font,
    zoom_from_window,
};
use crate::ui_utils::file_icon_spec;

impl SidebarView {
    pub(crate) fn render_scm(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let suppress_tips = self.suppress_tooltips();
        let zoom = zoom_from_window(window);
        let primary_repo = self.active_scm_repo();
        let branch_label = primary_repo
            .map(|r| match r.summary.branch.as_deref() {
                Some(branch) => format!("{} · {branch}", r.ws_name),
                None => r.ws_name.clone(),
            })
            .unwrap_or_default();
        let ahead_behind = primary_repo.map(|r| (r.summary.ahead, r.summary.behind)).unwrap_or((0, 0));
        let can_commit = !self.scm.busy && primary_repo.is_some_and(|repo| !repo.summary.entries.is_empty());
        let label = if self.scm.busy {
            "Git operation in progress…"
        } else if can_commit && primary_repo.is_some_and(|repo| repo.summary.staged_files.is_empty()) {
            "Commit All"
        } else {
            "Commit"
        };
        let total_changes: usize = self
            .scm
            .repos
            .iter()
            .map(|r| r.summary.entries.len())
            .sum();

        let header = div()
            .id("ide-scm-header")
            .w_full()
            .h(sp(SIDEBAR_HEADER_HEIGHT))
            .pl(sp(20.0))
            .pr(sp(8.0))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .child(
                        div()
                            .text_size(sp(11.0))
                            .font_weight(FontWeight::NORMAL)
                            .text_color(rgba_color(t.text_primary))
                            .child("SOURCE CONTROL"),
                    )
                    .when(total_changes > 0, |el| {
                        el.child(render_vscode_badge(
                            total_changes.to_string(),
                            is_dark,
                            false,
                        ))
                    }),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(sp(2.0))
                    .child(live_icon_button(
                        "scm-open-multidiff-btn",
                        icon::GIT_COMPARE,
                        ICON_TOOLBAR_PX,
                        22.0,
                        t.text_primary,
                        "Open Multi-Diff Review",
                        None,
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(|this, _, _, cx| {
                            this.ctx.open_diff_tab();
                            cx.notify();
                        }),
                    ))
                    .child(live_icon_button(
                        "scm-refresh-btn",
                        icon::REFRESH,
                        ICON_TOOLBAR_PX,
                        22.0,
                        t.text_primary,
                        "Refresh Source Control",
                        None,
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(|this, _, _, cx| this.refresh_scm(cx)),
                    ))
                    .child(live_icon_button(
                        "scm-more-btn",
                        icon::ELLIPSIS,
                        ICON_TOOLBAR_PX,
                        22.0,
                        t.text_primary,
                        "More Actions...",
                        None,
                        &t,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(|this, _, _, cx| {
                            this.context_menu = Some(SidebarContextMenu {
                                anchor_x: (this.sidebar_width_px - 20.0).max(16.0),
                                anchor_y: SIDEBAR_HEADER_HEIGHT + 2.0,
                                target: SidebarMenuTarget::ScmHeaderMore,
                            });
                            cx.notify();
                        }),
                    )),
            );

        let commit_box = div()
            .w_full()
            .px(sp(10.0))
            .py(sp(8.0))
            .flex_shrink_0()
            .flex()
            .flex_col()
            .gap(sp(6.0))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .when(!branch_label.is_empty(), |el| {
                let (ahead, behind) = ahead_behind;
                let sync_text = match (ahead, behind) {
                    (0, 0) => String::new(),
                    (a, 0) => format!("↑{a}"),
                    (0, b) => format!("↓{b}"),
                    (a, b) => format!("↑{a} ↓{b}"),
                };
                el.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(sp(6.0))
                        .child(
                            div()
                                .min_w_0()
                                .flex()
                                .items_center()
                                .gap(sp(5.0))
                                .child(codicon(icon::GIT_BRANCH, ICON_BADGE_PX, hsla_color(t.text_muted)))
                                .child(
                                    div()
                                        .min_w_0()
                                        .overflow_hidden().whitespace_nowrap()
                                        .text_size(sp(12.0))
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(rgba_color(t.text_primary))
                                        .child(branch_label),
                                ),
                        )
                        .when(!sync_text.is_empty(), |row| {
                            row.child(div().text_size(sp(11.0)).text_color(rgba_color(t.text_muted)).child(sync_text))
                        }),
                )
            })
            .child(self.scm.commit_input.clone())
            .child(
                div()
                    .id("scm-commit-btn")
                    .debug_selector(|| "scm-commit-btn".to_owned())
                    .w_full()
                    .h(sp(26.0))
                    .rounded(px(4.0))
                    .bg(rgba_color(t.button_bg))
                    .when(!can_commit, |el| {
                        el.opacity(0.5)
                            .cursor_default()
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    })
                    .when(can_commit, |el| {
                        el.cursor_pointer()
                            .hover(|s| s.bg(rgba_color(t.button_hover_bg)))
                            .active(|s| s.bg(rgba_color(t.toolbar_active_bg)))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(cx.listener(|this, _, _, cx| this.submit_scm_commit(cx)))
                    })
                    .flex()
                    .items_center()
                    .justify_center()
                    .gap(sp(5.0))
                    .text_size(sp(12.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(0xFFFFFF))
                    .child(codicon(icon::CHECK, ICON_ROW_PX, rgb(0xFFFFFF)))
                    .child(label),
            )
            .when_some(self.scm.status_message.clone(), |el, (msg, is_err)| {
                el.child(
                    div()
                        .text_size(sp(11.0))
                        .text_color(rgba_color(if is_err { t.status_error } else { t.status_idle }))
                        .child(msg),
                )
            });

        let body: AnyElement = if self.scm.repos.is_empty() {
            div()
                .flex_1()
                .px(sp(16.0))
                .py(sp(20.0))
                .text_size(sp(12.0))
                .text_color(rgba_color(t.text_muted))
                .child("No local Git repository found in open workspaces.")
                .into_any_element()
        } else if self.scm.flat_items.is_empty() {
            div()
                .flex_1()
                .px(sp(16.0))
                .py(sp(20.0))
                .text_size(sp(12.0))
                .text_color(rgba_color(t.text_muted))
                .child("Working tree clean — no pending changes.")
                .into_any_element()
        } else {
            let count = self.scm.flat_items.len();
            let vp_h = self
                .scm
                .viewport_height_px
                .lock()
                .map(|g| *g)
                .unwrap_or(400.0);
            let vp_cell = Arc::clone(&self.scm.viewport_height_px);
            let bounds_reg = self.ctx.bounds_registry.clone();
            let list_el = uniform_list(
                "scm-changes-list",
                count,
                cx.processor(|this, range: Range<usize>, window, cx| this.render_scm_range(range, window, cx)),
            )
            .track_scroll(self.scm.scroll_handle.clone())
            .size_full()
            .flex_1()
            .min_h_0();

            let tracker = canvas(
                move |bounds: Bounds<Pixels>, _, _| {
                    bounds_reg.record_bounds("scm-changes-list", bounds);
                    if let Ok(mut g) = vp_cell.lock() {
                        *g = f32::from(bounds.size.height);
                    }
                },
                |_, _, _, _| {},
            )
            .absolute()
            .inset_0();

            div()
                .relative()
                .min_h_0()
                .flex_1()
                .w_full()
                .flex()
                .flex_col()
                .overflow_hidden()
                .child(list_el)
                .child(render_scrollbar_for_uniform_list(
                    t,
                    &self.scm.scroll_handle,
                    count,
                    EXPLORER_ROW_HEIGHT * zoom,
                    vp_h,
                ))
                .child(tracker)
                .into_any_element()
        };

        div()
            .id("ide-scm-view")
            .w_full()
            .h_full()
            .bg(rgba_color(t.sidebar_bg))
            .font(ui_font())
            .flex()
            .flex_col()
            .overflow_hidden()
            .child(header)
            .child(commit_box)
            .child(body)
            .into_any_element()
    }

    fn render_scm_range(
        &mut self,
        range: Range<usize>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let focused = self.focus_handle.is_focused(window)
            || (!window.is_window_active()
                && self.ctx.focused_target() == FocusTarget::LeftSidebar);
        let suppress_tips = self.suppress_tooltips();
        let active_repo_id = self.active_scm_repo().map(|repo| repo.ws_id.clone());
        let mut out = Vec::with_capacity(range.len());

        for idx in range {
            let Some(item) = self.scm.flat_items.get(idx).cloned() else {
                continue;
            };
            match item {
                FlatScmItem::WorkspaceHeader { ws_id, ws_name, branch, total_changes } => {
                    let active = active_repo_id.as_ref() == Some(&ws_id);
                    let sel_colors = SidebarSelectedColors::resolve(active, false, is_dark);
                    let lbl_fg = sel_colors.map_or(t.text_strong, |c| c.primary_fg);
                    let lbl = if branch.is_empty() {
                        ws_name.to_uppercase()
                    } else {
                        format!("{} ({branch})", ws_name.to_uppercase())
                    };
                    out.push(
                        div()
                            .w_full()
                            .min_w_0()
                            .h(sp(EXPLORER_ROW_HEIGHT))
                            .id(SharedString::from(format!("scm-repo-{}", ws_id.as_str())))
                            .cursor_pointer()
                            .when(active, |el| el.bg(rgba_color(t.list_inactive_selection_bg)))
                            .when(!active, |el| el.hover(|s| s.bg(rgba_color(t.list_hover_bg))))
                            .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| {
                                cx.stop_propagation();
                                this.ctx.select_workspace(&ws_id);
                                this.scm.status_message = None;
                                cx.notify();
                            }))
                            .pl(sp(10.0))
                            .pr(sp(10.0))
                            .border_t_1()
                            .border_color(rgba_color(t.border_subtle))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(sp(8.0))
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .overflow_hidden().whitespace_nowrap()
                                    .text_size(sp(11.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgba_color(lbl_fg))
                                    .child(lbl),
                            )
                            .child(render_vscode_badge(
                                total_changes.to_string(),
                                is_dark,
                                sel_colors.is_some_and(|c| c.on_deep_selection),
                            ))
                            .into_any_element(),
                    );
                }
                FlatScmItem::GroupHeader { ws_id, repo_root, kind, count, collapsed } => {
                    let gk = format!("scm-grp-{}-{:?}", ws_id.as_str(), kind);
                    let is_hovered = self.scm.hovered_key.as_deref() == Some(gk.as_str());
                    let title = match kind {
                        ScmGroupKind::Staged => "STAGED CHANGES",
                        ScmGroupKind::Changes => "CHANGES",
                        ScmGroupKind::Untracked => "UNTRACKED",
                    };
                    let (wid_t, gk_h) = (ws_id.clone(), gk.clone());
                    let mut props = SectionHeaderProps::new(gk, title, !collapsed)
                        .count(count)
                        .top_border(idx > 0)
                        .on_toggle(cx.listener(move |this, _, _, cx| {
                            let key = (wid_t.clone(), kind);
                            if !this.scm.collapsed_groups.remove(&key) {
                                this.scm.collapsed_groups.insert(key);
                            }
                            this.rebuild_scm_items();
                            cx.notify();
                        }));

                    if is_hovered {
                        let rr = repo_root.clone();
                        let mut acts = div()
                            .flex()
                            .items_center()
                            .gap(px(1.0))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
                        match kind {
                            ScmGroupKind::Staged => {
                                acts = acts.child(live_icon_button(
                                    format!("scm-ua-{idx}"),
                                    icon::MINUS,
                                    ICON_ROW_PX,
                                    20.0,
                                    t.text_primary,
                                    "Unstage All Changes",
                                    None,
                                    &t,
                                    &self.ctx,
                                    suppress_tips,
                                    cx.listener(move |this, _, _, cx| this.scm_unstage_all(rr.clone(), cx)),
                                ));
                            }
                            ScmGroupKind::Changes => {
                                let rr2 = repo_root;
                                acts = acts
                                    .child(live_icon_button(
                                        format!("scm-da-{idx}"),
                                        icon::DISCARD,
                                        ICON_ROW_PX,
                                        20.0,
                                        t.text_primary,
                                        "Discard All Changes...",
                                        None,
                                        &t,
                                        &self.ctx,
                                        suppress_tips,
                                        cx.listener(move |this, _, _, cx| this.request_scm_discard_all(rr2.clone(), cx)),
                                    ))
                                    .child(live_icon_button(
                                        format!("scm-sa-{idx}"),
                                        icon::ADD,
                                        ICON_ROW_PX,
                                        20.0,
                                        t.text_primary,
                                        "Stage All Changes",
                                        None,
                                        &t,
                                        &self.ctx,
                                        suppress_tips,
                                        cx.listener(move |this, _, _, cx| this.scm_stage_group(rr.clone(), false, cx)),
                                    ));
                            }
                            ScmGroupKind::Untracked => {
                                acts = acts.child(live_icon_button(
                                    format!("scm-su-{idx}"),
                                    icon::ADD,
                                    ICON_ROW_PX,
                                    20.0,
                                    t.text_primary,
                                    "Stage All Untracked",
                                    None,
                                    &t,
                                    &self.ctx,
                                    suppress_tips,
                                    cx.listener(move |this, _, _, cx| this.scm_stage_group(rr.clone(), true, cx)),
                                ));
                            }
                        }
                        props = props.trailing(acts.into_any_element());
                    }

                    out.push(
                        render_section_header(props, &t)
                            .pr(sp(10.0))
                            .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                                let next = hovered.then(|| gk_h.clone());
                                if this.scm.hovered_key != next {
                                    this.scm.hovered_key = next;
                                    cx.notify();
                                }
                            }))
                            .into_any_element(),
                    );
                }
                FlatScmItem::FileRow { repo_root, rel_path, status, staged, untracked } => {
                    let row_key = format!("scmf:{}:{staged}:{rel_path}", repo_root.display());
                    let is_hovered = self.scm.hovered_key.as_deref() == Some(row_key.as_str());
                    let is_selected = self.scm.selected_key.as_deref() == Some(row_key.as_str());
                    let sel_colors = SidebarSelectedColors::resolve(is_selected, focused, is_dark);
                    let on_deep_sel = sel_colors.is_some_and(|c| c.on_deep_selection);

                    let (parent, file_name) = match rel_path.rsplit_once('/') {
                        Some((p, f)) => (Some(p.to_owned()), f.to_owned()),
                        None => (None, rel_path.clone()),
                    };
                    let (ic_path, base_ic_col) = file_icon_spec(&file_name, is_dark);
                    let ic_col = if on_deep_sel {
                        ColorRgba::from_rgb(0xFFFFFF)
                    } else {
                        base_ic_col
                    };
                    let status_col = if on_deep_sel {
                        ColorRgba::from_rgb(0xFFFFFF)
                    } else {
                        git_decoration_color(status, is_dark, &t)
                    };
                    let dir_col = sel_colors.map_or(t.text_muted, |c| c.secondary_fg);
                    let hover_btn_col = sel_colors.map_or(t.text_primary, |c| c.icon_fg);
                    let badge = git_badge_letter(status).unwrap_or("M");
                    let hover_bg = rgba_color(t.list_hover_bg);
                    let sel_bg = is_selected.then(|| {
                        rgba_color(if focused {
                            t.list_active_selection_bg
                        } else {
                            t.list_inactive_selection_bg
                        })
                    });

                    let (rr_open, rp_open) = (repo_root.clone(), rel_path.clone());
                    let (rr_act, rp_act) = (repo_root.clone(), rel_path.clone());
                    let (rr_disc, rp_disc) = (repo_root.clone(), rel_path.clone());
                    let (rr_ctx, rp_ctx) = (repo_root.clone(), rel_path.clone());
                    let rp_diff = rel_path.clone();
                    let rr_diff = repo_root.clone();
                    let rk_h = row_key.clone();
                    let rk_sel_l = row_key.clone();
                    let rk_sel_r = row_key;

                    let trailing: AnyElement = if is_hovered {
                        let mut hover_acts = div()
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .gap(px(1.0))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .child(live_icon_button(
                                format!("scmf-open-{idx}"),
                                icon::GO_TO_FILE,
                                ICON_BADGE_PX,
                                18.0,
                                hover_btn_col,
                                "Open File",
                                None,
                                &t,
                                &self.ctx,
                                suppress_tips,
                                cx.listener(move |this, _, _, cx| {
                                    let _ = this.ctx.open_file(&rr_open.join(&rp_open));
                                    cx.notify();
                                }),
                            ));

                        if staged {
                            hover_acts = hover_acts.child(live_icon_button(
                                format!("scmf-unstage-{idx}"),
                                icon::MINUS,
                                ICON_BADGE_PX,
                                18.0,
                                hover_btn_col,
                                "Unstage Changes",
                                None,
                                &t,
                                &self.ctx,
                                suppress_tips,
                                cx.listener(move |this, _, _, cx| {
                                    this.scm_unstage_paths(rr_act.clone(), vec![PathBuf::from(&rp_act)], cx);
                                }),
                            ));
                        } else {
                            hover_acts = hover_acts
                                .child(live_icon_button(
                                    format!("scmf-discard-{idx}"),
                                    icon::DISCARD,
                                    ICON_BADGE_PX,
                                    18.0,
                                    hover_btn_col,
                                    if untracked { "Delete Untracked File..." } else { "Discard Changes..." },
                                    None,
                                    &t,
                                    &self.ctx,
                                    suppress_tips,
                                    cx.listener(move |this, _, _, cx| {
                                        this.confirm_modal = Some(SidebarConfirmModal::DiscardScmSingle {
                                            repo_root: rr_disc.clone(),
                                            rel_path: rp_disc.clone(),
                                            untracked,
                                        });
                                        cx.notify();
                                    }),
                                ))
                                .child(live_icon_button(
                                    format!("scmf-stage-{idx}"),
                                    icon::ADD,
                                    ICON_BADGE_PX,
                                    18.0,
                                    hover_btn_col,
                                    "Stage Changes",
                                    None,
                                    &t,
                                    &self.ctx,
                                    suppress_tips,
                                    cx.listener(move |this, _, _, cx| {
                                        this.scm_stage_paths(rr_act.clone(), vec![PathBuf::from(&rp_act)], cx);
                                    }),
                                ));
                        }
                        hover_acts.into_any_element()
                    } else {
                        div()
                            .flex_shrink_0()
                            .w(sp(14.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .text_size(sp(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgba_color(status_col))
                            .child(badge)
                            .into_any_element()
                    };

                    let mut left = div()
                        .min_w_0()
                        .flex_1()
                        .flex()
                        .items_center()
                        .gap(sp(5.0))
                        .overflow_hidden()
                        .child(codicon(ic_path, ICON_ROW_PX, hsla_color(ic_col)));

                    if let Some(dir) = parent {
                        left = left
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .min_w_0()
                                    .max_w(sp(152.0))
                                    .overflow_hidden().whitespace_nowrap()
                                    .text_size(sp(13.0))
                                    .text_color(rgba_color(status_col))
                                    .child(file_name),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .overflow_hidden().whitespace_nowrap()
                                    .text_size(sp(11.0))
                                    .text_color(rgba_color(dir_col))
                                    .child(dir),
                            );
                    } else {
                        left = left.child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .overflow_hidden().whitespace_nowrap()
                                .text_size(sp(13.0))
                                .text_color(rgba_color(status_col))
                                .child(file_name),
                        );
                    }

                    out.push(
                        div()
                            .id(SharedString::from(format!("scmf-row-{idx}")))
                            .w_full()
                            .h(sp(EXPLORER_ROW_HEIGHT))
                            .pl(sp(16.0))
                            .pr(sp(10.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(sp(6.0))
                            .font(ui_font())
                            .cursor_pointer()
                            .when_some(sel_bg, |el, bg| el.bg(bg))
                            .when(is_selected && focused && !is_dark, |el| el.border_1().border_color(rgba_color(t.border_focus)))
                            .when(!is_selected, |el| el.hover(move |s| s.bg(hover_bg)))
                            .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                                let next = hovered.then(|| rk_h.clone());
                                if this.scm.hovered_key != next {
                                    this.scm.hovered_key = next;
                                    cx.notify();
                                }
                            }))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _, window, cx| {
                                    cx.stop_propagation();
                                    window.focus(&this.focus_handle);
                                    this.ctx.set_focused_target(FocusTarget::LeftSidebar);
                                    this.scm.selected_key = Some(rk_sel_l.clone());
                                    this.open_scm_diff(&rr_diff, rp_diff.clone(), staged, cx);
                                }),
                            )
                            .on_mouse_down(
                                MouseButton::Right,
                                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                                    cx.stop_propagation();
                                    window.focus(&this.focus_handle);
                                    this.ctx.set_focused_target(FocusTarget::LeftSidebar);
                                    this.scm.selected_key = Some(rk_sel_r.clone());
                                    this.context_menu = Some(SidebarContextMenu {
                                        anchor_x: f32::from(ev.position.x),
                                        anchor_y: f32::from(ev.position.y),
                                        target: SidebarMenuTarget::ScmFile {
                                            repo_root: rr_ctx.clone(),
                                            rel_path: rp_ctx.clone(),
                                            staged,
                                            untracked,
                                        },
                                    });
                                    cx.notify();
                                }),
                            )
                            .child(left)
                            .child(trailing)
                            .into_any_element(),
                    );
                }
            }
        }
        out
    }
}
