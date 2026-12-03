//! Collapsible `OPEN EDITORS` and `OUTLINE` (O(1) async `DocumentStore::symbols_for_document`)
//! sections for IDE Explorer.

use std::sync::Arc;

use aexus_design::geometry::EXPLORER_ROW_HEIGHT;
use aexus_doc::SymbolKind;
use gpui::prelude::*;
use gpui::{AnyElement, Context, MouseButton, MouseDownEvent, SharedString, div, rgb};

use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::components::{
    SectionHeaderProps, TreeRowDensity, TreeRowProps, render_section_header, render_tree_row,
};
use crate::sidebar::SidebarView;
use crate::sidebar::helpers::{
    SidebarContextMenu, SidebarMenuTarget, SidebarSelectedColors, live_icon_button,
    render_vscode_badge,
};
use crate::theme::{ICON_BADGE_PX, ICON_ROW_PX, hsla_color, rgba_color, sp};
use crate::ui_utils::file_icon_spec;

fn outline_symbol_icon(kind: SymbolKind) -> &'static str {
    match kind {
        SymbolKind::Function | SymbolKind::Method => icon::FILE_CODE,
        SymbolKind::Struct | SymbolKind::Class | SymbolKind::Enum | SymbolKind::Impl => {
            icon::LIST_TREE
        }
        SymbolKind::Trait | SymbolKind::Interface => icon::PLUG,
        SymbolKind::Module => icon::FOLDER,
        SymbolKind::Constant => icon::KEY,
        SymbolKind::Heading | SymbolKind::Section => icon::LIST_FLAT,
    }
}

