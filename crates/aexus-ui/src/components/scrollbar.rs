//! Reusable native VS Code `10px` sharp `0px`-radius vertical scrollbar overlays (`C-19`).
//!
//! Styled directly to `ux_spec.md` §2.2:
//! - Right-aligned `10px` track; live adapters capture only when content overflows, and preserve wheel scrolling.
//! - Sharp `0px`-radius thumb: `rgba(121, 121, 121, 0.42)` in Dark Modern and
//!   `rgba(100, 100, 100, 0.38)` in Light Modern.
//! - Automatically hides when content fits inside the viewport (`visible_ratio >= 0.995`).

use aexus_design::{ColorRgba, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    Bounds, ListState, Pixels, ScrollHandle, UniformListScrollHandle, Window, canvas, div, fill,
    point, px, size,
};

use crate::components::tree_row::snap_px_f32;
use crate::theme::rgba_color;

/// Standard VS Code vertical scrollbar track width in logical pixels.
pub const SCROLLBAR_WIDTH_PX: f32 = 10.0;
const MIN_THUMB_HEIGHT_PX: f32 = 24.0;

/// Returns the native VS Code sharp scrollbar thumb color (`scrollbarSlider.background`) for `theme`.
#[inline]
pub fn scrollbar_thumb_color(theme: ThemeTokens) -> gpui::Rgba {
    let rgba = if theme.appearance.is_dark() {
        // Official VS Code Dark Modern `scrollbarSlider.background`: rgba(121, 121, 121, 0.40)
        ColorRgba::from_rgba(121, 121, 121, 102)
    } else {
        // Official VS Code Light Modern `scrollbarSlider.background`: rgba(100, 100, 100, 0.40)
        ColorRgba::from_rgba(100, 100, 100, 102)
    };
    rgba_color(rgba)
}

#[inline]
fn scrollbar_thumb_hover_color(theme: ThemeTokens) -> gpui::Rgba {
    let rgba = if theme.appearance.is_dark() {
        // Official VS Code Dark Modern `scrollbarSlider.hoverBackground`: rgba(100, 100, 100, 0.70)
        ColorRgba::from_rgba(100, 100, 100, 179)
    } else {
        // Official VS Code Light Modern `scrollbarSlider.hoverBackground`: rgba(100, 100, 100, 0.70)
        ColorRgba::from_rgba(100, 100, 100, 179)
    };
    rgba_color(rgba)
}

#[inline]
fn scrollbar_thumb_active_color(theme: ThemeTokens) -> gpui::Rgba {
    let rgba = if theme.appearance.is_dark() {
        // Official VS Code Dark Modern `scrollbarSlider.activeBackground`: rgba(191, 191, 191, 0.40)
        ColorRgba::from_rgba(191, 191, 191, 102)
    } else {
        // Official VS Code Light Modern `scrollbarSlider.activeBackground`: rgba(0, 0, 0, 0.60)
        ColorRgba::from_rgba(0, 0, 0, 153)
    };
    rgba_color(rgba)
}

