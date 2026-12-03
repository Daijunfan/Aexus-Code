//! O(1) VS Code Editor Breadcrumbs bar (`22px` height, zero UI-thread `buf.text()`).
//!
//! Reads cached symbols in O(1) directly from `ctx.doc_store.symbols_for_document(&doc_id)`
//! and `aexus_doc::active_symbol_at_line(...)` (PERF-01), renders crisp `12px` text with `12px`
//! chevron separators, colored file-type icon, zero `999px` pills (clean `2px` VS Code badge
//! for multi-cursor indicator), and records `editor-breadcrumbs` bounds via `ctx.bounds_registry`.

use aexus_contract::DocumentId;
use aexus_design::ColorRgba;
use aexus_design::geometry::{BREADCRUMB_HEIGHT, Radii};
use aexus_doc::active_symbol_at_line;
use gpui::prelude::*;
use gpui::{Context, MouseButton, SharedString, canvas, div, px};

use crate::actions::GoToSymbol;
use crate::assets::{codicon, icon};
use crate::components::tree_row::ensure_wcag_contrast;
use crate::state::LeftIdeView;
use crate::theme::{ICON_BADGE_PX, ICON_ROW_PX, ThemePalette, hsla_color, rgba_color};
use crate::ui_utils::file_icon_spec;

use super::EditorView;

impl EditorView {
    pub(super) fn breadcrumb_segments(&self, full_path: &str) -> Vec<String> {
        let matched_ws = self
            .ctx
            .workspaces()
            .into_iter()
            .filter(|ws| {
                let root = ws.root.path.trim_end_matches('/');
                !root.is_empty()
                    && (full_path == root
                        || full_path
                            .strip_prefix(root)
                            .is_some_and(|rest| rest.starts_with('/')))
            })
            .max_by_key(|ws| ws.root.path.trim_end_matches('/').len())
            .or_else(|| self.ctx.current_workspace());

        let mut matched_prefix = false;
        let rel = if let Some(ref ws) = matched_ws {
            let root = ws.root.path.trim_end_matches('/');
            if !root.is_empty() && full_path == root {
                matched_prefix = true;
                ""
            } else if let Some(stripped) = full_path.strip_prefix(root)
                && stripped.starts_with('/')
            {
                matched_prefix = true;
                stripped.trim_start_matches('/')
            } else {
                full_path
            }
        } else {
            full_path
        };

        let mut segs: Vec<String> = rel
            .split('/')
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect();

        if matched_prefix
            && self.ctx.visible_workspaces().len() > 1
            && let Some(ws) = matched_ws
            && !ws.name.is_empty()
        {
            segs.insert(0, ws.name);
        }

        if segs.is_empty() {
            vec![full_path.to_owned()]
        } else {
            segs
        }
    }

    pub(super) fn render_breadcrumbs(
        &self,
        doc_id: &DocumentId,
        doc_path: &str,
        cursor_line_1based: usize,
        zoom: f32,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let palette = ThemePalette::from_tokens(self.ctx.theme());
        let theme = palette.tokens;
        let is_dark = palette.is_dark;
        let crumb_muted_rgb = ensure_wcag_contrast(theme.text_muted, theme.editor_bg, 4.55);

        // O(1) Arc lookup from background `SymbolIndex` — ZERO UI-thread `buf.text()`!
        let symbols = self.ctx.doc_store.symbols_for_document(doc_id);
        let active_sym = active_symbol_at_line(&symbols, cursor_line_1based).cloned();

        let segments = self.breadcrumb_segments(doc_path);
        let last_idx = segments.len().saturating_sub(1);
        let (file_svg, file_col) = file_icon_spec(
            segments.last().map(String::as_str).unwrap_or(doc_path),
            is_dark,
        );

        let mut crumbs_left = div()
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(4.0 * zoom))
            .overflow_hidden();

