//! IDE Explorer renderer:
//! - Pure 1:1 VS Code `35px` borderless `EXPLORER` header (`...` only; `Add Folder` mounted on
//!   the `WORKSPACE` / single-root section header toolbar)
//! - Native VS Code Empty State with prominent `[Open Folder / Add Project]` button
//! - Virtualized `22px` tree rows with VIS-10 exact alignment, 100% WCAG high-contrast selected
//!   rows (`#04395E` Dark / `#0060C0` Light — titles, icons, and Git status badges switch cleanly
//!   to crisp `#FFFFFF`), centered vertical indent guides, active-file highlight, and DnD.

use std::ops::Range;
use std::sync::Arc;

use aexus_design::{ColorRgba, ThemeTokens};
use aexus_design::geometry::{EXPLORER_ROW_HEIGHT, SIDEBAR_HEADER_HEIGHT};
use gpui::prelude::*;
use gpui::{
    AnyElement, Bounds, Context, FontWeight, MouseButton, MouseDownEvent, Pixels, SharedString,
    Window, canvas, div, px, rgb, uniform_list,
};

use super::FlatExplorerItem;
use crate::assets::{codicon, color_svg_icon, icon, os_icon_path};
use crate::components::scrollbar::render_scrollbar_for_uniform_list;
use crate::components::{
    TreeRowDensity, TreeRowProps, TreeRowTwistie, render_tree_row,
};
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::{
    DragFileGhost, DragReorderGhost, DragWorkspaceItem, SidebarContextMenu, SidebarMenuTarget,
    SidebarSelectedColors, bounds_canvas, git_badge_letter, git_decoration_color, live_icon_button,
    normalize_path_fast,
};
use crate::state::{DraggedWorkspaceFile, FocusTarget};
use crate::theme::{
    ICON_ROW_PX, ICON_TOOLBAR_PX, hsla_color, rgba_color, sp, ui_font, zoom_from_window,
};
use crate::ui_utils::file_icon_spec;

impl SidebarView {
    fn render_add_project_icon_btn(
        &self,
        t: &ThemeTokens,
        icon_col: ColorRgba,
        suppress_tips: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        div()
            .relative()
            .child(live_icon_button(
                "ide-explorer-add-project-btn",
                icon::ADD,
                ICON_ROW_PX,
                20.0,
                icon_col,
                "Add Folder to Workspace...",
                Some(if cfg!(target_os = "macos") { "⇧⌘A".into() } else { "Ctrl+Shift+A".into() }),
                t,
                &self.ctx,
                suppress_tips,
                cx.listener(|this, _, window, cx| this.trigger_add_project_local(window, cx)),
            ))
            .child(bounds_canvas(self.ctx.bounds_registry.clone(), "ide-explorer-add-project-btn"))
            .into_any_element()
    }

    pub(crate) fn render_explorer(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let workspaces = self.ctx.visible_workspaces();
        let focused = self.focus_handle.is_focused(window)
            || (!window.is_window_active()
                && self.ctx.focused_target() == FocusTarget::LeftSidebar);
        let suppress_tips = self.suppress_tooltips();
        let zoom = zoom_from_window(window);

        let more_btn = live_icon_button(
            "ide-explorer-more-btn",
            icon::ELLIPSIS,
            ICON_TOOLBAR_PX,
            22.0,
            t.text_primary,
            "Views and More Actions...",
            None,
            &t,
            &self.ctx,
            suppress_tips,
            cx.listener(|this, _, _, cx| {
                this.context_menu = Some(SidebarContextMenu {
                    anchor_x: (this.sidebar_width_px - 20.0).max(16.0),
                    anchor_y: SIDEBAR_HEADER_HEIGHT + 2.0,
                    target: SidebarMenuTarget::ExplorerHeaderMore,
                });
                cx.notify();
            }),
        );

        let header = div()
            .id("ide-explorer-header")
            .w_full()
            .h(sp(SIDEBAR_HEADER_HEIGHT))
            .pl(sp(20.0))
            .pr(sp(8.0))
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(6.0))
            .child(
                div()
                    .text_size(sp(11.0))
                    .font_weight(FontWeight::NORMAL)
                    .text_color(rgba_color(t.text_primary))
                    .child("EXPLORER"),
            )
            .child(div().flex().items_center().gap(sp(2.0)).child(more_btn));

