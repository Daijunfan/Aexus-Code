//! GPUI `Render` implementation for [`super::NativeTextInput`].

use std::sync::Arc;
use std::sync::atomic::Ordering;

use aexus_design::ColorRgba;
use gpui::prelude::*;
use gpui::{
    Bounds, ContentMask, Context, ElementInputHandler, MouseButton, MouseDownEvent, MouseMoveEvent,
    MouseUpEvent, SharedString, UnderlineStyle, Window, canvas, div, fill, point, px, size,
};

use super::{NativeTextInput, TextInputEvent, plain_run};
use crate::actions::{EditorCopy, EditorCut, EditorPaste, EditorRedo, EditorSelectAll, EditorUndo};
use crate::assets::{codicon, icon};
use crate::components::tree_row::{composite_rgba_over, ensure_wcag_contrast, snap_px_f32};
use crate::theme::{ICON_BADGE_PX, hsla_color, mono_font, rgba_color, sp, ui_font, zoom_from_window};
use crate::ui_utils::clamp_char_boundary;

impl Render for NativeTextInput {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.window_subs_bound {
            self.window_subs_bound = true;
            let fh = self.focus_handle.clone();
            self._subs.extend([
                cx.on_focus(&fh, window, |this, _, cx| {
                    this.touch_caret();
                    if this.options.select_all_on_focus && !this.state.text.is_empty() {
                        this.state.select_all();
                    }
                    this.ensure_blink_timer(cx);
                    cx.emit(TextInputEvent::Focused);
                    cx.notify();
                }),
                cx.on_blur(&fh, window, |this, _, cx| {
                    this.dragging_selection = false;
                    this.input_handler_active.store(false, Ordering::Relaxed);
                    this.commit_marked_text();
                    this.stop_blink_timer();
                    cx.emit(TextInputEvent::Blurred);
                    cx.notify();
                }),
                cx.observe_window_activation(window, |this, window, cx| {
                    if this.focus_handle.is_focused(window) && window.is_window_active() {
                        this.touch_caret();
                        this.ensure_blink_timer(cx);
                    } else {
                        this.input_handler_active.store(false, Ordering::Relaxed);
                        this.dragging_selection = false;
                        this.stop_blink_timer();
                    }
                    cx.notify();
                }),
            ]);
        }

        let t = self.active_theme();
        let focused = self.focus_handle.is_focused(window) && window.is_window_active();
        if focused {
            self.ensure_blink_timer(cx);
        } else {
            self.stop_blink_timer();
        }

        let text_str = self.state.text.clone();
        let ph_str = self.options.placeholder.to_string();
        let sel_range = self.state.selection.clone();
        let caret_byte = self.state.caret();
        let marked_range = self.state.marked.clone();
        let (caret_vis, use_mono, base_font_px) = (
            self.caret_visible,
            self.options.monospace,
            self.options.font_size_px,
        );
        let bounds_slot = Arc::clone(&self.text_bounds);
        let scroll_slot = Arc::clone(&self.scroll_x);
        let active_flag = Arc::clone(&self.input_handler_active);
        let (fh_paint, entity) = (self.focus_handle.clone(), cx.entity());

        let eff_input_bg = composite_rgba_over(t.input_bg, t.surface_1);
        let sel_bg_rgb = composite_rgba_over(t.selection_bg, eff_input_bg);
        let text_rgb = ensure_wcag_contrast(t.text_primary, eff_input_bg, 4.8);
        let sel_text_rgb = if t.appearance.is_dark() {
            ColorRgba::from_rgb(0xFFFFFF)
        } else {
            ensure_wcag_contrast(t.text_strong, sel_bg_rgb, 7.0)
        };
        let ph_rgb = ensure_wcag_contrast(t.input_placeholder, eff_input_bg, 4.55);
        let caret_rgb = if t.appearance.is_dark() {
            ensure_wcag_contrast(ColorRgba::from_rgb(0xAEAFAD), eff_input_bg, 6.0)
        } else {
            ColorRgba::from_rgb(0x000000)
        };
        let ime_accent_rgb = ensure_wcag_contrast(t.accent, eff_input_bg, 4.55);
        let icon_muted_fg = hsla_color(ensure_wcag_contrast(t.text_muted, eff_input_bg, 4.55));