        for (i, seg) in segments.into_iter().enumerate() {
            if i > 0 {
                crumbs_left = crumbs_left.child(codicon(
                    icon::CHEVRON_RIGHT,
                    ICON_BADGE_PX,
                    hsla_color(crumb_muted_rgb),
                ));
            }
            let is_file = i == last_idx;
            let reveal_doc_path = doc_path.to_owned();
            let mut seg_el = div()
                .id(SharedString::from(format!("editor-crumb-{i}")))
                .cursor_pointer()
                .when(!is_file, |el| el.flex_shrink_0().whitespace_nowrap())
                .when(is_file, |el| el.flex_shrink_0().max_w(px(280.0 * zoom)).overflow_hidden())
                .px(px(3.0 * zoom))
                .py(px(1.0))
                .rounded(px(Radii::XS))
                .hover(|s| s.bg(palette.list_hover_bg()))
                .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                .flex()
                .items_center()
                .gap(px(4.0 * zoom))
                .text_size(px(12.0 * zoom))
                .text_color(if is_file {
                    palette.text_primary()
                } else {
                    rgba_color(crumb_muted_rgb)
                })
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _ev, window, cx| {
                        if is_file {
                            this.focus_editor(window, cx);
                        } else if !reveal_doc_path.is_empty() {
                            this.ctx.request_reveal_in_explorer(reveal_doc_path.clone());
                        } else {
                            this.ctx.set_ide_left_view(LeftIdeView::Explorer);
                            this.ctx.request_explorer_focus();
                        }
                        cx.notify();
                    }),
                );
            if is_file {
                seg_el = seg_el
                    .child(codicon(file_svg, ICON_ROW_PX, hsla_color(file_col)))
                    .child(div().min_w_0().truncate().child(SharedString::from(seg)));
            } else {
                seg_el = seg_el.child(SharedString::from(seg));
            }
            crumbs_left = crumbs_left.child(seg_el);
        }

        if let Some(sym) = active_sym {
            let sym_col = ColorRgba::from_rgb(sym.kind.color_rgb(is_dark));
            crumbs_left = crumbs_left
                .child(codicon(
                    icon::CHEVRON_RIGHT,
                    ICON_BADGE_PX,
                    hsla_color(crumb_muted_rgb),
                ))
                .child(
                    div()
                        .id("editor-crumb-symbol")
                        .debug_selector(|| "editor-crumb-symbol".to_owned())
                        .cursor_pointer()
                        .flex_1()
                        .min_w_0()
                        .overflow_hidden()
                        .px(px(4.0 * zoom))
                        .py(px(1.0))
                        .rounded(px(Radii::XS))
                        .hover(|s| s.bg(palette.list_hover_bg()))
                        .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                        .flex()
                        .items_center()
                        .gap(px(4.0 * zoom))
                        .text_size(px(12.0 * zoom))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|_this, _ev, window, cx| {
                                window.dispatch_action(Box::new(GoToSymbol), cx);
                            }),
                        )
                        .child(codicon(icon::FILE_CODE, ICON_ROW_PX, hsla_color(sym_col)))
                        .child(
                            div()
                                .min_w_0()
                                .truncate()
                                .text_color(palette.text_primary())
                                .child(SharedString::from(sym.name)),
                        ),
                );
        }

        let bounds_reg = self.ctx.bounds_registry.clone();
        let bounds_tracker = canvas(
            move |bounds, _, _| {
                bounds_reg.record_bounds("editor-breadcrumbs", bounds);
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0();

        let mut bar = div()
            .id("editor-breadcrumbs")
            .debug_selector(|| "editor-breadcrumbs".to_owned())
            .relative()
            .flex_shrink_0()
            .w_full()
            .h(px((BREADCRUMB_HEIGHT * zoom).round()))
            .px(px(12.0 * zoom))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.0 * zoom))
            .bg(palette.editor_bg())
            .overflow_hidden()
            .child(bounds_tracker)
            .child(crumbs_left);

        // Crisp 2px VS Code multi-cursor badge (ZERO 999px pill soup, opaque border, >= 11px!)
        if !self.extra_selections.is_empty() {
            let cursor_total = 1 + self.extra_selections.len();
            let (mc_bg, mc_hover, mc_active, mc_border, mc_fg) = if is_dark {
                (
                    ColorRgba::from_rgb(0x172B42),
                    ColorRgba::from_rgb(0x1E3957),
                    ColorRgba::from_rgb(0x25476B),
                    ColorRgba::from_rgb(0x2E5B88),
                    ensure_wcag_contrast(theme.accent, ColorRgba::from_rgb(0x172B42), 5.0),
                )
            } else {
                (
                    ColorRgba::from_rgb(0xE6F1FC),
                    ColorRgba::from_rgb(0xD5E9FB),
                    ColorRgba::from_rgb(0xC2DFF9),
                    ColorRgba::from_rgb(0x8EBEEB),
                    ensure_wcag_contrast(theme.accent, ColorRgba::from_rgb(0xE6F1FC), 5.0),
                )
            };
            bar = bar.child(
                div()
                    .id("editor-multicursor-badge")
                    .debug_selector(|| "editor-multicursor-badge".to_owned())
                    .cursor_pointer()
                    .flex_shrink_0()
                    .whitespace_nowrap()
                    .px(px(6.0 * zoom))
                    .py(px(1.0))
                    .rounded(px(Radii::XS))
                    .bg(rgba_color(mc_bg))
                    .border_1()
                    .border_color(rgba_color(mc_border))
                    .hover(move |s| s.bg(rgba_color(mc_hover)))
                    .active(move |s| s.bg(rgba_color(mc_active)))
                    .text_size(px(11.0 * zoom))
                    .text_color(rgba_color(mc_fg))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, window, cx| {
                            this.extra_selections.clear();
                            this.extra_goal_cols_px.clear();
                            this.publish_cursor_status();
                            window.focus(&this.focus_handle);
                            cx.notify();
                        }),
                    )
                    .child(SharedString::from(format!("{cursor_total} cursors · Esc"))),
            );
        }

        bar
    }
}
