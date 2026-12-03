//! Sleek VS Code-style code editor Minimap (scaled horizontal micro-bars + translucent viewport slider).

use aexus_design::SyntaxPalette;
use aexus_doc::TextBuffer;
use gpui::{Bounds, Pixels, Rgba, Window, fill, point, px, rgba, size};

use crate::components::tree_row::snap_px_f32;
use crate::theme::rgba_color;

pub(super) const BASE_MINIMAP_WIDTH_PX: f32 = 60.0;
pub(super) const MINIMAP_MAX_SAMPLED_LINES: usize = 320;
const MINIMAP_MIN_EDITOR_WIDTH_PX: f32 = 220.0;

/// Compact per-line visual summary for fast 120Hz minimap painting.
#[derive(Clone, Copy, Debug)]
pub(super) struct MinimapLine {
    pub(super) indent_cols: u8,
    pub(super) content_cols: u8,
    pub(super) tint_kind: u8,
}

/// Snapshot of minimap line summaries for the current document window.
#[derive(Clone, Debug, Default)]
pub(super) struct MinimapSnapshot {
    pub(super) start_line: usize,
    pub(super) lines: Vec<MinimapLine>,
}

/// Computes effective minimap width in physical pixels (0.0 when the editor pane is too narrow).
#[inline]
pub(super) fn effective_minimap_width_px(
    canvas_w: f32,
    gutter_w: f32,
    v_track_w: f32,
    zoom: f32,
) -> f32 {
    let target = (BASE_MINIMAP_WIDTH_PX * zoom).round().clamp(48.0, 96.0);
    let min_needed = gutter_w + v_track_w + target + MINIMAP_MIN_EDITOR_WIDTH_PX * zoom;
    if canvas_w >= min_needed { target } else { 0.0 }
}

/// Computes the vertical slider `(slider_top, slider_h, content_h)` inside the minimap column.
pub(super) fn minimap_slider_geometry(
    canvas_h: f32,
    total_lines: usize,
    visible_lines: usize,
    top_line: usize,
    scroll_sub_y_px: f32,
    line_h_f32: f32,
    zoom: f32,
) -> (f32, f32, f32) {
    let total = total_lines.max(1);
    let pitch = (3.0 * zoom).max(2.0);
    let content_h = ((total as f32) * pitch).min(canvas_h).max(pitch);
    let vis_frac = (visible_lines as f32 / total as f32).clamp(0.0, 1.0);
    let slider_h = (content_h * vis_frac).clamp((16.0 * zoom).min(content_h), content_h);
    let max_top = total.saturating_sub(1) as f32;
    let progress = if max_top > 0.0 {
        (((top_line as f32) + (scroll_sub_y_px / line_h_f32.max(1.0))) / max_top).clamp(0.0, 1.0)
    } else {
        0.0
    };
    let max_travel = (content_h - slider_h).max(0.0);
    let slider_top = progress * max_travel;
    (slider_top, slider_h, content_h)
}

/// Samples up to `MINIMAP_MAX_SAMPLED_LINES` lines around the current scroll position.
pub(super) fn sample_minimap_lines(
    buf: &TextBuffer,
    total_lines: usize,
    top_line: usize,
) -> MinimapSnapshot {
    let total = total_lines.max(1);
    let start_line = if total <= MINIMAP_MAX_SAMPLED_LINES {
        0
    } else {
        let max_start = total - MINIMAP_MAX_SAMPLED_LINES;
        let frac = (top_line as f32 / total.saturating_sub(1).max(1) as f32).clamp(0.0, 1.0);
        ((frac * max_start as f32).round() as usize).min(max_start)
    };
    let end_line = (start_line + MINIMAP_MAX_SAMPLED_LINES).min(total);
    let mut lines = Vec::with_capacity(end_line.saturating_sub(start_line));

    for ln in start_line..end_line {
        let text = buf.line_text(ln).unwrap_or_default();
        let trimmed_start = text.trim_start_matches([' ', '\t']);
        if trimmed_start.is_empty() {
            lines.push(MinimapLine {
                indent_cols: 0,
                content_cols: 0,
                tint_kind: 0,
            });
            continue;
        }
        let mut indent: usize = 0;
        for b in text.as_bytes() {
            match *b {
                b' ' => indent += 1,
                b'\t' => indent += 4,
                _ => break,
            }
            if indent >= 64 {
                break;
            }
        }
        let content_len = trimmed_start.trim_end().chars().count().min(100);
        let tint_kind = classify_minimap_tint(trimmed_start);
        lines.push(MinimapLine {
            indent_cols: indent.min(64) as u8,
            content_cols: content_len as u8,
            tint_kind,
        });
    }

    MinimapSnapshot { start_line, lines }
}

#[inline]
fn classify_minimap_tint(trimmed: &str) -> u8 {
    if trimmed.starts_with("//")
        || trimmed.starts_with("/*")
        || trimmed.starts_with('*')
        || trimmed.starts_with('#')
        || trimmed.starts_with("--")
    {
        return 1; // comment
    }
    if trimmed.starts_with("pub ")
        || trimmed.starts_with("fn ")
        || trimmed.starts_with("struct ")
        || trimmed.starts_with("enum ")
        || trimmed.starts_with("impl ")
        || trimmed.starts_with("trait ")
        || trimmed.starts_with("use ")
        || trimmed.starts_with("mod ")
        || trimmed.starts_with("let ")
        || trimmed.starts_with("const ")
        || trimmed.starts_with("import ")
        || trimmed.starts_with("export ")
        || trimmed.starts_with("function ")
        || trimmed.starts_with("class ")
        || trimmed.starts_with("def ")
        || trimmed.starts_with("async ")
        || trimmed.starts_with("return")
        || trimmed.starts_with("if ")
        || trimmed.starts_with("for ")
        || trimmed.starts_with("match ")
    {
        return 2; // keyword/declaration
    }
    if trimmed.starts_with('"') || trimmed.starts_with('\'') || trimmed.starts_with('`') {
        return 3; // string literal
    }
    0
}

