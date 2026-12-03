//! Sharp `0px`-radius VS Code vertical & horizontal scrollbars and overview ruler ticks.

use aexus_design::ColorRgba;
use gpui::{Bounds, Pixels, Rgba, Window, fill, point, px, rgba, size};

use super::canvas::CanvasSnapshot;
use super::gutter::GitGutterMark;
use super::shape_cache::BASE_SCROLLBAR_MIN_THUMB_PX;
use crate::components::tree_row::snap_px_f32;
use crate::theme::rgba_color;

#[allow(clippy::too_many_arguments)]
fn paint_overview_tick(
    window: &mut Window,
    track_x: Pixels,
    bounds_y: Pixels,
    bounds_h: f32,
    v_track_w: f32,
    line_no: usize,
    total_lines: usize,
    x_inset: f32,
    width: f32,
    height: f32,
    color: Rgba,
) {
    let frac = (line_no as f32) / (total_lines.max(1) as f32);
    let ty = bounds_y + px((frac * (bounds_h - height)).clamp(0.0, (bounds_h - height).max(0.0)));
    let w = width.min((v_track_w - x_inset).max(1.0));
    window.paint_quad(fill(
        Bounds::new(point(track_x + px(x_inset), ty), size(px(w), px(height))),
        color,
    ));
}

#[allow(clippy::too_many_arguments)]
pub(super) fn paint_scrollbars(
    window: &mut Window,
    bounds: Bounds<Pixels>,
    snap: &CanvasSnapshot,
    border_subtle: ColorRgba,
    is_dark: bool,
    zoom: f32,
    scale: f32,
    top_line: usize,
    scroll_sub_y_px: f32,
    scroll_x_px: f32,
    line_h_f32: f32,
    gutter_w_f32: f32,
    text_pad_f32: f32,
    v_track_w_f32: f32,
    minimap_w_f32: f32,
    h_track_h_f32: f32,
    max_line_width_px: f32,
    hover_v_sb: bool,
    hover_h_sb: bool,
) {
    let canvas_w = f32::from(bounds.size.width);
    let canvas_h = f32::from(bounds.size.height);
    let v_track_x_f32 = snap_px_f32(
        f32::from(bounds.origin.x) + (canvas_w - v_track_w_f32).max(0.0),
        scale,
    );
    let v_track_x = px(v_track_x_f32);

    window.paint_quad(fill(
        Bounds::new(
            point(v_track_x, bounds.origin.y),
            size(px(1.0), bounds.size.height),
        ),
        rgba_color(border_subtle),
    ));

    let git_added = rgba(0x2EA043B0);
    let git_modified = rgba(0x0078D4B0);
    let git_deleted = rgba(0xF85149B0);
    for (&ln, &mark) in snap.git_gutter_marks.iter() {
        let c = match mark {
            GitGutterMark::Added => git_added,
            GitGutterMark::Modified => git_modified,
            GitGutterMark::DeletedAbove | GitGutterMark::DeletedBelow => git_deleted,
        };
        paint_overview_tick(
            window,
            v_track_x,
            bounds.origin.y,
            canvas_h,
            v_track_w_f32,
            ln,
            snap.total_lines,
            1.0,
            3.0,
            3.0,
            c,
        );
    }
    for &ln in &snap.find_match_lines {
        paint_overview_tick(
            window,
            v_track_x,
            bounds.origin.y,
            canvas_h,
            v_track_w_f32,
            ln,
            snap.total_lines,
            4.0,
            6.0,
            2.5,
            rgba(0xEA5C00CC),
        );
    }
    let caret_tick_color = if is_dark {
        rgba(0xCCCCCC99)
    } else {
        rgba(0x33333399)
    };
    for &ln in &snap.caret_line_indices {
        paint_overview_tick(
            window,
            v_track_x,
            bounds.origin.y,
            canvas_h,
            v_track_w_f32,
            ln,
            snap.total_lines,
            2.0,
            v_track_w_f32 - 4.0,
            2.0,
            caret_tick_color,
        );
    }

    let visible_lines = (canvas_h / line_h_f32).floor().max(1.0) as usize;
    let max_top_f = snap.total_lines.saturating_sub(1) as f32;
    let needs_v_thumb = snap.total_lines > visible_lines || top_line > 0 || scroll_sub_y_px > 0.5;
    if needs_v_thumb && canvas_h > 4.0 {
        let min_thumb = (BASE_SCROLLBAR_MIN_THUMB_PX * zoom).min(canvas_h);
        let ratio = (visible_lines as f32 / (snap.total_lines.max(1) + visible_lines / 2) as f32)
            .clamp(0.05, 1.0);
        let thumb_h = (canvas_h * ratio).max(min_thumb).min(canvas_h);
        let max_travel = (canvas_h - thumb_h).max(0.0);
        let frac = if max_top_f > 0.0 {
            ((top_line as f32) + (scroll_sub_y_px / line_h_f32)) / max_top_f
        } else {
            0.0
        };
        let ty0 = snap_px_f32(
            f32::from(bounds.origin.y) + frac.clamp(0.0, 1.0) * max_travel,
            scale,
        );
        let ty1 = snap_px_f32(ty0 + thumb_h, scale).max(ty0 + 2.0);
        let thumb_color = match (is_dark, hover_v_sb) {
            (true, true) => rgba(0x646464B3),
            (true, false) => rgba(0x79797966),
            (false, true) => rgba(0x646464B3),
            (false, false) => rgba(0x64646466),
        };
        window.paint_quad(fill(
            Bounds::new(
                point(px(snap_px_f32(v_track_x_f32 + 1.0, scale)), px(ty0)),
                size(
                    px(snap_px_f32((v_track_w_f32 - 1.0).max(2.0), scale)),
                    px(ty1 - ty0),
                ),
            ),
            thumb_color,
        ));
    }

    if !snap.word_wrap {
        let content_w = max_line_width_px + text_pad_f32 + 48.0;
        let track_w = (canvas_w - gutter_w_f32 - v_track_w_f32 - minimap_w_f32).max(0.0);
        if content_w > track_w + 1.0 && track_w > 16.0 {
            let max_scroll = (content_w - track_w).max(1.0);
            let min_thumb = (BASE_SCROLLBAR_MIN_THUMB_PX * zoom).min(track_w);
            let thumb_w = (track_w * (track_w / content_w))
                .max(min_thumb)
                .min(track_w);
            let max_travel = (track_w - thumb_w).max(0.0);
            let frac = (scroll_x_px / max_scroll).clamp(0.0, 1.0);
            let tx0 = snap_px_f32(
                f32::from(bounds.origin.x) + gutter_w_f32 + frac * max_travel,
                scale,
            );
            let tx1 = snap_px_f32(tx0 + thumb_w, scale).max(tx0 + 2.0);
            let track_y = px(snap_px_f32(
                f32::from(bounds.origin.y) + (canvas_h - h_track_h_f32).max(0.0),
                scale,
            ));
            let thumb_color = match (is_dark, hover_h_sb) {
                (true, true) => rgba(0x646464B3),
                (true, false) => rgba(0x79797966),
                (false, true) => rgba(0x646464B3),
                (false, false) => rgba(0x64646466),
            };
            window.paint_quad(fill(
                Bounds::new(
                    point(px(tx0), track_y),
                    size(px(tx1 - tx0), px(h_track_h_f32)),
                ),
                thumb_color,
            ));
        }
    }
}
