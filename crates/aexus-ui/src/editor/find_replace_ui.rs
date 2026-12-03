//! GPUI rendering and capture-key handling for floating Find / Replace and Go-to-Line overlays.

use std::sync::Arc;

use aexus_design::ColorRgba;
use aexus_design::geometry::Radii;
use gpui::prelude::*;
use gpui::{
    App, Context, KeyDownEvent, MouseButton, MouseDownEvent, SharedString, Window, canvas, div, px,
};

use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::components::tree_row::ensure_wcag_contrast;
use crate::theme::{ICON_ROW_PX, ThemePalette, hsla_color, rgba_color};

use super::EditorView;
use super::find_replace::MAX_FIND_MATCHES;

type ToggleClickCallback = Box<dyn Fn(&MouseDownEvent, &mut Window, &mut App)>;

impl EditorView {
    fn handle_find_overlay_capture_key_down(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mods = ev.keystroke.modifiers;
        let cmd = if cfg!(target_os = "macos") {
            mods.platform && !mods.control
        } else {
            mods.control && !mods.platform
        };
        let key = ev.keystroke.key.as_str();

        // Shift+Enter in Find -> Previous Match; Cmd+Enter -> Replace All
        if key == "enter" {
            if cmd || (!cfg!(target_os = "macos") && mods.control && mods.alt) {
                cx.stop_propagation();
                if self.replace_open {
                    self.replace_all_matches(cx);
                } else {
                    self.step_find_match(false, cx);
                }
                return;
            }
            if mods.shift && self.find_input.read(cx).is_focused(window) {
                cx.stop_propagation();
                self.step_find_match(true, cx);
                return;
            }
        }

        // Esc closes overlay cleanly even when focus sits on a toggle button / container.
        if key == "escape" && !self.is_overlay_input_focused(window, cx) {
            cx.stop_propagation();
            self.close_find_bar(window, cx);
            return;
        }

        // Tab / Shift+Tab switches cleanly between Find and Replace inputs (and prevents
        // stray tab insertion when Replace row is collapsed).
        if matches!(key, "tab" | "backtab") && !cmd && !mods.alt {
            cx.stop_propagation();
            if self.replace_open {
                let focus_replace = self.find_input.read(cx).is_focused(window);
                if focus_replace {
                    self.replace_input.update(cx, |inp, cx| {
                        if !inp.text().is_empty() {
                            inp.select_all(cx);
                        }
                        inp.focus(window);
                    });
                } else {
                    self.find_input.update(cx, |inp, cx| {
                        if !inp.text().is_empty() {
                            inp.select_all(cx);
                        }
                        inp.focus(window);
                    });
                }
                cx.notify();
            }
            return;
        }

        if key == "f3" && !cmd && !mods.alt {
            cx.stop_propagation();
            self.step_find_match(mods.shift, cx);
            return;
        }

        if cmd && !mods.alt {
            match key {
                "g" | "G" => {
                    cx.stop_propagation();
                    self.step_find_match(mods.shift, cx);
                    return;
                }
                "f" | "F" if !mods.shift => {
                    cx.stop_propagation();
                    self.open_find_bar(false, window, cx);
                    return;
                }
                "l" | "L" if mods.shift => {
                    cx.stop_propagation();
                    self.select_all_occurrences(cx);
                    window.focus(&self.focus_handle);
                    return;
                }
                _ => {}
            }
        }

        let opt_mod = if cfg!(target_os = "macos") {
            mods.platform && mods.alt && !mods.shift && !mods.control
        } else {
            mods.alt && !mods.control && !mods.platform && !mods.shift
        };
        if opt_mod {
            match key {
                "c" | "C" | "ç" => {
                    cx.stop_propagation();
                    self.find_case_sensitive = !self.find_case_sensitive;
                    self.recompute_find_matches(true);
                    cx.notify();
                }
                "w" | "W" | "∑" => {
                    cx.stop_propagation();
                    self.find_whole_word = !self.find_whole_word;
                    self.recompute_find_matches(true);
                    cx.notify();
                }
                "r" | "R" | "®" => {
                    cx.stop_propagation();
                    self.find_regex = !self.find_regex;
                    self.recompute_find_matches(true);
                    cx.notify();
                }
                "f" | "F" | "ƒ" if cfg!(target_os = "macos") => {
                    cx.stop_propagation();
                    self.open_find_bar(true, window, cx);
                }
                _ => {}
            }
        }
    }

