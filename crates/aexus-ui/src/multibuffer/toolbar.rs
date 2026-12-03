//! Responsive VS Code toolbar for `MultibufferView` (scope tabs, compact mode toggles,
//! hunk nav, collapse/refresh, Save All, Review Basket drawer, non-clipping Send to Agent).

use std::sync::Arc;

use aexus_contract::DiffScope;
use aexus_design::{ColorRgba, Radii, ThemeTokens, TypeScale};
use gpui::prelude::*;
use gpui::{Context, FontWeight, MouseButton, SharedString, div, point, px, rgb};

use super::MultibufferView;
use super::virtual_list::{DIFF_TOOLBAR_HEIGHT_PX, DiffViewMode};
use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::components::tree_row::{composite_rgba_over, ensure_wcag_contrast};
use crate::theme::{
    ICON_BADGE_PX, ICON_ROW_PX, ICON_TOOLBAR_PX, hsla_color, mono_font, rgba_color, sp,
};

const TOOLBAR_TWO_ROW_BREAKPOINT_W: f32 = 630.0;
const TOOLBAR_BASKET_LABEL_W: f32 = 760.0;
const TOOLBAR_SAVE_LABEL_W: f32 = 860.0;

impl MultibufferView {
    fn scope_tab(
        &self,
        id: &'static str,
        label: &'static str,
        scope: DiffScope,
        tab_h_px: f32,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let active = self.scope == scope;
        let file_count = self.diffs.len();
        let is_dark = theme.appearance.is_dark();
        let tab_muted = ensure_wcag_contrast(theme.text_muted, theme.sidebar_bg, 4.55);
        let (badge_bg, badge_fg) = if is_dark {
            (ColorRgba::from_rgb(0x616161), ColorRgba::from_rgb(0xF8F8F8))
        } else {
            (ColorRgba::from_rgb(0xCCCCCC), ColorRgba::from_rgb(0x2B2B2B))
        };
        div()
            .id(id)
            .flex_shrink_0()
            .whitespace_nowrap()
            .cursor_pointer()
            .h(sp(tab_h_px))
            .px(sp(6.0))
            .flex()
            .items_center()
            .gap(sp(4.0))
            .border_b_2()
            .border_color(rgba_color(if active {
                theme.tab_active_border_top
            } else {
                theme.sidebar_bg
            }))
            .hover(|s| s.text_color(rgba_color(theme.text_strong)))
            .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
            .text_size(sp(TypeScale::TEXT_XS))
            .font_weight(if active {
                FontWeight::MEDIUM
            } else {
                FontWeight::NORMAL
            })
            .text_color(rgba_color(if active {
                theme.text_strong
            } else {
                tab_muted
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, window, cx| {
                    window.focus(&this.focus_handle);
                    this.context_menu = None;
                    this.switch_scope(scope, cx);
                }),
            )
            .child(label)
            .when(active && file_count > 0, |el| {
                el.child(
                    div()
                        .flex_shrink_0()
                        .px(sp(5.0))
                        .py(px(1.0))
                        .rounded(px(Radii::XS))
                        .bg(rgba_color(badge_bg))
                        .font(mono_font())
                        .text_size(sp(11.0))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(rgba_color(badge_fg))
                        .child(SharedString::from(file_count.to_string())),
                )
            })
    }

    #[allow(clippy::too_many_arguments)]
    fn mode_button(
        &self,
        id: &'static str,
        label: &'static str,
        tip: &'static str,
        mode: DiffViewMode,
        theme: &ThemeTokens,
        suppress_tips: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let active = self.view_mode == mode;
        let ctx_tip = Arc::clone(&self.ctx);
        let sel_bg = composite_rgba_over(theme.selection_bg, theme.sidebar_bg);
        let active_fg = if theme.appearance.is_dark() {
            ColorRgba::from_rgb(0xFFFFFF)
        } else {
            ensure_wcag_contrast(theme.text_strong, sel_bg, 7.0)
        };
        let inactive_fg = ensure_wcag_contrast(theme.text_muted, theme.sidebar_bg, 4.55);
        div()
            .id(id)
            .flex_shrink_0()
            .cursor_pointer()
            .h(sp(22.0))
            .px(sp(6.0))
            .rounded(px(Radii::SM))
            .whitespace_nowrap()
            .bg(rgba_color(if active {
                theme.selection_bg
            } else {
                theme.sidebar_bg
            }))
            .border_1()
            .border_color(rgba_color(if active {
                theme.border_focus
            } else {
                theme.border_subtle
            }))
            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
            .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
            .flex()
            .items_center()
            .text_size(sp(11.0))
            .font_weight(if active {
                FontWeight::MEDIUM
            } else {
                FontWeight::NORMAL
            })
            .text_color(rgba_color(if active { active_fg } else { inactive_fg }))
            .when(!suppress_tips, |el| {
                el.tooltip(chrome_tooltip_live(tip, None, ctx_tip))
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, window, cx| {
                    window.focus(&this.focus_handle);
                    this.context_menu = None;
                    if this.view_mode != mode {
                        this.view_mode = mode;
                        this.editing_row = None;
                        this.scroll_handle.set_offset(point(px(0.0), px(0.0)));
                        this.bump_generation();
                        cx.notify();
                    }
                }),
            )
            .child(label)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn render_toolbar(
        &self,
        theme: &ThemeTokens,
        logical_w: f32,
        reviewed_count: usize,
        notes_count: usize,
        total_hunks: usize,
        visible_hunks: usize,
        any_dirty: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        type ToolbarAction =
            Box<dyn Fn(&mut MultibufferView, &mut Context<MultibufferView>) + 'static>;
        let suppress_tips = self.tooltips_suppressed();
        let two_row = logical_w < TOOLBAR_TWO_ROW_BREAKPOINT_W;
        let show_basket_label = logical_w >= TOOLBAR_BASKET_LABEL_W;
        let show_save_label = logical_w >= TOOLBAR_SAVE_LABEL_W;
        let ctx_ref = Arc::clone(&self.ctx);

        let icon_btn = |id: &'static str,
                        ico: &'static str,
                        tip: &'static str,
                        shortcut: Option<&'static str>,
                        on_down: ToolbarAction,
                        cx: &mut Context<Self>| {
            let tip_ctx = Arc::clone(&ctx_ref);
            div()
                .id(id)
                .flex_shrink_0()
                .when(!suppress_tips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        tip,
                        shortcut.map(ToOwned::to_owned),
                        tip_ctx,
                    ))
                })
                .cursor_pointer()
                .w(sp(22.0))
                .h(sp(22.0))
                .rounded(px(Radii::SM))
                .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                .flex()
                .items_center()
                .justify_center()
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _ev, _w, cx| (on_down)(this, cx)),
                )
                .child(codicon(
                    ico,
                    ICON_TOOLBAR_PX,
                    hsla_color(theme.text_primary),
                ))
        };

        let tab_h_px = if two_row { 26.0 } else { DIFF_TOOLBAR_HEIGHT_PX };
        let left = div()
            .when_else(
                two_row,
                |el| el.min_w_0().min_h(sp(28.0)).flex_wrap(),
                |el| el.flex_shrink_0().h(sp(DIFF_TOOLBAR_HEIGHT_PX)),
            )
            .flex()
            .items_center()
            .gap(sp(2.0))
            .child(self.scope_tab(
                "scope-working",
                "Working",
                DiffScope::Working,
                tab_h_px,
                theme,
                cx,
            ))
            .child(self.scope_tab(
                "scope-staged",
                "Staged",
                DiffScope::Staged,
                tab_h_px,
                theme,
                cx,
            ))
            .child(self.scope_tab("scope-all", "All", DiffScope::All, tab_h_px, theme, cx))
            .child(
                div()
                    .flex_shrink_0()
                    .mx(sp(4.0))
                    .w(px(1.0))
                    .h(sp(16.0))
                    .bg(rgba_color(theme.border_subtle)),
            )
            .child(self.mode_button(
                "mode-multidiff",
                "Diff",
                "Multi-Diff View",
                DiffViewMode::MultiDiff,
                theme,
                suppress_tips,
                cx,
            ))
            .child(self.mode_button(
                "mode-excerpts",
                "Editable",
                "Editable ±8 Excerpts View",
                DiffViewMode::EditableExcerpts,
                theme,
                suppress_tips,
                cx,
            ));

        let basket_tip = format!(
            "Manage Diff Review Basket ({notes_count} notes · {reviewed_count}/{total_hunks} reviewed)"
        );
        let basket_label = if show_basket_label {
            format!("Basket ({notes_count})")
        } else {
            format!("{notes_count}")
        };

        let tb_accent = ensure_wcag_contrast(theme.accent, theme.sidebar_bg, 4.8);
        let tb_sec = ensure_wcag_contrast(theme.text_secondary, theme.sidebar_bg, 4.8);
        let tb_muted = ensure_wcag_contrast(theme.text_muted, theme.sidebar_bg, 4.55);
        let sel_bg = composite_rgba_over(theme.selection_bg, theme.sidebar_bg);
        let sel_fg = if theme.appearance.is_dark() {
            ColorRgba::from_rgb(0xFFFFFF)
        } else {
            ensure_wcag_contrast(theme.text_strong, sel_bg, 7.0)
        };
        let sec_btn_raw = if theme.button_sec_bg.a() == 0 {
            if theme.appearance.is_dark() {
                ColorRgba::from_rgb(0x313131)
            } else {
                ColorRgba::from_rgb(0xE5E5E5)
            }
        } else {
            theme.button_sec_bg
        };
        let sec_btn_bg = composite_rgba_over(sec_btn_raw, theme.sidebar_bg);
        let sec_btn_hover_bg = if theme.appearance.is_dark() {
            ColorRgba::from_rgb(0x3C3C3C)
        } else {
            ColorRgba::from_rgb(0xCCCCCC)
        };
        let sec_btn_fg = ensure_wcag_contrast(theme.text_primary, sec_btn_bg, 4.8);

        let save_btn = {
            let tip_ctx = Arc::clone(&self.ctx);
            let save_dirty_bg = if theme.appearance.is_dark() {
                ColorRgba::from_rgb(0x172B42)
            } else {
                ColorRgba::from_rgb(0xE6F1FC)
            };
            let save_dirty_icon = ensure_wcag_contrast(theme.accent, save_dirty_bg, 4.8);
            let mut el = div()
                .id("mb-save-all")
                .flex_shrink_0()
                .when(!suppress_tips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        "Save All Modified Files",
                        Some("⌥⌘S".to_owned()),
                        tip_ctx,
                    ))
                })
                .cursor_pointer()
                .h(sp(22.0))
                .px(sp(if show_save_label { 6.0 } else { 4.0 }))
                .min_w(sp(22.0))
                .rounded(px(Radii::SM))
                .when(any_dirty, |el| el.bg(rgba_color(save_dirty_bg)))
                .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                .flex()
                .items_center()
                .justify_center()
                .gap(sp(4.0))
                .whitespace_nowrap()
                .text_size(sp(11.0))
                .text_color(rgba_color(if any_dirty {
                    theme.text_strong
                } else {
                    tb_sec
                }))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _ev, _w, cx| this.save_all_modified(cx)),
                )
                .child(codicon(
                    icon::CHECK,
                    ICON_ROW_PX,
                    hsla_color(if any_dirty {
                        save_dirty_icon
                    } else {
                        theme.text_primary
                    }),
                ));
            if show_save_label {
                el = el.child("Save All");
            }
            el
        };

        let basket_btn = {
            let tip_ctx = Arc::clone(&self.ctx);
            let basket_icon_col = if self.basket_drawer_open {
                sel_fg
            } else if notes_count > 0 {
                tb_accent
            } else {
                tb_sec
            };
            div()
                .id("mb-toggle-basket-drawer")
                .flex_shrink_0()
                .when(!suppress_tips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        basket_tip,
                        Some("⇧⌥⌘B".to_owned()),
                        tip_ctx,
                    ))
                })
                .cursor_pointer()
                .h(sp(22.0))
                .px(sp(6.0))
                .rounded(px(Radii::SM))
                .bg(rgba_color(if self.basket_drawer_open {
                    theme.selection_bg
                } else {
                    theme.sidebar_bg
                }))
                .border_1()
                .border_color(rgba_color(if self.basket_drawer_open {
                    theme.border_focus
                } else {
                    theme.border_subtle
                }))
                .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                .flex()
                .items_center()
                .gap(sp(4.0))
                .whitespace_nowrap()
                .text_size(sp(11.0))
                .text_color(rgba_color(if self.basket_drawer_open {
                    sel_fg
                } else {
                    tb_sec
                }))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _ev, _w, cx| this.toggle_basket_drawer(cx)),
                )
                .child(codicon(
                    icon::LIST_TREE,
                    ICON_BADGE_PX,
                    hsla_color(basket_icon_col),
                ))
                .child(SharedString::from(basket_label))
        };

        let send_btn = {
            let tip_ctx = Arc::clone(&self.ctx);
            div()
                .id("mb-send-basket")
                .flex_shrink_0()
                .whitespace_nowrap()
                .when(!suppress_tips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        "Send Review Basket to Agent",
                        Some("⇧⌥⌘↵".to_owned()),
                        tip_ctx,
                    ))
                })
                .cursor_pointer()
                .h(sp(22.0))
                .px(sp(8.0))
                .rounded(px(Radii::SM))
                .border_1()
                .border_color(rgba_color(if notes_count > 0 {
                    theme.button_bg
                } else {
                    theme.border_subtle
                }))
                .bg(rgba_color(if notes_count > 0 {
                    theme.button_bg
                } else {
                    sec_btn_bg
                }))
                .hover(|s| {
                    s.bg(rgba_color(if notes_count > 0 {
                        theme.button_hover_bg
                    } else {
                        sec_btn_hover_bg
                    }))
                })
                .active(|s| {
                    s.bg(rgba_color(if notes_count > 0 {
                        theme.button_hover_bg
                    } else {
                        theme.toolbar_active_bg
                    }))
                })
                .flex()
                .items_center()
                .gap(sp(4.0))
                .text_size(sp(11.0))
                .font_weight(FontWeight::MEDIUM)
                .text_color(if notes_count > 0 {
                    rgb(0xFFFFFF)
                } else {
                    rgba_color(sec_btn_fg)
                })
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _ev, _w, cx| this.send_basket_to_ai(cx)),
                )
                .child(codicon(
                    icon::SEND,
                    ICON_BADGE_PX,
                    if notes_count > 0 {
                        gpui::Hsla::from(rgb(0xFFFFFF))
                    } else {
                        hsla_color(sec_btn_fg)
                    },
                ))
                .child("Send to Agent")
        };

        let right = div()
            .when_else(two_row, |el| el.min_w_0().flex_wrap().justify_end(), |el| el.flex_shrink_0())
            .flex()
            .items_center()
            .gap(sp(4.0))
            .when(total_hunks > 0, |el| {
                let denom = if visible_hunks > 0 {
                    visible_hunks
                } else {
                    total_hunks
                };
                let cur_disp = if visible_hunks > 0 {
                    (self.active_hunk_cursor + 1).min(visible_hunks)
                } else {
                    0
                };
                el.child(
                    div()
                        .flex_shrink_0()
                        .flex()
                        .items_center()
                        .gap(sp(1.0))
                        .child(icon_btn(
                            "mb-prev-hunk",
                            icon::ARROW_UP,
                            "Previous Diff Hunk",
                            Some("⌥K"),
                            Box::new(|this, cx| this.jump_prev_hunk(cx)),
                            cx,
                        ))
                        .child(
                            div()
                                .flex_shrink_0()
                                .font(mono_font())
                                .whitespace_nowrap()
                                .text_size(sp(11.0))
                                .text_color(rgba_color(tb_muted))
                                .child(SharedString::from(format!("{cur_disp}/{denom}"))),
                        )
                        .child(icon_btn(
                            "mb-next-hunk",
                            icon::ARROW_DOWN,
                            "Next Diff Hunk",
                            Some("⌥J"),
                            Box::new(|this, cx| this.jump_next_hunk(cx)),
                            cx,
                        )),
                )
            })
            .child(icon_btn(
                "mb-collapse-all",
                icon::COLLAPSE_ALL,
                "Collapse / Expand All Files",
                None,
                Box::new(|this, cx| this.toggle_collapse_all(cx)),
                cx,
            ))
            .child(icon_btn(
                "mb-refresh-diff",
                icon::REFRESH,
                "Refresh Git Diff",
                Some("R"),
                Box::new(|this, cx| {
                    this.trigger_async_refresh(cx);
                    cx.notify();
                }),
                cx,
            ))
            .child(save_btn)
            .child(basket_btn)
            .child(send_btn);

        if two_row {
            div()
                .id("multibuffer-toolbar")
                .flex_shrink_0()
                .w_full()
                .overflow_hidden()
                .px(sp(8.0))
                .py(sp(2.0))
                .bg(rgba_color(theme.sidebar_bg))
                .border_b_1()
                .border_color(rgba_color(theme.border_subtle))
                .flex()
                .flex_col()
                .gap(sp(2.0))
                .child(div().w_full().min_w_0().flex().flex_wrap().items_center().child(left))
                .child(
                    div()
                        .w_full()
                        .min_w_0()
                        .min_h(sp(28.0))
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_end()
                        .child(right),
                )
        } else {
            div()
                .id("multibuffer-toolbar")
                .flex_shrink_0()
                .w_full()
                .h(sp(DIFF_TOOLBAR_HEIGHT_PX))
                .px(sp(8.0))
                .bg(rgba_color(theme.sidebar_bg))
                .border_b_1()
                .border_color(rgba_color(theme.border_subtle))
                .flex()
                .items_center()
                .justify_between()
                .gap(sp(4.0))
                .child(left)
                .child(right)
        }
    }
}