        let (text_fg, sel_text_fg, ph_fg, caret_col, sel_col, ime_accent) = (
            hsla_color(text_rgb),
            hsla_color(sel_text_rgb),
            hsla_color(ph_rgb),
            rgba_color(caret_rgb),
            rgba_color(t.selection_bg),
            hsla_color(ime_accent_rgb),
        );

        let text_canvas = div()
            .relative()
            .min_w_0()
            .flex_1()
            .h_full()
            .overflow_hidden()
            .child(
                canvas(
                    move |bounds, _, _| {
                        if let Ok(mut g) = bounds_slot.lock() {
                            *g = Some(bounds);
                        }
                        bounds
                    },
                    move |bounds, _, window, cx| {
                        if fh_paint.is_focused(window) {
                            window.handle_input(
                                &fh_paint,
                                ElementInputHandler::new(bounds, entity.clone()),
                                cx,
                            );
                            active_flag.store(true, Ordering::Relaxed);
                        } else {
                            active_flag.store(false, Ordering::Relaxed);
                        }
                        let scale = window.scale_factor().max(1.0);
                        let z = zoom_from_window(window).max(0.5);
                        let font_px = px(base_font_px * z);
                        let box_w = f32::from(bounds.size.width).max(0.0);
                        let box_h = f32::from(bounds.size.height).max(0.0);
                        let line_h_f32 = snap_px_f32(
                            (base_font_px * 1.45 * z)
                                .round()
                                .max(13.0)
                                .min(box_h.max(12.0)),
                            scale,
                        );
                        let line_h_px = px(line_h_f32);
                        let text_y_f32 = snap_px_f32(
                            f32::from(bounds.origin.y) + ((box_h - line_h_f32) * 0.5).max(0.0),
                            scale,
                        );
                        let text_y = px(text_y_f32);
                        let caret_inset = snap_px_f32(
                            (1.5 * z).min((line_h_f32 - 10.0).max(0.0) * 0.5),
                            scale,
                        );
                        let caret_h = px(snap_px_f32(
                            (line_h_f32 - caret_inset * 2.0).max(10.0),
                            scale,
                        ));
                        let caret_w = px(snap_px_f32((1.5 * z).max(1.0), scale).max(1.0));
                        let origin_x0 = snap_px_f32(f32::from(bounds.origin.x), scale);
                        let font = if use_mono { mono_font() } else { ui_font() };

                        window.with_content_mask(Some(ContentMask { bounds }), |window| {
                            if text_str.is_empty() {
                                if let Ok(mut g) = scroll_slot.lock() {
                                    *g = 0.0;
                                }
                                if !ph_str.is_empty() {
                                    let shaped = window.text_system().shape_line(
                                        SharedString::from(ph_str.clone()),
                                        font_px,
                                        &[plain_run(ph_str.len(), font, ph_fg, None)],
                                        None,
                                    );
                                    let _ = shaped.paint(
                                        point(px(origin_x0), text_y),
                                        line_h_px,
                                        window,
                                        cx,
                                    );
                                }
                                if focused && caret_vis {
                                    window.paint_quad(fill(
                                        Bounds::new(
                                            point(px(origin_x0), px(snap_px_f32(text_y_f32 + caret_inset, scale))),
                                            size(caret_w, caret_h),
                                        ),
                                        caret_col,
                                    ));
                                }
                                return;
                            }

                            let has_active_sel =
                                focused && !sel_range.is_empty() && marked_range.is_none();
                            let mut runs = Vec::with_capacity(3);
                            if let Some(ref m) = marked_range {
                                let ms = clamp_char_boundary(&text_str, m.start);
                                let me = clamp_char_boundary(&text_str, m.end).max(ms);
                                if ms > 0 {
                                    runs.push(plain_run(ms, font.clone(), text_fg, None));
                                }
                                if me > ms {
                                    runs.push(plain_run(
                                        me - ms,
                                        font.clone(),
                                        text_fg,
                                        Some(UnderlineStyle {
                                            thickness: px(1.5),
                                            color: Some(ime_accent),
                                            wavy: false,
                                        }),
                                    ));
                                }
                                if me < text_str.len() {
                                    runs.push(plain_run(
                                        text_str.len() - me,
                                        font.clone(),
                                        text_fg,
                                        None,
                                    ));
                                }
                            } else if has_active_sel {
                                let s = clamp_char_boundary(&text_str, sel_range.start);
                                let e = clamp_char_boundary(&text_str, sel_range.end).max(s);
                                if s > 0 {
                                    runs.push(plain_run(s, font.clone(), text_fg, None));
                                }
                                if e > s {
                                    runs.push(plain_run(e - s, font.clone(), sel_text_fg, None));
                                }
                                if e < text_str.len() {
                                    runs.push(plain_run(
                                        text_str.len() - e,
                                        font.clone(),
                                        text_fg,
                                        None,
                                    ));
                                }
                            } else {
                                runs.push(plain_run(text_str.len(), font, text_fg, None));
                            }

                            let shaped = window.text_system().shape_line(
                                SharedString::from(text_str.clone()),
                                font_px,
                                &runs,
                                None,
                            );
                            let caret_x = f32::from(shaped.x_for_index(caret_byte));
                            let total_w = f32::from(shaped.width);
                            let margin = 6.0 * z;
                            let prev = scroll_slot.lock().ok().map(|g| *g).unwrap_or(0.0);
                            let scroll_x = if focused && box_w > margin {
                                let mut sx = prev.min((total_w - box_w + margin).max(0.0));
                                if caret_x - sx > box_w - margin {
                                    sx = (caret_x - box_w + margin).max(0.0);
                                } else if caret_x < sx {
                                    sx = caret_x.max(0.0);
                                }
                                sx
                            } else {
                                0.0
                            };
                            if let Ok(mut g) = scroll_slot.lock() {
                                *g = scroll_x;
                            }

                            let origin_x_f32 =
                                snap_px_f32(f32::from(bounds.origin.x) - scroll_x, scale);
                            let origin_x = px(origin_x_f32);
                            if has_active_sel {
                                let s = clamp_char_boundary(&text_str, sel_range.start);
                                let e = clamp_char_boundary(&text_str, sel_range.end).max(s);
                                let sx0 = snap_px_f32(
                                    origin_x_f32 + f32::from(shaped.x_for_index(s)),
                                    scale,
                                );
                                let sx1 = snap_px_f32(
                                    origin_x_f32 + f32::from(shaped.x_for_index(e)),
                                    scale,
                                );
                                window.paint_quad(fill(
                                    Bounds::new(
                                        point(px(sx0), text_y),
                                        size(px((sx1 - sx0).max(2.0)), line_h_px),
                                    ),
                                    sel_col,
                                ));
                            }
                            let _ = shaped.paint(point(origin_x, text_y), line_h_px, window, cx);
                            if focused
                                && caret_vis
                                && (sel_range.is_empty() || marked_range.is_some())
                            {
                                let cx_snapped = snap_px_f32(origin_x_f32 + caret_x, scale);
                                let cy_snapped = snap_px_f32(text_y_f32 + caret_inset, scale);
                                window.paint_quad(fill(
                                    Bounds::new(
                                        point(px(cx_snapped), px(cy_snapped)),
                                        size(caret_w, caret_h),
                                    ),
                                    caret_col,
                                ));
                            }
                        });
                    },
                )
                .size_full(),
            );