impl SidebarView {
    pub(crate) fn render_open_editors_section(
        &mut self,
        tabs: &[aexus_contract::EditorTabSummary],
        focused: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let expanded = self.explorer.open_editors_expanded;
        let active_doc = self.ctx.doc_store.active_document();
        let suppress_tips = self.suppress_tooltips();

        let unsaved_count = tabs.iter().filter(|tab| tab.dirty).count();
        let mut header_props =
            SectionHeaderProps::new("explorer-open-editors-hdr", "OPEN EDITORS", expanded)
                .top_border(false)
                .on_toggle(cx.listener(|this, _, _, cx| {
                    this.explorer.open_editors_expanded = !this.explorer.open_editors_expanded;
                    cx.notify();
                }));
        if unsaved_count > 0 {
            header_props = header_props.trailing(
                render_vscode_badge(format!("{unsaved_count} unsaved"), is_dark, false)
                    .into_any_element(),
            );
        }
        let header = render_section_header(header_props, &t);

        let mut section = div().w_full().flex_shrink_0().flex().flex_col().child(header);
        if expanded {
            let max_rows = tabs.len().min(8);
            let mut list = div()
                .id("explorer-open-editors-list")
                .w_full()
                .max_h(sp(EXPLORER_ROW_HEIGHT * (max_rows as f32).max(1.0)))
                .overflow_y_scroll()
                .flex()
                .flex_col();

            for tab in tabs {
                let row_key = format!("oe:{}", tab.document_id.as_str());
                let is_hovered = self.explorer.hovered_key.as_deref() == Some(row_key.as_str());
                let is_sel = active_doc.as_ref() == Some(&tab.document_id);
                let sel_colors = SidebarSelectedColors::resolve(is_sel, focused, is_dark);
                let on_deep_sel = sel_colors.is_some_and(|c| c.on_deep_selection);
                let (ic_path, base_ic_col) = file_icon_spec(&tab.title, is_dark);
                let ic_col = if on_deep_sel {
                    sel_colors.unwrap().icon_fg
                } else {
                    base_ic_col
                };
                let close_col = sel_colors.map_or(t.text_muted, |c| c.icon_fg);
                let dirty_col = sel_colors.map_or(t.text_strong, |c| c.primary_fg);

                let doc_id = tab.document_id.clone();
                let doc_close = tab.document_id.clone();
                let doc_ctx = tab.document_id.clone();
                let path_ctx = tab.resource.path.clone();
                let is_local = tab.resource.is_local();
                let is_preview = !tab.pinned;
                let rk_hover = row_key.clone();

                let close_btn = live_icon_button(
                    format!("oe-close-{}", tab.document_id.as_str()),
                    icon::CLOSE,
                    ICON_BADGE_PX,
                    18.0,
                    close_col,
                    "Close Editor",
                    Some("⌘W".into()),
                    &t,
                    &self.ctx,
                    suppress_tips,
                    cx.listener(move |_, _, window, cx| {
                        window.dispatch_action(Box::new(crate::actions::CloseEditorTab(doc_close.clone())), cx);
                    }),
                )
                .into_any_element();

                let mut props = TreeRowProps::new(
                    format!("oe-row-{}", tab.document_id.as_str()),
                    TreeRowDensity::Explorer,
                    tab.title.clone(),
                )
                .base_indent(12.0)
                .leading_icon(codicon(ic_path, ICON_ROW_PX, hsla_color(ic_col)).into_any_element())
                .selected(is_sel, focused)
                .hovered(is_hovered)
                .hover_actions(close_btn)
                .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                    let next = hovered.then(|| rk_hover.clone());
                    if this.explorer.hovered_key != next {
                        this.explorer.hovered_key = next;
                        cx.notify();
                    }
                }))
                .on_mouse_down(cx.listener(move |this, ev: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    let entry = crate::state::CenterTabEntry::Document(doc_id.clone());
                    this.ctx.activate_center_tab(&entry);
                    if ev.click_count >= 2 {
                        this.ctx.pin_tab(&doc_id);
                    }
                    cx.notify();
                }))
                .on_right_click(cx.listener(move |this, ev: &MouseDownEvent, _, cx| {
                    cx.stop_propagation();
                    this.context_menu = Some(SidebarContextMenu {
                        anchor_x: f32::from(ev.position.x),
                        anchor_y: f32::from(ev.position.y),
                        target: SidebarMenuTarget::OpenEditor {
                            doc_id: doc_ctx.clone(),
                            path: path_ctx.clone(),
                            is_local,
                            is_preview,
                        },
                    });
                    cx.notify();
                }));

                if let Some(sel) = sel_colors {
                    props = props.title_color(sel.primary_fg);
                }
                if tabs.iter().any(|other| other.document_id != tab.document_id && other.title == tab.title) {
                    props = props.subtitle(self.ctx.resource_parent_label(&tab.resource, true));
                }
                if tab.dirty {
                    props = props.trailing_meta(
                        div()
                            .size(sp(6.0))
                            .rounded_full()
                            .bg(rgba_color(dirty_col))
                            .into_any_element(),
                    );
                }
                list = list.child(render_tree_row(props, &t));
            }
            section = section.child(list);
        }
        section.into_any_element()
    }

    pub(crate) fn render_outline_section(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let expanded = self.explorer.outline_expanded;
        let symbols = self.explorer.outline_symbols.clone();
        let suppress_tips = self.suppress_tooltips();

        let header = render_section_header(
            SectionHeaderProps::new("explorer-outline-hdr", "OUTLINE", expanded)
                .top_border(true)
                .on_toggle(cx.listener(|this, _, _, cx| {
                    this.explorer.outline_expanded = !this.explorer.outline_expanded;
                    this.sync_outline_symbols();
                    cx.notify();
                })),
            &t,
        );

        let mut section = div().w_full().flex_shrink_0().flex().flex_col().child(header);
        if expanded {
            let mut list = div()
                .id("explorer-outline-list")
                .w_full()
                .max_h(sp(176.0))
                .overflow_y_scroll()
                .flex()
                .flex_col();

            if symbols.is_empty() {
                list = list.child(
                    div()
                        .px(sp(16.0))
                        .py(sp(8.0))
                        .text_size(sp(12.0))
                        .text_color(rgba_color(t.text_muted))
                        .child("No symbols in active editor."),
                );
            } else {
                let hover_bg = rgba_color(t.list_hover_bg);
                let active_bg = rgba_color(t.toolbar_active_bg);
                for (i, sym) in symbols.iter().enumerate() {
                    let line = sym.line;
                    let doc_id = self.explorer.outline_doc_id.clone();
                    let sym_rgb = sym.kind.color_rgb(is_dark);
                    let sym_icon = outline_symbol_icon(sym.kind);
                    let indent = 12.0 + (sym.depth as f32) * 10.0;
                    let sym_tip = format!("{} ({}) — line {}", sym.name, sym.kind.label(), sym.line);
                    let ctx_tip = Arc::clone(&self.ctx);
                    list = list.child(
                        div()
                            .id(SharedString::from(format!("outline-sym-{i}")))
                            .h(sp(EXPLORER_ROW_HEIGHT))
                            .pl(sp(indent))
                            .pr(sp(8.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(sp(6.0))
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_bg))
                            .active(move |s| s.bg(active_bg))
                            .when(!suppress_tips, move |el| {
                                el.tooltip(chrome_tooltip_live(sym_tip, None, ctx_tip))
                            })
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    if let Some(ref did) = doc_id {
                                        this.ctx.set_jump_to_line_request(did.clone(), line);
                                        this.ctx.request_editor_focus();
                                        cx.notify();
                                    }
                                }),
                            )
                            .child(
                                div()
                                    .min_w_0()
                                    .flex_1()
                                    .flex()
                                    .items_center()
                                    .gap(sp(6.0))
                                    .child(
                                        div()
                                            .w(sp(16.0))
                                            .h(sp(16.0))
                                            .flex_shrink_0()
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .child(codicon(sym_icon, ICON_ROW_PX, rgb(sym_rgb))),
                                    )
                                    .child(
                                        div()
                                            .min_w_0()
                                            .flex_1()
                                            .overflow_hidden()
                                            .whitespace_nowrap()
                                            .text_size(sp(13.0))
                                            .text_color(rgba_color(t.text_primary))
                                            .child(sym.name.clone()),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_shrink_0()
                                    .text_size(sp(11.0))
                                    .text_color(rgba_color(t.text_muted))
                                    .child(format!(":{line}")),
                            ),
                    );
                }
            }
            section = section.child(list);
        }
        section.into_any_element()
    }
}