/// Computes `(thumb_top_px, thumb_height_px)` for a vertical scrollbar track.
///
/// Returns `None` when the content fits inside the viewport or inputs are degenerate.
pub fn compute_scrollbar_thumb_metrics(
    track_h: f32,
    scroll_ratio: f32,
    visible_ratio: f32,
) -> Option<(f32, f32)> {
    if !track_h.is_finite()
        || track_h < 12.0
        || !visible_ratio.is_finite()
        || visible_ratio <= 0.0
        || visible_ratio >= 0.995
    {
        return None;
    }
    let clamped_vis = visible_ratio.clamp(0.04, 1.0);
    let clamped_scroll = if scroll_ratio.is_finite() {
        scroll_ratio.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let min_h = MIN_THUMB_HEIGHT_PX.min(track_h);
    let thumb_h = (track_h * clamped_vis).clamp(min_h, track_h);
    let max_travel = (track_h - thumb_h).max(0.0);
    let thumb_top = max_travel * clamped_scroll;
    Some((thumb_top, thumb_h))
}

fn paint_thumb(
    bounds: Bounds<Pixels>,
    scroll_ratio: f32,
    visible_ratio: f32,
    thumb_color: gpui::Rgba,
    window: &mut Window,
) {
    let track_h = f32::from(bounds.size.height);
    let Some((thumb_top, thumb_h)) =
        compute_scrollbar_thumb_metrics(track_h, scroll_ratio, visible_ratio)
    else {
        return;
    };
    let scale = window.scale_factor().max(1.0);
    let x0 = snap_px_f32(f32::from(bounds.origin.x), scale);
    let x1 = snap_px_f32(f32::from(bounds.origin.x + bounds.size.width), scale);
    let y0 = snap_px_f32(f32::from(bounds.origin.y) + thumb_top, scale);
    let y1 = snap_px_f32(f32::from(bounds.origin.y) + thumb_top + thumb_h, scale)
        .max(y0 + snap_px_f32(2.0, scale));
    let thumb_bounds = Bounds::new(
        point(px(x0), px(y0)),
        size(px((x1 - x0).max(1.0)), px((y1 - y0).max(2.0))),
    );
    window.paint_quad(fill(thumb_bounds, thumb_color));
}

/// Renders a crisp `10px` right-aligned `0px`-radius VS Code scrollbar overlay from explicit
/// `scroll_ratio` (`0.0..=1.0`) and `visible_ratio` (`0.0..=1.0`).
///
/// Hidden cleanly whenever `visible_ratio >= 0.995` (content fits inside viewport).
pub fn render_vertical_scrollbar(
    theme: ThemeTokens,
    scroll_ratio: f32,
    visible_ratio: f32,
) -> impl IntoElement {
    let show = visible_ratio.is_finite() && visible_ratio > 0.0 && visible_ratio < 0.995;
    let thumb_color = scrollbar_thumb_color(theme);

    div()
        .absolute()
        .top_0()
        .bottom_0()
        .right_0()
        .w(px(SCROLLBAR_WIDTH_PX))
        .when(show, move |el| {
            el.child(
                canvas(
                    |bounds, _, _| bounds,
                    move |bounds, _, window, _cx| {
                        paint_thumb(bounds, scroll_ratio, visible_ratio, thumb_color, window);
                    },
                )
                .size_full(),
            )
        })
}

/// Computes `(scroll_ratio, visible_ratio)` for a GPUI `UniformList` scrollbar overlay (`R2-4`).
///
/// Returns `None` whenever content fits inside the viewport (`live_vp_h > 1.0 && max_off <= 0.5`),
/// and uses GPUI's real `max_offset` / `last_item_size.contents.height` (NEVER treating
/// `last_item_size.item.height` — which in GPUI is the viewport height — as a single row height!).
#[allow(clippy::too_many_arguments)]
pub fn compute_uniform_list_scrollbar_ratios(
    live_vp_h: f32,
    track_h: f32,
    fallback_vp_h: f32,
    max_off: f32,
    scroll_top: f32,
    item_count: usize,
    safe_item_h: f32,
    last_contents_h: Option<f32>,
) -> Option<(f32, f32)> {
    if item_count == 0 {
        return None;
    }
    let vp_h = if live_vp_h > 1.0 {
        live_vp_h
    } else if track_h > 1.0 {
        track_h
    } else {
        fallback_vp_h
    };
    if vp_h < 12.0 {
        return None;
    }
    let max_off = max_off.max(0.0);
    if live_vp_h > 1.0 && max_off <= 0.5 {
        return None;
    }
    let est_content_h = (item_count as f32) * safe_item_h.max(1.0);
    let content_h = if max_off > 0.5 {
        let measured = vp_h + max_off;
        match last_contents_h.filter(|h| h.is_finite() && *h > 1.0) {
            Some(ch) => measured.max(ch),
            None => measured,
        }
    } else {
        est_content_h
    };
    if content_h <= vp_h + 1.0 {
        return None;
    }
    let eff_max_scroll = if max_off > 0.5 {
        max_off
    } else {
        (content_h - vp_h).max(1.0)
    };
    let scroll_ratio = (scroll_top.clamp(0.0, eff_max_scroll) / eff_max_scroll).clamp(0.0, 1.0);
    let visible_ratio = (vp_h / content_h).clamp(0.04, 1.0);
    if visible_ratio >= 0.995 {
        return None;
    }
    Some((scroll_ratio, visible_ratio))
}

// Live adapters use a shared geometry for painting and hit testing. GPUI's variable-height
// List measures rows lazily, so use a logical-item seek when the total height is still estimated.
#[derive(Clone)]
enum ScrollbarTarget {
    Uniform {
        handle: UniformListScrollHandle,
        item_count: usize,
        item_height: f32,
        viewport_height: f32,
    },
    List(ListState),
    Scroll(ScrollHandle),
}

#[derive(Clone, Copy)]
struct ScrollbarMetrics {
    ratio: f32,
    visible: f32,
    max_scroll: f32,
    estimated_row_height: Option<f32>,
}

impl ScrollbarTarget {
    fn metrics(&self, track_h: f32) -> Option<ScrollbarMetrics> {
        match self {
            Self::Uniform { handle, item_count, item_height, viewport_height } => {
                let state = handle.0.borrow();
                let base = &state.base_handle;
                let max_scroll = f32::from(base.max_offset().height).max(0.0);
                let (ratio, visible) = compute_uniform_list_scrollbar_ratios(
                    f32::from(base.bounds().size.height),
                    track_h,
                    *viewport_height,
                    max_scroll,
                    (-f32::from(base.offset().y)).max(0.0),
                    *item_count,
                    *item_height,
                    state.last_item_size.map(|s| f32::from(s.contents.height)),
                )?;
                Some(ScrollbarMetrics {
                    ratio,
                    visible,
                    max_scroll,
                    estimated_row_height: None,
                })
            }
            Self::List(state) => {
                let count = state.item_count();
                if count == 0 {
                    return None;
                }
                let live_vp = f32::from(state.viewport_bounds().size.height);
                let vp = if live_vp > 1.0 { live_vp } else { track_h };
                if vp < 12.0 {
                    return None;
                }
                let measured_max = f32::from(state.max_offset_for_scrollbar().height).max(0.0);
                let top = state.logical_scroll_top();
                let mut sum = 0.0_f32;
                let mut sampled = 0usize;
                for ix in top.item_ix..top.item_ix.saturating_add(24).min(count) {
                    if let Some(bounds) = state.bounds_for_item(ix) {
                        let h = f32::from(bounds.size.height);
                        if h.is_finite() && h > 1.0 {
                            sum += h;
                            sampled += 1;
                        }
                    }
                }
                let avg = if sampled > 0 { sum / sampled as f32 } else { 0.0 };
                let measured_total = vp + measured_max;
                let estimated_total = (count as f32 * avg).max(measured_total);
                if measured_max <= 0.5 && (sampled >= count || estimated_total <= vp + 1.0) {
                    return None;
                }
                let estimated = avg > 1.0 && estimated_total > measured_total * 1.08;
                let total = if estimated { estimated_total } else { measured_total };
                let max_scroll = (total - vp).max(0.0);
                if max_scroll <= 0.5 {
                    return None;
                }
                let offset = if estimated {
                    top.item_ix as f32 * avg + f32::from(top.offset_in_item).max(0.0)
                } else {
                    (-f32::from(state.scroll_px_offset_for_scrollbar().y)).max(0.0)
                };
                Some(ScrollbarMetrics {
                    ratio: (offset / max_scroll).clamp(0.0, 1.0),
                    visible: (vp / total).clamp(0.04, 1.0),
                    max_scroll,
                    estimated_row_height: estimated.then_some(avg),
                })
            }
            Self::Scroll(handle) => {
                let live_vp = f32::from(handle.bounds().size.height);
                let vp = if live_vp > 1.0 { live_vp } else { track_h };
                let max_scroll = f32::from(handle.max_offset().height).max(0.0);
                if vp < 12.0 || max_scroll <= 0.5 {
                    return None;
                }
                Some(ScrollbarMetrics {
                    ratio: (-f32::from(handle.offset().y) / max_scroll).clamp(0.0, 1.0),
                    visible: (vp / (vp + max_scroll)).clamp(0.04, 1.0),
                    max_scroll,
                    estimated_row_height: None,
                })
            }
        }
    }

    fn seek(&self, metrics: ScrollbarMetrics, ratio: f32) {
        let ratio = ratio.clamp(0.0, 1.0);
        match self {
            Self::Uniform { handle, .. } => {
                let state = handle.0.borrow();
                let base = &state.base_handle;
                let max = f32::from(base.max_offset().height).max(0.0);
                base.set_offset(point(base.offset().x, px(-max * ratio)));
            }
            Self::Scroll(handle) => {
                let max = f32::from(handle.max_offset().height).max(0.0);
                handle.set_offset(point(handle.offset().x, px(-max * ratio)));
            }
            Self::List(state) => {
                if let Some(row_h) = metrics.estimated_row_height {
                    // Do not seek only the already-measured prefix of a virtualized list.
                    let count = state.item_count();
                    let logical = metrics.max_scroll * ratio / row_h;
                    let item_ix = if ratio >= 1.0 {
                        count
                    } else {
                        (logical.floor() as usize).min(count.saturating_sub(1))
                    };
                    let offset = if item_ix == count { 0.0 } else { logical.fract() * row_h };
                    state.scroll_to(gpui::ListOffset { item_ix, offset_in_item: px(offset) });
                } else {
                    state.set_offset_from_scrollbar(point(px(0.0), px(-metrics.max_scroll * ratio)));
                }
            }
        }
    }
}

// Persistent per-element state survives redraws during a drag, and releases GPUI's frozen
// variable-list measurements if the pane is hidden/removed before a mouse-up arrives.
struct ScrollbarDrag {
    target: ScrollbarTarget,
    metrics: ScrollbarMetrics,
    ratio: f32,
    grab_fraction: f32,
}

impl ScrollbarDrag {
    fn new(target: ScrollbarTarget, metrics: ScrollbarMetrics, grab_fraction: f32) -> Self {
        if let ScrollbarTarget::List(state) = &target
            && metrics.estimated_row_height.is_none()
        {
            state.scrollbar_drag_started();
        }
        Self { target, metrics, ratio: metrics.ratio, grab_fraction }
    }

    fn seek_at(&mut self, bounds: Bounds<Pixels>, y: Pixels) {
        let track_h = f32::from(bounds.size.height);
        let Some((_, thumb_h)) = compute_scrollbar_thumb_metrics(
            track_h, self.ratio, self.metrics.visible,
        ) else { return };
        let travel = track_h - thumb_h;
        if travel <= 0.5 {
            return;
        }
        let local_y = f32::from(y - bounds.origin.y);
        let next = ((local_y - self.grab_fraction * thumb_h) / travel).clamp(0.0, 1.0);
        if (self.ratio - next).abs() > f32::EPSILON {
            self.ratio = next;
            self.target.seek(self.metrics, next);
        }
    }
}

impl Drop for ScrollbarDrag {
    fn drop(&mut self) {
        if let ScrollbarTarget::List(state) = &self.target
            && self.metrics.estimated_row_height.is_none()
        {
            state.scrollbar_drag_ended();
        }
    }
}

#[derive(Default)]
struct ScrollbarInteraction {
    drag: Option<ScrollbarDrag>,
    hovered: bool,
    was_window_active: bool,
}

fn render_live_scrollbar(
    theme: ThemeTokens,
    target: ScrollbarTarget,
    key: gpui::ElementId,
) -> impl IntoElement {
    use std::{cell::RefCell, rc::Rc};
    use gpui::{
        CursorStyle, DispatchPhase, HitboxBehavior, MouseButton, MouseDownEvent, MouseMoveEvent,
        MouseUpEvent,
    };

    let thumb_color = scrollbar_thumb_color(theme);
    let hover_color = scrollbar_thumb_hover_color(theme);
    let active_color = scrollbar_thumb_active_color(theme);
    let paint_target = target.clone();
    div()
        .absolute()
        .top_0()
        .bottom_0()
        .right_0()
        .w(px(SCROLLBAR_WIDTH_PX))
        .child(
            canvas(
                move |bounds, window, cx| {
                    // The earlier sibling list prepaints before this overlay; its handle is live.
                    let shared = window.use_keyed_state(key, cx, |_, _| {
                        Rc::new(RefCell::new(ScrollbarInteraction::default()))
                    }).read(cx).clone();
                    let track_h = f32::from(bounds.size.height);
                    let live = target.metrics(track_h);
                    let mut interaction = shared.borrow_mut();
                    let active = window.is_window_active();
                    if live.is_none() || (interaction.was_window_active && !active) {
                        interaction.drag = None;
                        interaction.hovered = false;
                    }
                    interaction.was_window_active = active;
                    let mut metrics = live?;
                    if let Some(drag) = &interaction.drag {
                        metrics = drag.metrics;
                        metrics.ratio = drag.ratio;
                    }
                    let Some((_, thumb_h)) = compute_scrollbar_thumb_metrics(
                        track_h, metrics.ratio, metrics.visible,
                    ) else {
                        interaction.drag = None;
                        interaction.hovered = false;
                        return None;
                    };
                    // Never occlude a row when the content fits, when layout is not yet measured,
                    // or when a minimum-sized thumb cannot travel.
                    let hitbox = if metrics.max_scroll > 0.5 && track_h - thumb_h > 0.5 {
                        Some(window.insert_hitbox(bounds, HitboxBehavior::BlockMouseExceptScroll))
                    } else {
                        interaction.drag = None;
                        interaction.hovered = false;
                        None
                    };
                    drop(interaction);
                    Some((metrics, hitbox, shared))
                },
                move |bounds, prepared, window, _cx| {
                    let Some((metrics, hitbox, shared)) = prepared else { return };
                    let hovered = shared.borrow().hovered;
                    let dragging = shared.borrow().drag.is_some();
                    let color = if dragging {
                        active_color
                    } else if hovered {
                        hover_color
                    } else {
                        thumb_color
                    };
                    paint_thumb(bounds, metrics.ratio, metrics.visible, color, window);
                    let Some(hitbox) = hitbox else { return };
                    window.set_cursor_style(CursorStyle::Arrow, &hitbox);
                    if dragging {
                        window.set_window_cursor_style(CursorStyle::Arrow);
                    }
                    let press_hitbox = hitbox.clone();
                    let press_state = shared.clone();
                    window.on_mouse_event(move |event: &MouseDownEvent, phase, window, cx| {
                        if phase != DispatchPhase::Bubble
                            || event.button != MouseButton::Left
                            || !press_hitbox.is_hovered(window)
                        {
                            return;
                        }
                        let track_h = f32::from(bounds.size.height);
                        let Some((thumb_top, thumb_h)) = compute_scrollbar_thumb_metrics(
                            track_h, metrics.ratio, metrics.visible,
                        ) else { return };
                        let y = f32::from(event.position.y - bounds.origin.y);
                        let on_thumb = y >= thumb_top && y <= thumb_top + thumb_h;
                        let grab = if on_thumb { (y - thumb_top) / thumb_h } else { 0.5 };
                        let mut interaction = press_state.borrow_mut();
                        interaction.drag = None;
                        let mut drag = ScrollbarDrag::new(paint_target.clone(), metrics, grab);
                        if !on_thumb {
                            drag.seek_at(bounds, event.position.y);
                        }
                        interaction.drag = Some(drag);
                        interaction.hovered = true;
                        drop(interaction);
                        cx.stop_propagation();
                        window.refresh();
                    });

                    let move_state = shared.clone();
                    window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
                        if phase != DispatchPhase::Capture {
                            return;
                        }
                        let mut interaction = move_state.borrow_mut();
                        if let Some(drag) = interaction.drag.as_mut() {
                            if event.dragging() {
                                drag.seek_at(bounds, event.position.y);
                                cx.stop_propagation();
                                window.refresh();
                                return;
                            }
                            interaction.drag = None;
                            window.refresh();
                        }
                        let hovered = hitbox.is_hovered(window);
                        if hovered != interaction.hovered {
                            interaction.hovered = hovered;
                            window.refresh();
                        }
                    });
                    window.on_mouse_event(move |event: &MouseUpEvent, phase, window, cx| {
                        if phase != DispatchPhase::Capture || event.button != MouseButton::Left {
                            return;
                        }
                        let mut interaction = shared.borrow_mut();
                        if let Some(mut drag) = interaction.drag.take() {
                            drag.seek_at(bounds, event.position.y);
                            drop(drag);
                            cx.stop_propagation();
                            window.refresh();
                        }
                    });
                },
            )
            .size_full(),
        )
}