        let selector = self
            .options
            .debug_selector
            .clone()
            .unwrap_or_else(|| self.options.id.to_string());
        let show_clear = self.options.show_clear_button && !self.state.text.is_empty();
        let border_col = if focused {
            rgba_color(t.border_focus)
        } else {
            rgba_color(t.input_border)
        };

        let mut root = div()
            .id(self.options.id.clone())
            .debug_selector(move || selector.clone())
            .track_focus(&self.focus_handle)
            .w_full()
            .min_w_0()
            .h(sp(self.options.height_px))
            .px(sp(6.0))
            .rounded(px(self.options.radius_px.min(2.0)))
            .bg(rgba_color(t.input_bg))
            .border_1()
            .border_color(border_col)
            .flex()
            .items_center()
            .gap(sp(5.0))
            .overflow_hidden()
            .cursor_text()
            .on_key_down(cx.listener(Self::handle_key_down))
            // The macOS Edit menu dispatches these typed actions; keep them inside
            // the focused text field rather than forwarding to an inactive editor.
            .on_action(cx.listener(|this, _: &EditorCopy, _, cx| {
                cx.stop_propagation();
                if this.state.marked.is_none() { this.copy_selection(cx); }
            }))
            .on_action(cx.listener(|this, _: &EditorCut, window, cx| {
                cx.stop_propagation();
                if this.state.marked.is_none() { this.cut_selection(window, cx); }
            }))
            .on_action(cx.listener(|this, _: &EditorPaste, window, cx| {
                cx.stop_propagation();
                if this.state.marked.is_none() { this.paste_selection(window, cx); }
            }))
            .on_action(cx.listener(|this, _: &EditorSelectAll, _, cx| {
                cx.stop_propagation();
                if this.state.marked.is_none() { this.select_all(cx); }
            }))
            .on_action(cx.listener(|this, _: &EditorUndo, window, cx| {
                cx.stop_propagation();
                if this.state.marked.is_none() { this.undo_or_redo(false, window, cx); }
            }))
            .on_action(cx.listener(|this, _: &EditorRedo, window, cx| {
                cx.stop_propagation();
                if this.state.marked.is_none() { this.undo_or_redo(true, window, cx); }
            }))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    this.touch_caret();
                    window.focus(&this.focus_handle);
                    // A pointer edit ends the previous composition before changing the caret.
                    this.commit_marked_text();
                    let target = this.byte_offset_for_mouse_x(ev.position.x, window);
                    match ev.click_count {
                        2 => {
                            this.state.select_word_at(target);
                            this.dragging_selection = false;
                        }
                        3.. => {
                            this.state.select_all();
                            this.dragging_selection = false;
                        }
                        _ => {
                            this.state.set_caret(target, ev.modifiers.shift);
                            this.dragging_selection = true;
                        }
                    }
                    cx.notify();
                }),
            )
            .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, window, cx| {
                if !this.dragging_selection {
                    return;
                }
                if !ev.dragging() {
                    this.dragging_selection = false;
                    return;
                }
                let target = this.byte_offset_for_mouse_x(ev.position.x, window);
                if target != this.state.caret() {
                    this.state.set_caret(target, true);
                    cx.notify();
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _: &MouseUpEvent, _, _| {
                    this.dragging_selection = false;
                }),
            );

        if let Some(ic) = self.options.leading_icon {
            root = root.child(codicon(ic, 13.0, icon_muted_fg));
        }
        root = root.child(text_canvas);
        if show_clear {
            let hover_bg = rgba_color(t.toolbar_hover_bg);
            let active_bg = rgba_color(t.toolbar_active_bg);
            root = root.child(
                div()
                    .id(SharedString::from(format!("{}-clear", self.options.id)))
                    .size(sp(16.0))
                    .rounded(px(2.0))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .active(move |s| s.bg(active_bg))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.edit_text(window, cx, |state| {
                                if state.text.is_empty() { return false; }
                                state.clear();
                                true
                            });
                            this.touch_caret();
                            this.dragging_selection = false;
                            if let Ok(mut g) = this.scroll_x.lock() {
                                *g = 0.0;
                            }
                            window.focus(&this.focus_handle);
                            cx.notify();
                        }),
                    )
                    .child(codicon(icon::CLOSE, ICON_BADGE_PX, icon_muted_fg)),
            );
        }
        root
    }
}