    pub(super) fn render_find_overlay(
        &self,
        zoom: f32,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let palette = ThemePalette::from_tokens(self.ctx.theme());
        let theme = palette.tokens;
        let is_dark = palette.is_dark;
        let is_mac = cfg!(target_os = "macos");
        let suppress_tips = self.context_menu.is_some() || self.ctx.workbench_overlay().is_some();
        let ctx_tip_base = Arc::clone(&self.ctx);

        let opt_active_bg = if is_dark {
            rgba_color(ColorRgba::from_rgb(0x1E4E79))
        } else {
            rgba_color(ColorRgba::from_rgb(0xBED6ED))
        };
        let opt_active_hover_bg = if is_dark {
            rgba_color(ColorRgba::from_rgb(0x255E91))
        } else {
            rgba_color(ColorRgba::from_rgb(0xA8C8E8))
        };
        let opt_active_press_bg = if is_dark {
            rgba_color(ColorRgba::from_rgb(0x2C6CA6))
        } else {
            rgba_color(ColorRgba::from_rgb(0x92B8E0))
        };
        let opt_active_border = palette.border_focus();
        let opt_active_fg = if is_dark {
            hsla_color(ColorRgba::from_rgb(0xFFFFFF))
        } else {
            hsla_color(ColorRgba::from_rgb(0x000000))
        };
        let overlay_muted_rgb = ensure_wcag_contrast(theme.text_muted, theme.menu_bg, 4.55);
        let overlay_err_rgb = ensure_wcag_contrast(theme.status_error, theme.menu_bg, 4.65);

        let match_count = self.find_matches.len();
        let counter_label = if self.find_regex_error.is_some() {
            "Invalid regex".to_owned()
        } else if self.find_query.is_empty() || match_count == 0 {
            "No results".to_owned()
        } else if match_count >= MAX_FIND_MATCHES {
            format!("{}+", MAX_FIND_MATCHES)
        } else {
            let cur = self.find_current.unwrap_or(0) + 1;
            format!("{cur} of {match_count}")
        };
        let counter_color = if self.find_regex_error.is_some()
            || (!self.find_query.is_empty() && match_count == 0)
        {
            rgba_color(overlay_err_rgb)
        } else {
            rgba_color(overlay_muted_rgb)
        };

        let toggle_chip = |id: &'static str,
                           icon_path: &'static str,
                           tip: &'static str,
                           tip_kbd: &'static str,
                           active: bool,
                           on_click: ToggleClickCallback| {
            let tip_ctx = Arc::clone(&ctx_tip_base);
            div()
                .id(id)
                .cursor_pointer()
                .w(px(20.0 * zoom))
                .h(px(20.0 * zoom))
                .rounded(px(Radii::XS))
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_center()
                .when(active, |el| {
                    el.bg(opt_active_bg)
                        .border_1()
                        .border_color(opt_active_border)
                        .hover(|s| s.bg(opt_active_hover_bg))
                        .active(|s| s.bg(opt_active_press_bg))
                })
                .when(!active, |el| {
                    el.hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                        .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                })
                .when(!suppress_tips, |el| {
                    el.tooltip(chrome_tooltip_live(
                        tip,
                        Some(tip_kbd.to_owned()),
                        tip_ctx,
                    ))
                })
                .on_mouse_down(MouseButton::Left, move |ev, w, app| on_click(ev, w, app))
                .child(codicon(
                    icon_path,
                    ICON_ROW_PX,
                    if active {
                        opt_active_fg
                    } else {
                        hsla_color(overlay_muted_rgb)
                    },
                ))
        };

        let canvas_w = self
            .metrics
            .lock()
            .ok()
            .map(|m| f32::from(m.canvas_bounds.size.width))
            .unwrap_or(0.0);
        let avail_overlay_w = (canvas_w - 16.0 * zoom).clamp(0.0, 500.0 * zoom);
        let compact = avail_overlay_w < 380.0 * zoom;
        // Below this width, put the input on its own row so fixed-width
        // options and the Close button cannot consume or clip the field.
        let very_narrow = avail_overlay_w < 200.0 * zoom;
        let input_w = if compact {
            (avail_overlay_w - 110.0 * zoom).max(0.0)
        } else {
            (avail_overlay_w - 252.0 * zoom).clamp(112.0 * zoom, 224.0 * zoom)
        };

        let find_field = div()
            .flex()
            .when_else(compact, |el| el.w_full(), |el| el.flex_1())
            .when(very_narrow, |el| el.flex_wrap())
            .items_center()
            .gap(px(4.0 * zoom))
            .min_w_0()
            .child(
                div()
                    .when_else(very_narrow, |el| el.w_full(), |el| el.w(px(input_w)))
                    .min_w_0()
                    .child(self.find_input.clone()),
            )
            .child(toggle_chip(
                "find-opt-case",
                icon::CASE_SENSITIVE,
                "Match Case",
                if is_mac { "⌥⌘C" } else { "Alt+C" },
                self.find_case_sensitive,
                Box::new(cx.listener(|this, _ev, window, cx| {
                    cx.stop_propagation();
                    this.find_case_sensitive = !this.find_case_sensitive;
                    this.recompute_find_matches(true);
                    this.find_input.read(cx).focus(window);
                    cx.notify();
                })),
            ))
            .child(toggle_chip(
                "find-opt-word",
                icon::WHOLE_WORD,
                "Match Whole Word",
                if is_mac { "⌥⌘W" } else { "Alt+W" },
                self.find_whole_word,
                Box::new(cx.listener(|this, _ev, window, cx| {
                    cx.stop_propagation();
                    this.find_whole_word = !this.find_whole_word;
                    this.recompute_find_matches(true);
                    this.find_input.read(cx).focus(window);
                    cx.notify();
                })),
            ))
            .child(toggle_chip(
                "find-opt-regex",
                icon::REGEX,
                "Use Regular Expression",
                if is_mac { "⌥⌘R" } else { "Alt+R" },
                self.find_regex,
                Box::new(cx.listener(|this, _ev, window, cx| {
                    cx.stop_propagation();
                    this.find_regex = !this.find_regex;
                    this.recompute_find_matches(true);
                    this.find_input.read(cx).focus(window);
                    cx.notify();
                })),
            ));
        let find_actions = div()
            .flex()
            .flex_shrink_0()
            .when(compact, |el| el.w_full().min_w_0().flex_wrap())
            .items_center()
            .justify_end()
            .gap(px(4.0 * zoom))
            .child(
                div()
                    .min_w(px(64.0 * zoom))
                    .flex_shrink_0()
                    .whitespace_nowrap()
                    .px(px(3.0 * zoom))
                    .text_size(px(11.5 * zoom))
                    .text_color(counter_color)
                    .child(SharedString::from(counter_label)),
            )
            .child(
                div()
                    .id("editor-find-prev")
                    .cursor_pointer()
                    .flex_shrink_0()
                    .w(px(22.0 * zoom))
                    .h(px(22.0 * zoom))
                    .rounded(px(Radii::SM))
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(!suppress_tips, |el| {
                        el.tooltip(chrome_tooltip_live(
                            "Previous Match",
                            Some("⇧Enter".to_owned()),
                            Arc::clone(&self.ctx),
                        ))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _w, cx| {
                            cx.stop_propagation();
                            this.step_find_match(true, cx);
                        }),
                    )
                    .child(codicon(
                        icon::ARROW_UP,
                        ICON_ROW_PX,
                        hsla_color(theme.text_secondary),
                    )),
            )
            .child(
                div()
                    .id("editor-find-next")
                    .cursor_pointer()
                    .flex_shrink_0()
                    .w(px(22.0 * zoom))
                    .h(px(22.0 * zoom))
                    .rounded(px(Radii::SM))
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(!suppress_tips, |el| {
                        el.tooltip(chrome_tooltip_live(
                            "Next Match",
                            Some("Enter".to_owned()),
                            Arc::clone(&self.ctx),
                        ))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, _w, cx| {
                            cx.stop_propagation();
                            this.step_find_match(false, cx);
                        }),
                    )
                    .child(codicon(
                        icon::ARROW_DOWN,
                        ICON_ROW_PX,
                        hsla_color(theme.text_secondary),
                    )),
            )
            .child(
                div()
                    .id("editor-find-close")
                    .cursor_pointer()
                    .flex_shrink_0()
                    .w(px(22.0 * zoom))
                    .h(px(22.0 * zoom))
                    .rounded(px(Radii::SM))
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(!suppress_tips, |el| {
                        el.tooltip(chrome_tooltip_live(
                            "Close",
                            Some("Esc".to_owned()),
                            Arc::clone(&self.ctx),
                        ))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, window, cx| {
                            cx.stop_propagation();
                            this.close_find_bar(window, cx);
                        }),
                    )
                    .child(codicon(
                        icon::CLOSE,
                        ICON_ROW_PX,
                        hsla_color(theme.text_secondary),
                    )),
            );

        let find_row = div().w_full().min_w_0().flex().gap(px(4.0 * zoom))
            .when_else(compact, |row| row.flex_col(), |row| row.items_center())
            .child(find_field).child(find_actions);
        let mut rows_col = div().flex().flex_1().min_w_0().flex_col().gap(px(4.0 * zoom)).child(find_row);

        if self.replace_open {
            let replace_row = div()
                .flex()
                .when(very_narrow, |el| el.w_full().flex_wrap())
                .items_center()
                .gap(px(4.0 * zoom))
                .min_w_0()
                .child(
                    div()
                        .when_else(very_narrow, |el| el.w_full(), |el| el.w(px(input_w)))
                        .min_w_0()
                        .child(self.replace_input.clone()),
                )
                .child(
                    div()
                        .id("editor-replace-one-btn")
                        .debug_selector(|| "editor-replace-one-btn".to_owned())
                        .cursor_pointer()
                        .flex_shrink_0()
                        .w(px(22.0 * zoom))
                        .h(px(22.0 * zoom))
                        .rounded(px(Radii::SM))
                        .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                        .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                        .flex()
                        .items_center()
                        .justify_center()
                        .when(!suppress_tips, |el| {
                            el.tooltip(chrome_tooltip_live(
                                "Replace",
                                Some("Enter".to_owned()),
                                Arc::clone(&self.ctx),
                            ))
                        })
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _ev, _w, cx| {
                                cx.stop_propagation();
                                this.replace_single_match(cx);
                            }),
                        )
                        .child(codicon(
                            icon::REPLACE,
                            ICON_ROW_PX,
                            hsla_color(theme.text_secondary),
                        )),
                )
                .child(
                    div()
                        .id("editor-replace-all-btn")
                        .debug_selector(|| "editor-replace-all-btn".to_owned())
                        .cursor_pointer()
                        .flex_shrink_0()
                        .w(px(22.0 * zoom))
                        .h(px(22.0 * zoom))
                        .rounded(px(Radii::SM))
                        .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                        .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                        .flex()
                        .items_center()
                        .justify_center()
                        .when(!suppress_tips, |el| {
                            el.tooltip(chrome_tooltip_live(
                                "Replace All",
                                Some(if is_mac { "⌘Enter" } else { "Ctrl+Alt+Enter" }.to_owned()),
                                Arc::clone(&self.ctx),
                            ))
                        })
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, _ev, _w, cx| {
                                cx.stop_propagation();
                                this.replace_all_matches(cx);
                            }),
                        )
                        .child(codicon(
                            icon::REPLACE_ALL,
                            ICON_ROW_PX,
                            hsla_color(theme.text_secondary),
                        )),
                );
            rows_col = rows_col.child(replace_row);
        }

        let bounds_reg = self.ctx.bounds_registry.clone();
        let bounds_tracker = canvas(
            move |bounds, _, _| {
                bounds_reg.record_bounds("editor-find-overlay", bounds);
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0();

        div()
            .id("editor-find-overlay")
            .debug_selector(|| "editor-find-overlay".to_owned())
            .occlude()
            .absolute()
            .top_0()
            .right(px(8.0 * zoom))
            .w(px(avail_overlay_w))
            .overflow_hidden()
            .px(px(6.0 * zoom))
            .py(px(5.0 * zoom))
            .rounded_bl(px(Radii::SM))
            .rounded_br(px(Radii::SM))
            .bg(palette.menu_bg())
            .border_l_1()
            .border_r_1()
            .border_b_1()
            .border_color(palette.menu_border())
            .shadow_md()
            .flex()
            .gap(px(4.0 * zoom))
            .capture_key_down(cx.listener(Self::handle_find_overlay_capture_key_down))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(bounds_tracker)
            .child(
                div()
                    .id("editor-find-toggle-replace")
                    .cursor_pointer()
                    .w(px(18.0 * zoom))
                    .flex_shrink_0()
                    .rounded(px(Radii::XS))
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .active(|s| s.bg(rgba_color(theme.toolbar_active_bg)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(!suppress_tips, |el| {
                        el.tooltip(chrome_tooltip_live(
                            "Toggle Replace",
                            None,
                            Arc::clone(&self.ctx),
                        ))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, window, cx| {
                            cx.stop_propagation();
                            this.replace_open = !this.replace_open;
                            if this.replace_open {
                                this.replace_input.read(cx).focus(window);
                            } else {
                                this.find_input.read(cx).focus(window);
                            }
                            cx.notify();
                        }),
                    )
                    .child(codicon(
                        if self.replace_open {
                            icon::CHEVRON_DOWN
                        } else {
                            icon::CHEVRON_RIGHT
                        },
                        12.0,
                        hsla_color(overlay_muted_rgb),
                    )),
            )
            .child(rows_col)
    }

    pub(super) fn render_goto_line_overlay(
        &self,
        total_lines: usize,
        zoom: f32,
        _cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let palette = ThemePalette::from_tokens(self.ctx.theme());
        let hint = format!("Type a line number between 1 and {total_lines} to navigate to.");

        let canvas_w = self
            .metrics
            .lock()
            .ok()
            .map(|m| f32::from(m.canvas_bounds.size.width))
            .unwrap_or(0.0);
        let modal_w = if canvas_w > 0.0 {
            let margin = (canvas_w * 0.05).min(12.0 * zoom);
            (canvas_w - 2.0 * margin).min(520.0 * zoom)
        } else {
            520.0 * zoom
        };

        div()
            .id("editor-goto-line-overlay")
            .debug_selector(|| "editor-goto-line-overlay".to_owned())
            .occlude()
            .absolute()
            .top_0()
            .left_0()
            .right_0()
            .flex()
            .justify_center()
            .child(
                div()
                    .w(px(modal_w))
                    .max_w_full()
                    .overflow_hidden()
                    .p(px(6.0 * zoom))
                    .rounded_bl(px(Radii::MD))
                    .rounded_br(px(Radii::MD))
                    .bg(palette.menu_bg())
                    .border_l_1()
                    .border_r_1()
                    .border_b_1()
                    .border_color(palette.menu_border())
                    .shadow_lg()
                    .flex()
                    .flex_col()
                    .gap(px(5.0 * zoom))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(self.goto_input.clone())
                    .child(
                        div()
                            .text_size(px(11.0 * zoom))
                            .text_color(rgba_color(ensure_wcag_contrast(
                                palette.tokens.text_muted,
                                palette.tokens.menu_bg,
                                4.55,
                            )))
                            .child(SharedString::from(hint)),
                    ),
            )
    }
}