/// Live, draggable scrollbar for a uniform virtual list.
#[track_caller]
pub fn render_scrollbar_for_uniform_list(
    theme: ThemeTokens,
    scroll_handle: &UniformListScrollHandle,
    item_count: usize,
    item_height: f32,
    viewport_height: f32,
) -> impl IntoElement {
    render_live_scrollbar(
        theme,
        ScrollbarTarget::Uniform {
            handle: scroll_handle.clone(),
            item_count,
            item_height: item_height.max(1.0),
            viewport_height: viewport_height.max(1.0),
        },
        gpui::ElementId::CodeLocation(*std::panic::Location::caller()),
    )
}

/// Live, draggable scrollbar for a variable-height virtual list.
#[track_caller]
pub fn render_scrollbar_for_list(theme: ThemeTokens, list_state: &ListState) -> impl IntoElement {
    render_live_scrollbar(
        theme,
        ScrollbarTarget::List(list_state.clone()),
        gpui::ElementId::CodeLocation(*std::panic::Location::caller()),
    )
}

/// Live, draggable scrollbar for an ordinary overflow-scroll div.
#[track_caller]
pub fn render_scrollbar_for_scroll_handle(
    theme: ThemeTokens,
    scroll_handle: &ScrollHandle,
) -> impl IntoElement {
    render_live_scrollbar(
        theme,
        ScrollbarTarget::Scroll(scroll_handle.clone()),
        gpui::ElementId::CodeLocation(*std::panic::Location::caller()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrollbar_metrics_hide_when_content_fits_and_clamp_properly() {
        assert_eq!(compute_scrollbar_thumb_metrics(400.0, 0.0, 1.0), None);
        assert_eq!(compute_scrollbar_thumb_metrics(400.0, 0.5, 0.999), None);
        assert_eq!(compute_scrollbar_thumb_metrics(8.0, 0.0, 0.5), None);

        let (top0, h0) = compute_scrollbar_thumb_metrics(400.0, 0.0, 0.25).unwrap();
        assert!((top0 - 0.0).abs() < 0.01);
        assert!((h0 - 100.0).abs() < 0.01);

        let (top_mid, h_mid) = compute_scrollbar_thumb_metrics(400.0, 0.5, 0.25).unwrap();
        assert!((top_mid - 150.0).abs() < 0.01);
        assert!((h_mid - 100.0).abs() < 0.01);

        let (top_end, h_end) = compute_scrollbar_thumb_metrics(400.0, 1.0, 0.25).unwrap();
        assert!((top_end - 300.0).abs() < 0.01);
        assert!((h_end - 100.0).abs() < 0.01);

        // Very long list clamps thumb height to at least 24px.
        let (top_long, h_long) = compute_scrollbar_thumb_metrics(300.0, 1.0, 0.01).unwrap();
        assert!((h_long - 24.0).abs() < 0.01);
        assert!((top_long - 276.0).abs() < 0.01);
    }

    #[test]
    fn r2_4_uniform_list_scrollbar_hides_when_9_rows_fit_and_shows_on_overflow() {
        // 9 rows (~198px) inside a 720px Explorer viewport (`max_off = 0.0`) -> ZERO phantom thumb!
        assert_eq!(
            compute_uniform_list_scrollbar_ratios(
                720.0,
                720.0,
                720.0,
                0.0,
                0.0,
                9,
                22.0,
                Some(198.0),
            ),
            None
        );

        // Even before first layout (`live_vp_h = 0`), 9 rows fit inside 720px -> None!
        assert_eq!(
            compute_uniform_list_scrollbar_ratios(0.0, 720.0, 720.0, 0.0, 0.0, 9, 22.0, None),
            None
        );

        // Overflowing 60 rows (~1320px) inside a 400px viewport (`max_off = 920px`) -> crisp thumb!
        let (scroll_ratio, visible_ratio) = compute_uniform_list_scrollbar_ratios(
            400.0,
            400.0,
            400.0,
            920.0,
            460.0,
            60,
            22.0,
            Some(1320.0),
        )
        .expect("overflowing uniform list must show scrollbar thumb");
        assert!((scroll_ratio - 0.5).abs() < 0.01);
        assert!((visible_ratio - (400.0 / 1320.0)).abs() < 0.01);
    }
}