        let mut body = div()
            .id("explorer-body")
            .min_h_0()
            .flex_1()
            .w_full()
            .flex()
            .flex_col()
            .overflow_hidden();

        let open_tabs = self.ctx.doc_store.tabs_snapshot();
        let has_open_editors = !open_tabs.is_empty();
        if has_open_editors {
            body = body.child(self.render_open_editors_section(&open_tabs, focused, cx));
        }

        if workspaces.is_empty() {
            body = body.child(self.render_explorer_empty_state(cx));
        } else {
            let multi_root = workspaces.len() > 1;
            if multi_root {
                body = body.child(self.render_workspace_section_header(has_open_editors, cx));
            }
            if !multi_root || self.explorer.workspace_section_expanded {
                let count = self.explorer.flat_items.len();
                let vp_h = self
                    .explorer
                    .viewport_height_px
                    .lock()
                    .map(|g| *g)
                    .unwrap_or(400.0);
                let vp_cell = Arc::clone(&self.explorer.viewport_height_px);
                let bounds_reg = self.ctx.bounds_registry.clone();
                let tree = uniform_list(
                    "explorer-tree",
                    count,
                    cx.processor(move |this, range: Range<usize>, window, cx| {
                        this.render_explorer_range(range, has_open_editors, window, cx)
                    }),
                )
                .track_scroll(self.explorer.scroll_handle.clone())
                .size_full()
                .flex_1()
                .min_h_0();

                let tracker = canvas(
                    move |bounds: Bounds<Pixels>, _, _| {
                        bounds_reg.record_bounds("explorer-tree", bounds);
                        if let Ok(mut g) = vp_cell.lock() {
                            *g = f32::from(bounds.size.height);
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .inset_0();

                body = body.child(
                    div()
                        .group("explorer-tree-guides")
                        .relative().min_h_0().flex_1().w_full().flex().flex_col().overflow_hidden()
                        .child(tree)
                        .child(render_scrollbar_for_uniform_list(
                            t,
                            &self.explorer.scroll_handle,
                            count,
                            EXPLORER_ROW_HEIGHT * zoom,
                            vp_h,
                        ))
                        .child(tracker),
                );
            } else {
                body = body.child(div().flex_1().min_h_0());
            }
        }

        body = body.child(self.render_outline_section(cx));

        div()
            .id("ide-explorer-view")
            .w_full().h_full().bg(rgba_color(t.sidebar_bg)).font(ui_font())
            .flex().flex_col().overflow_hidden()
            .child(header)
            .child(body)
            .into_any_element()
    }

    fn render_explorer_empty_state(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        div()
            .id("ide-explorer-empty")
            .flex_1().w_full().px(sp(16.0)).py(sp(20.0)).flex().flex_col().gap(sp(10.0))
            .child(
                div()
                    .text_size(sp(13.0)).line_height(sp(18.0)).text_color(rgba_color(t.text_muted))
                    .child("You have not yet opened a folder."),
            )
            .child(
                div()
                    .id("ide-empty-add-project-btn")
                    .debug_selector(|| "ide-empty-add-project-btn".to_owned())
                    .relative().w_full().h(sp(28.0)).px(sp(12.0)).rounded(px(4.0))
                    .bg(rgba_color(t.button_bg)).hover(|s| s.bg(rgba_color(t.button_hover_bg)))
                    .cursor_pointer().flex().items_center().justify_center().gap(sp(6.0))
                    .text_size(sp(12.0)).font_weight(FontWeight::MEDIUM).text_color(rgb(0xFFFFFF))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _, window, cx| this.trigger_add_project_local(window, cx)))
                    .child(codicon(icon::FOLDER_LIBRARY, ICON_ROW_PX, rgb(0xFFFFFF)))
                    .child("Open Folder / Add Project")
                    .child(bounds_canvas(self.ctx.bounds_registry.clone(), "ide-empty-add-project-btn")),
            )
            .child(
                div()
                    .id("ide-empty-add-remote-btn")
                    .debug_selector(|| "ide-empty-add-remote-btn".to_owned())
                    .w_full()
                    .h(sp(26.0))
                    .px(sp(10.0))
                    .rounded(px(4.0))
                    .bg(rgba_color(if t.button_sec_bg.a() == 0 {
                        ColorRgba::from_rgb(0x313131)
                    } else {
                        t.button_sec_bg
                    }))
                    .border_1()
                    .border_color(rgba_color(t.border_subtle))
                    .hover(move |s| {
                        s.bg(rgba_color(if is_dark {
                            ColorRgba::from_rgb(0x3C3C3C)
                        } else {
                            ColorRgba::from_rgb(0xCCCCCC)
                        }))
                    })
                    .active(|s| s.bg(rgba_color(t.toolbar_active_bg)))
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .justify_center()
                    .gap(sp(6.0))
                    .text_size(sp(12.0))
                    .text_color(rgba_color(t.text_primary))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _, window, cx| this.trigger_add_project_remote(window, cx)))
                    .child(codicon(icon::CLOUD, ICON_ROW_PX, hsla_color(t.text_primary)))
                    .child("Add Remote SSH Project"),
            )
            .into_any_element()
    }

    fn render_workspace_section_header(
        &mut self,
        show_top_border: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let suppress_tips = self.suppress_tooltips();
        let expanded = self.explorer.workspace_section_expanded;
        let is_hovered = self.explorer.hovered_key.as_deref() == Some("ws-section-hdr");
        let chevron = if expanded { icon::CHEVRON_DOWN } else { icon::CHEVRON_RIGHT };
        let active_local_ws = self
            .ctx
            .current_workspace()
            .filter(|w| w.root.is_local())
            .or_else(|| self.ctx.visible_workspaces().into_iter().find(|w| w.root.is_local()));

        let mut row = div()
            .id("explorer-workspace-section-hdr")
            .debug_selector(|| "explorer-workspace-section-hdr".to_owned())
            .w_full().h(sp(22.0)).pl(sp(4.0)).pr(sp(6.0)).flex_shrink_0()
            .when(show_top_border, |el| el.border_t_1().border_color(rgba_color(t.border_subtle)))
            .flex().items_center().justify_between().gap(sp(4.0))
            .font(ui_font()).cursor_pointer()
            .hover(move |s| s.bg(rgba_color(t.list_hover_bg)))
            .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                let next = hovered.then(|| "ws-section-hdr".to_owned());
                if this.explorer.hovered_key != next {
                    this.explorer.hovered_key = next;
                    cx.notify();
                }
            }))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                cx.stop_propagation();
                this.explorer.workspace_section_expanded = !this.explorer.workspace_section_expanded;
                this.rebuild_explorer_items();
                cx.notify();
            }))
            .child(
                div().min_w_0().flex_1().flex().items_center().gap(sp(2.0))
                    .child(
                        div().w(sp(16.0)).h(sp(16.0)).flex_shrink_0().flex().items_center().justify_center()
                            .child(codicon(chevron, ICON_ROW_PX, hsla_color(t.text_primary))),
                    )
                    .child(
                        div().min_w_0().overflow_hidden().whitespace_nowrap()
                            .text_size(sp(11.0)).font_weight(FontWeight::BOLD)
                            .text_color(rgba_color(t.text_primary)).child("WORKSPACE"),
                    ),
            );

        if is_hovered {
            let mut trailing = div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(1.0))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
            if let Some(ws) = active_local_ws {
                let (ws_nf, ws_nd) = (ws.id.clone(), ws.id.clone());
                trailing = trailing
                    .child(live_icon_button("ws-sec-nf", icon::NEW_FILE, ICON_ROW_PX, 20.0, t.text_primary, "New File...", None, &t, &self.ctx, suppress_tips, cx.listener(move |this, _, w, cx| this.start_inline_new_entry(ws_nf.clone(), String::new(), false, w, cx))))
                    .child(live_icon_button("ws-sec-nd", icon::NEW_FOLDER, ICON_ROW_PX, 20.0, t.text_primary, "New Folder...", None, &t, &self.ctx, suppress_tips, cx.listener(move |this, _, w, cx| this.start_inline_new_entry(ws_nd.clone(), String::new(), true, w, cx))));
            }
            trailing = trailing
                .child(live_icon_button("ws-sec-ref", icon::REFRESH, ICON_ROW_PX, 20.0, t.text_primary, "Refresh Explorer", None, &t, &self.ctx, suppress_tips, cx.listener(|this, _, _, cx| this.refresh_tree(cx))))
                .child(live_icon_button("ws-sec-col", icon::COLLAPSE_ALL, ICON_ROW_PX, 20.0, t.text_primary, "Collapse Folders in Explorer", None, &t, &self.ctx, suppress_tips, cx.listener(|this, _, _, cx| this.collapse_all_dirs(None, cx))))
                .child(self.render_add_project_icon_btn(&t, t.text_primary, suppress_tips, cx));
            row = row.child(trailing);
        }

        row.into_any_element()
    }

    fn render_explorer_range(
        &mut self,
        range: Range<usize>,
        has_open_editors: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let focused = self.focus_handle.is_focused(window)
            || (!window.is_window_active()
                && self.ctx.focused_target() == FocusTarget::LeftSidebar);
        let suppress_tips = self.suppress_tooltips();
        let active_ws_id = self.ctx.current_workspace().map(|w| w.id);
        let active_resource = self
            .ctx
            .doc_store
            .active_document()
            .and_then(|doc_id| self.ctx.doc_store.get(&doc_id))
            .and_then(|buf_lock| {
                buf_lock.read().ok().map(|buf| buf.resource().clone())
            });
        let workspaces = self.ctx.visible_workspaces();
        let multi_root = workspaces.len() > 1;
        let mut out = Vec::with_capacity(range.len());

        for idx in range {
            let Some(item) = self.explorer.flat_items.get(idx).cloned() else {
                continue;
            };
            match item {
                FlatExplorerItem::WorkspaceRoot { ws_id, name, root_path, is_remote, os_kind, host_label, expanded } => {
                    let rk = format!("ws:{}", ws_id.as_str());
                    let is_hovered = self.explorer.hovered_key.as_deref() == Some(rk.as_str());
                    let is_active_ws = active_ws_id.as_ref() == Some(&ws_id);
                    let is_sel = self.explorer.selected_key.as_ref() == Some(&(ws_id.clone(), String::new()));
                    let sel_colors = SidebarSelectedColors::resolve(is_sel, focused, is_dark);
                    let brand_dark = sel_colors.map_or(is_dark, |c| c.use_dark_brand_icon);
                    let hover_btn_col = sel_colors.map_or(t.text_primary, |c| c.icon_fg);
                    let (ws_nf, ws_nd, ws_col, ws_tog) = (ws_id.clone(), ws_id.clone(), ws_id.clone(), ws_id.clone());
                    let (ws_ctx, ws_drop, root_drop, name_ctx, root_ctx) =
                        (ws_id.clone(), ws_id.clone(), root_path.clone(), name.clone(), root_path.clone());
                    let rk_h = rk.clone();
                    let drag_ws = DragWorkspaceItem { ws_id: ws_id.clone(), label: name.clone() };

                    if multi_root {
                        let mut hover_acts = div()
                            .flex()
                            .items_center()
                            .gap(px(1.0))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
                        if !is_remote {
                            hover_acts = hover_acts
                                .child(live_icon_button(format!("ws-nf-{}", ws_id.as_str()), icon::NEW_FILE, ICON_ROW_PX, 20.0, hover_btn_col, "New File...", None, &t, &self.ctx, suppress_tips, cx.listener(move |this, _, w, cx| this.start_inline_new_entry(ws_nf.clone(), String::new(), false, w, cx))))
                                .child(live_icon_button(format!("ws-nd-{}", ws_id.as_str()), icon::NEW_FOLDER, ICON_ROW_PX, 20.0, hover_btn_col, "New Folder...", None, &t, &self.ctx, suppress_tips, cx.listener(move |this, _, w, cx| this.start_inline_new_entry(ws_nd.clone(), String::new(), true, w, cx))));
                        }
                        hover_acts = hover_acts.child(live_icon_button(
                            format!("ws-col-{}", ws_id.as_str()),
                            icon::COLLAPSE_ALL,
                            ICON_ROW_PX,
                            20.0,
                            hover_btn_col,
                            "Collapse Folders",
                            None,
                            &t,
                            &self.ctx,
                            suppress_tips,
                            cx.listener(move |this, _, _, cx| this.collapse_all_dirs(Some(&ws_col), cx)),
                        ));

                        let twistie = if expanded { TreeRowTwistie::Expanded } else { TreeRowTwistie::Collapsed };
                        let mut props = TreeRowProps::new(
                            format!("exp-ws-{}", ws_id.as_str()),
                            TreeRowDensity::Explorer,
                            name,
                        )
                        .depth(0)
                        .base_indent(8.0)
                        .twistie(twistie)
                        .leading_icon(color_svg_icon(os_icon_path(os_kind, brand_dark), 15.0).into_any_element())
                        .title_strong(is_active_ws)
                        .selected(is_sel, focused)
                        .hovered(is_hovered)
                        .hover_actions(hover_acts.into_any_element())
                        .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                            let next = hovered.then(|| rk_h.clone());
                            if this.explorer.hovered_key != next {
                                this.explorer.hovered_key = next;
                                cx.notify();
                            }
                        }))
                        .on_mouse_down(cx.listener(move |this, _, window, cx| {
                            window.focus(&this.focus_handle);
                            this.ctx.set_focused_target(FocusTarget::LeftSidebar);
                            this.ctx.select_workspace(&ws_tog);
                            this.explorer.selected_key = Some((ws_tog.clone(), String::new()));
                            this.toggle_workspace_root(&ws_tog, cx);
                        }))
                        .on_right_click(cx.listener(move |this, ev: &MouseDownEvent, _, cx| {
                            cx.stop_propagation();
                            this.ctx.select_workspace(&ws_ctx);
                            this.explorer.selected_key = Some((ws_ctx.clone(), String::new()));
                            this.context_menu = Some(SidebarContextMenu {
                                anchor_x: f32::from(ev.position.x),
                                anchor_y: f32::from(ev.position.y),
                                target: SidebarMenuTarget::ExplorerWorkspace { ws_id: ws_ctx.clone(), ws_name: name_ctx.clone(), ws_root: root_ctx.clone(), is_remote },
                            });
                            cx.notify();
                        }));

                        if let Some(sel) = sel_colors {
                            props = props.title_color(sel.primary_fg);
                        }
                        if let Some(host_alias) = host_label {
                            props = props.subtitle(host_alias);
                        }

                        let row = render_tree_row(props, &t)
                            .on_drag(drag_ws, move |drag, _, _, cx| {
                                let lbl = SharedString::from(drag.label.clone());
                                cx.new(|_| DragReorderGhost { label: lbl, icon_path: icon::FOLDER, theme: t })
                            })
                            .drag_over::<DragWorkspaceItem>(move |s, _, _, _| s.border_t_2().border_color(rgba_color(t.border_focus)))
                            .on_drop(cx.listener(move |this, drag: &DragWorkspaceItem, _, cx| {
                                if this.ctx.reorder_workspace(&drag.ws_id, &ws_drop) {
                                    this.rebuild_explorer_items();
                                    cx.notify();
                                }
                            }))
                            .when(!is_remote, |el| {
                                el.drag_over::<DraggedWorkspaceFile>(move |s, _, _, _| s.bg(rgba_color(t.list_hover_bg)))
                                    .on_drop(cx.listener(move |this, drag: &DraggedWorkspaceFile, _, cx| {
                                        this.move_explorer_file_into_dir(std::path::PathBuf::from(&drag.full_path), root_drop.clone(), cx);
                                    }))
                            });
                        out.push(row.into_any_element());
                    } else {
                        let mut actions = div().flex().items_center().gap(px(1.0));
                        if !is_remote {
                            actions = actions
                                .child(live_icon_button(format!("ws-nf-{}", ws_id.as_str()), icon::NEW_FILE, ICON_ROW_PX, 20.0, hover_btn_col, "New File...", None, &t, &self.ctx, suppress_tips, cx.listener(move |this, _, w, cx| this.start_inline_new_entry(ws_nf.clone(), String::new(), false, w, cx))))
                                .child(live_icon_button(format!("ws-nd-{}", ws_id.as_str()), icon::NEW_FOLDER, ICON_ROW_PX, 20.0, hover_btn_col, "New Folder...", None, &t, &self.ctx, suppress_tips, cx.listener(move |this, _, w, cx| this.start_inline_new_entry(ws_nd.clone(), String::new(), true, w, cx))));
                        }
                        actions = actions
                            .child(live_icon_button(format!("ws-ref-{}", ws_id.as_str()), icon::REFRESH, ICON_ROW_PX, 20.0, hover_btn_col, "Refresh Explorer", None, &t, &self.ctx, suppress_tips, cx.listener(|this, _, _, cx| this.refresh_tree(cx))))
                            .child(live_icon_button(format!("ws-col-{}", ws_id.as_str()), icon::COLLAPSE_ALL, ICON_ROW_PX, 20.0, hover_btn_col, "Collapse Folders", None, &t, &self.ctx, suppress_tips, cx.listener(move |this, _, _, cx| this.collapse_all_dirs(Some(&ws_col), cx))));

                        let chevron = if expanded { icon::CHEVRON_DOWN } else { icon::CHEVRON_RIGHT };
                        let hdr_id = format!("exp-ws-{}", ws_id.as_str());
                        let hdr_sel = hdr_id.clone();
                        let hdr_fg = sel_colors.map_or(t.text_primary, |c| c.primary_fg);
                        let hdr_sub_fg = sel_colors.map_or(t.text_muted, |c| c.secondary_fg);

                        let mut left = div()
                            .min_w_0()
                            .flex_1()
                            .flex()
                            .items_center()
                            .gap(sp(2.0))
                            .child(
                                div()
                                    .w(sp(16.0))
                                    .h(sp(16.0))
                                    .flex_shrink_0()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .child(codicon(chevron, ICON_ROW_PX, hsla_color(hdr_fg))),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .overflow_hidden()
                                    .whitespace_nowrap()
                                    .text_size(sp(11.0))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgba_color(hdr_fg))
                                    .child(name.to_uppercase()),
                            );
                        if let Some(host_alias) = host_label {
                            left = left.child(
                                div()
                                    .flex_shrink_0()
                                    .ml(sp(4.0))
                                    .text_size(sp(11.0))
                                    .text_color(rgba_color(hdr_sub_fg))
                                    .child(host_alias),
                            );
                        }

                        let mut row = div()
                            .id(SharedString::from(hdr_id))
                            .debug_selector(move || hdr_sel.clone())
                            .relative()
                            .w_full()
                            .h(sp(22.0))
                            .pl(sp(4.0))
                            .pr(sp(6.0))
                            .when(has_open_editors, |el| el.border_t_1().border_color(rgba_color(t.border_subtle)))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(sp(4.0))
                            .font(ui_font())
                            .cursor_pointer()
                            .when(!is_sel, |el| el.hover(move |s| s.bg(rgba_color(t.list_hover_bg))))
                            .when(is_sel, |el| el.bg(rgba_color(if focused { t.list_active_selection_bg } else { t.list_inactive_selection_bg })))
                            .when(is_sel && focused && !is_dark, |el| el.border_1().border_color(rgba_color(t.border_focus)))
                            .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, window, cx| {
                                cx.stop_propagation();
                                window.focus(&this.focus_handle);
                                this.ctx.set_focused_target(FocusTarget::LeftSidebar);
                                this.ctx.select_workspace(&ws_tog);
                                this.explorer.selected_key = Some((ws_tog.clone(), String::new()));
                                this.toggle_workspace_root(&ws_tog, cx);
                            }))
                            .child(left);
                        if is_hovered {
                            let trailing = div()
                                .flex_shrink_0()
                                .flex()
                                .items_center()
                                .gap(px(1.0))
                                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                .child(actions)
                                .child(self.render_add_project_icon_btn(&t, hover_btn_col, suppress_tips, cx));
                            row = row.child(trailing);
                        }
                        let row = row
                            .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                                let next = hovered.then(|| rk_h.clone());
                                if this.explorer.hovered_key != next {
                                    this.explorer.hovered_key = next;
                                    cx.notify();
                                }
                            }))
                            .on_mouse_down(MouseButton::Right, cx.listener(move |this, ev: &MouseDownEvent, _, cx| {
                                cx.stop_propagation();
                                this.ctx.select_workspace(&ws_ctx);
                                this.explorer.selected_key = Some((ws_ctx.clone(), String::new()));
                                this.context_menu = Some(SidebarContextMenu {
                                    anchor_x: f32::from(ev.position.x),
                                    anchor_y: f32::from(ev.position.y),
                                    target: SidebarMenuTarget::ExplorerWorkspace { ws_id: ws_ctx.clone(), ws_name: name_ctx.clone(), ws_root: root_ctx.clone(), is_remote },
                                });
                                cx.notify();
                            }))
                            .when(!is_remote, |el| {
                                el.drag_over::<DraggedWorkspaceFile>(move |s, _, _, _| s.bg(rgba_color(t.list_hover_bg)))
                                    .on_drop(cx.listener(move |this, drag: &DraggedWorkspaceFile, _, cx| {
                                        this.move_explorer_file_into_dir(std::path::PathBuf::from(&drag.full_path), root_drop.clone(), cx);
                                    }))
                            });
                        out.push(row.into_any_element());
                    }
                }
                FlatExplorerItem::InlineInput { depth, is_dir, .. } => {
                    if let Some(ref edit) = self.explorer.inline_edit {
                        let indent = 8.0 + (depth as f32) * 8.0;
                        let ic = if is_dir { icon::FOLDER } else { icon::FILE };
                        out.push(
                            div()
                                .w_full()
                                .h(sp(EXPLORER_ROW_HEIGHT))
                                .pl(sp(indent + 16.0))
                                .pr(sp(8.0))
                                .flex()
                                .items_center()
                                .gap(sp(6.0))
                                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                .child(codicon(ic, ICON_TOOLBAR_PX, hsla_color(t.text_muted)))
                                .child(div().min_w_0().flex_1().child(edit.input.clone()))
                                .into_any_element(),
                        );
                    }
                }
                FlatExplorerItem::Entry {
                    ws_id, ws_root, rel_path, full_path, name, is_dir, is_remote, depth, expanded, git_status,
                } => {
                    let is_active_doc = !is_dir && active_resource.as_ref().is_some_and(|resource| {
                        let same_host = workspaces.iter().any(|ws| {
                            ws.id == ws_id && ws.root.host == resource.host
                        });
                        same_host && if is_remote {
                            resource.path.as_str() == full_path.to_string_lossy().as_ref()
                        } else {
                            normalize_path_fast(&resource.path)
                                == normalize_path_fast(&full_path.to_string_lossy())
                        }
                    });
                    let is_sel = self.explorer.selected_key.as_ref()
                        == Some(&(ws_id.clone(), rel_path.clone()))
                        || is_active_doc;
                    let sel_colors = SidebarSelectedColors::resolve(is_sel, focused, is_dark);
                    let on_deep_sel = sel_colors.is_some_and(|c| c.on_deep_selection);

                    let (ic_path, base_ic_col) = if is_dir {
                        (if expanded { icon::FOLDER_OPENED } else { icon::FOLDER }, t.text_muted)
                    } else {
                        file_icon_spec(&name, is_dark)
                    };
                    // Never render dark-blue/gray icons on `#04395E` Dark or `#0060C0` Light selected rows!
                    let ic_col = if let Some(sel) = sel_colors
                        && sel.on_deep_selection
                    {
                        sel.icon_fg
                    } else {
                        base_ic_col
                    };

                    let title_col = if let Some(sel) = sel_colors
                        && sel.on_deep_selection
                    {
                        Some(sel.primary_fg)
                    } else {
                        git_status.map(|st| git_decoration_color(st, is_dark, &t))
                    };
                    let twistie = if is_dir {
                        if expanded { TreeRowTwistie::Expanded } else { TreeRowTwistie::Collapsed }
                    } else {
                        TreeRowTwistie::Spacer
                    };

                    let (w_c, rel_c, fp_c) = (ws_id.clone(), rel_path.clone(), full_path.clone());
                    let (w_ctx, r_ctx, rel_ctx, fp_ctx, nm_ctx) = (ws_id.clone(), ws_root.clone(), rel_path.clone(), full_path.clone(), name.clone());

                    let mut props = TreeRowProps::new(format!("exp-row-{}-{}", ws_id.as_str(), rel_path), TreeRowDensity::Explorer, name.clone())
                        .depth(depth)
                        .base_indent(8.0)
                        .twistie(twistie)
                        .leading_icon(codicon(ic_path, ICON_TOOLBAR_PX, hsla_color(ic_col)).into_any_element())
                        .selected(is_sel, focused)
                        .on_mouse_down(cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                            window.focus(&this.focus_handle);
                            this.ctx.set_focused_target(FocusTarget::LeftSidebar);
                            this.ctx.select_workspace(&w_c);
                            this.explorer.selected_key = Some((w_c.clone(), rel_c.clone()));
                            if is_dir {
                                this.toggle_dir(&w_c, &rel_c, cx);
                            } else {
                                this.open_explorer_file(&w_c, &fp_c, &rel_c, ev.click_count < 2, cx);
                            }
                        }))
                        .on_right_click(cx.listener(move |this, ev: &MouseDownEvent, _, cx| {
                            cx.stop_propagation();
                            this.ctx.select_workspace(&w_ctx);
                            this.explorer.selected_key = Some((w_ctx.clone(), rel_ctx.clone()));
                            this.context_menu = Some(SidebarContextMenu {
                                anchor_x: f32::from(ev.position.x),
                                anchor_y: f32::from(ev.position.y),
                                target: SidebarMenuTarget::ExplorerEntry { ws_id: w_ctx.clone(), ws_root: r_ctx.clone(), rel_path: rel_ctx.clone(), full_path: fp_ctx.clone(), name: nm_ctx.clone(), is_dir, is_remote },
                            });
                            cx.notify();
                        }));

                    if let Some(col) = title_col {
                        props = props.title_color(col);
                    }
                    if let Some(st) = git_status
                        && let Some(badge) = git_badge_letter(st)
                    {
                        let bcol = if on_deep_sel {
                            ColorRgba::from_rgb(0xFFFFFF)
                        } else {
                            git_decoration_color(st, is_dark, &t)
                        };
                        props = props.trailing_meta(
                            div()
                                .text_size(sp(11.0))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgba_color(bcol))
                                .child(badge)
                                .into_any_element(),
                        );
                    }

                    let mut row = render_tree_row(props, &t);
                    for d in 0..depth {
                        let guide_x = 16.0 + (d as f32) * 8.0;
                        row = row.child(
                            div()
                                .absolute()
                                .left(sp(guide_x))
                                .top_0()
                                .bottom_0()
                                .w(px(1.0))
                                .bg(rgba_color(t.border_subtle.with_alpha(0.0)))
                                .group_hover("explorer-tree-guides", move |s| {
                                    s.bg(rgba_color(t.border_subtle.with_alpha(0.55)))
                                }),
                        );
                    }

                    // DraggedWorkspaceFile is a local filesystem payload. A remote
                    // path is not a valid local move/open target, even if it has the same spelling.
                    if !is_remote {
                        let drag_payload = DraggedWorkspaceFile { full_path: full_path.to_string_lossy().into_owned(), label: name.clone() };
                        let ghost_name = SharedString::from(name);
                        row = row.on_drag(drag_payload, move |_, _, _, cx| cx.new(|_| DragFileGhost { label: ghost_name.clone(), is_dir, theme: t }));
                    }
                    if is_dir && !is_remote {
                        let drop_dst = full_path;
                        row = row
                            .drag_over::<DraggedWorkspaceFile>(move |s, _, _, _| s.bg(rgba_color(t.list_hover_bg)))
                            .on_drop(cx.listener(move |this, drag: &DraggedWorkspaceFile, _, cx| {
                                this.move_explorer_file_into_dir(std::path::PathBuf::from(&drag.full_path), drop_dst.clone(), cx);
                            }));
                    }
                    out.push(row.into_any_element());
                }
            }
        }
        out
    }
}