#[allow(clippy::too_many_arguments)]
pub(super) fn paint_minimap(
    window: &mut Window,
    bounds: Bounds<Pixels>,
    minimap: &MinimapSnapshot,
    total_lines: usize,
    caret_lines: &[usize],
    syntax: &SyntaxPalette,
    text_primary: aexus_design::ColorRgba,
    is_dark: bool,
    zoom: f32,
    scale: f32,
    top_line: usize,
    scroll_sub_y_px: f32,
    line_h_f32: f32,
    v_track_w_f32: f32,
    minimap_w_f32: f32,
    hover_minimap: bool,
) {
    if minimap_w_f32 <= 1.0 {
        return;
    }
    let canvas_w = f32::from(bounds.size.width);
    let canvas_h = f32::from(bounds.size.height);
    if canvas_h <= 8.0 {
        return;
    }

    let minimap_x_f32 = snap_px_f32(
        f32::from(bounds.origin.x) + (canvas_w - v_track_w_f32 - minimap_w_f32).max(0.0),
        scale,
    );
    let minimap_x = px(minimap_x_f32);

    // Subtle hairline separator on left edge of minimap
    let sep_color = if is_dark {
        rgba(0xFFFFFF0D)
    } else {
        rgba(0x0000000F)
    };
    window.paint_quad(fill(
        Bounds::new(point(minimap_x, bounds.origin.y), size(px(1.0), bounds.size.height)),
        sep_color,
    ));

    let pad_x = (5.0 * zoom).round();
    let usable_w = (minimap_w_f32 - pad_x * 2.0).max(8.0);
    let col_scale = usable_w / 100.0;
    let bar_h = (1.75 * zoom).max(1.25);
    let pitch = (3.0 * zoom).max(2.0);

    let default_col: Rgba = rgba_color(text_primary.with_alpha(if is_dark { 0.34 } else { 0.32 }));
    let comment_col: Rgba = rgba_color(syntax.comment.with_alpha(if is_dark { 0.44 } else { 0.42 }));
    let keyword_col: Rgba = rgba_color(syntax.keyword.with_alpha(if is_dark { 0.50 } else { 0.45 }));
    let string_col: Rgba = rgba_color(syntax.string.with_alpha(if is_dark { 0.46 } else { 0.42 }));

    let max_visible_rows = (canvas_h / pitch).ceil() as usize;
    for (idx, line) in minimap.lines.iter().take(max_visible_rows).enumerate() {
        if line.content_cols == 0 {
            continue;
        }
        let y = bounds.origin.y + px(2.0 + (idx as f32) * pitch);
        let x_off = pad_x + (line.indent_cols as f32 * col_scale).min(usable_w * 0.65);
        let max_w = (minimap_w_f32 - pad_x - x_off).max(2.0);
        let w = (line.content_cols as f32 * col_scale).clamp(2.0, max_w);
        let col = match line.tint_kind {
            1 => comment_col,
            2 => keyword_col,
            3 => string_col,
            _ => default_col,
        };
        window.paint_quad(fill(
            Bounds::new(point(minimap_x + px(x_off), y), size(px(w), px(bar_h))),
            col,
        ));
    }

    // Subtle caret line marker inside minimap
    let caret_col = if is_dark {
        rgba(0xCCCCCC4D)
    } else {
        rgba(0x33333344)
    };
    for &ln in caret_lines {
        if ln >= minimap.start_line && ln < minimap.start_line + max_visible_rows {
            let y = bounds.origin.y + px(2.0 + ((ln - minimap.start_line) as f32) * pitch);
            window.paint_quad(fill(
                Bounds::new(point(minimap_x + px(1.0), y), size(px(minimap_w_f32 - 1.0), px(bar_h))),
                caret_col,
            ));
        }
    }

    // Translucent viewport slider rectangle
    let visible_lines = (canvas_h / line_h_f32.max(1.0)).floor().max(1.0) as usize;
    let (slider_top, slider_h, _content_h) = minimap_slider_geometry(
        canvas_h,
        total_lines,
        visible_lines,
        top_line,
        scroll_sub_y_px,
        line_h_f32,
        zoom,
    );
    let slider_color = match (is_dark, hover_minimap) {
        (true, true) => rgba(0x79797952),
        (true, false) => rgba(0x79797930),
        (false, true) => rgba(0x64646440),
        (false, false) => rgba(0x64646424),
    };
    let s_y0 = snap_px_f32(f32::from(bounds.origin.y) + slider_top, scale);
    let s_y1 = snap_px_f32(f32::from(bounds.origin.y) + slider_top + slider_h, scale)
        .max(s_y0 + 2.0);
    window.paint_quad(fill(
        Bounds::new(
            point(px(snap_px_f32(minimap_x_f32 + 1.0, scale)), px(s_y0)),
            size(
                px(snap_px_f32((minimap_w_f32 - 1.0).max(2.0), scale)),
                px(s_y1 - s_y0),
            ),
        ),
        slider_color,
    ));
}
