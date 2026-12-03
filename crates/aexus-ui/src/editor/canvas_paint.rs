//! Low-level GPUI paint passes for the code editor canvas (Retina pixel-grid snapping,
//! gutter, highlights, WCAG >= 4.55:1 contrast-boosted text over selections/matches, scrollbars).

use std::ops::Range;
use std::sync::{Arc, Mutex};

use aexus_design::ColorRgba;
use gpui::{
    Bounds, ContentMask, Hsla, Pixels, Rgba, ShapedLine, SharedString, Window, fill, point, px,
    rgba, size,
};

use super::canvas::CanvasSnapshot;
use super::gutter::paint_git_gutter_mark;
use super::minimap::paint_minimap;
use super::scrollbars::paint_scrollbars;
use super::shape_cache::{
    CachedShapedLine, LineShapeCache, PaintMetrics, VisibleLinePrep, VisualRowMetrics,
    build_contrast_boosted_slice_runs, build_visual_line_runs, compute_wrap_segments,
    shape_plain_line, slice_text_runs,
};
use crate::components::tree_row::{ensure_wcag_contrast, snap_px_f32};
use crate::ime::VisualTabMap;
use crate::theme::{ThemePalette, hsla_color, rgba_color};
use crate::ui_utils::clamp_char_boundary;

struct VisualSlice<'a> {
    prep: &'a VisibleLinePrep,
    cached: Arc<CachedShapedLine>,
    seg_idx: usize,
    vis_range: Range<usize>,
    raw_range: Range<usize>,
    shaped_override: Option<ShapedLine>,
    y: Pixels,
}

impl<'a> VisualSlice<'a> {
    #[inline]
    fn shaped(&self) -> &ShapedLine {
        self.shaped_override.as_ref().unwrap_or(&self.cached.shaped)
    }

    #[inline]
    fn x_for_raw_rel(&self, raw_rel: usize, text_x_base: Pixels, scale: f32) -> Pixels {
        let clamped_raw = raw_rel.clamp(self.raw_range.start, self.raw_range.end);
        let vis_idx = self
            .cached
            .tab_map
            .raw_to_visual(clamped_raw)
            .clamp(self.vis_range.start, self.vis_range.end);
        let local_vis = vis_idx.saturating_sub(self.vis_range.start);
        px(snap_px_f32(
            f32::from(text_x_base + self.shaped().x_for_index(local_vis)),
            scale,
        ))
    }

    #[inline]
    fn raw_range_to_local_vis(&self, sub_text: &str, range: &Range<usize>) -> Option<Range<usize>> {
        let seg_abs_s = self.prep.line_byte_start + self.raw_range.start;
        let seg_abs_e = self.prep.line_byte_start + self.raw_range.end;
        if range.end <= seg_abs_s || range.start >= seg_abs_e {
            return None;
        }
        let rel_s = range
            .start
            .saturating_sub(self.prep.line_byte_start)
            .clamp(self.raw_range.start, self.raw_range.end);
        let rel_e = range
            .end
            .saturating_sub(self.prep.line_byte_start)
            .clamp(self.raw_range.start, self.raw_range.end);
        let vs = self
            .cached
            .tab_map
            .raw_to_visual(rel_s)
            .clamp(self.vis_range.start, self.vis_range.end)
            .saturating_sub(self.vis_range.start);
        let ve = self
            .cached
            .tab_map
            .raw_to_visual(rel_e)
            .clamp(self.vis_range.start, self.vis_range.end)
            .saturating_sub(self.vis_range.start);
        let s = clamp_char_boundary(sub_text, vs.min(sub_text.len()));
        let e = clamp_char_boundary(sub_text, ve.min(sub_text.len()));
        (e > s).then_some(s..e)
    }
}

fn paint_rect_box(window: &mut Window, rect: Bounds<Pixels>, color: Rgba, scale: f32) {
    let x = snap_px_f32(f32::from(rect.origin.x), scale);
    let y = snap_px_f32(f32::from(rect.origin.y), scale);
    let w = snap_px_f32(f32::from(rect.size.width), scale).max(1.0);
    let h = snap_px_f32(f32::from(rect.size.height), scale).max(1.0);
    let t = px(1.0);
    window.paint_quad(fill(Bounds::new(point(px(x), px(y)), size(px(w), t)), color));
    window.paint_quad(fill(
        Bounds::new(
            point(px(x), px(snap_px_f32(y + h - 1.0, scale))),
            size(px(w), t),
        ),
        color,
    ));
    window.paint_quad(fill(Bounds::new(point(px(x), px(y)), size(t, px(h))), color));
    window.paint_quad(fill(
        Bounds::new(
            point(px(snap_px_f32(x + w - 1.0, scale)), px(y)),
            size(t, px(h)),
        ),
        color,
    ));
}

#[allow(clippy::too_many_arguments)]
fn paint_byte_band(
    window: &mut Window,
    slice: &VisualSlice<'_>,
    range: &Range<usize>,
    text_x_base: Pixels,
    line_h: Pixels,
    space_adv: f32,
    extend_newline: bool,
    color: Rgba,
    scale: f32,
) {
    let seg_abs_s = slice.prep.line_byte_start + slice.raw_range.start;
    let seg_abs_e = slice.prep.line_byte_start + slice.raw_range.end;
    let is_last_seg = slice.raw_range.end == slice.prep.raw_len;
    if range.end <= seg_abs_s || range.start > seg_abs_e {
        return;
    }
    if range.start == seg_abs_e && (!extend_newline || !is_last_seg || range.end <= seg_abs_e) {
        return;
    }
    let rel_s = range
        .start
        .saturating_sub(slice.prep.line_byte_start)
        .clamp(slice.raw_range.start, slice.raw_range.end);
    let rel_e = range
        .end
        .saturating_sub(slice.prep.line_byte_start)
        .clamp(slice.raw_range.start, slice.raw_range.end);
    let x1 = slice.x_for_raw_rel(rel_s, text_x_base, scale);
    let mut x2 = slice.x_for_raw_rel(rel_e, text_x_base, scale);
    if extend_newline && is_last_seg && range.end > seg_abs_e {
        x2 = px(snap_px_f32(
            f32::from(x2) + space_adv.max(6.0),
            scale,
        ));
    }
    let w = (x2 - x1).max(px(0.0));
    if w > px(0.5) {
        window.paint_quad(fill(
            Bounds::new(point(x1, slice.y), size(w, line_h)),
            color,
        ));
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn paint_editor_canvas(
    bounds: Bounds<Pixels>,
    snap: &CanvasSnapshot,
    palette: ThemePalette,
    zoom: f32,
    scale: f32,
    is_focused: bool,
    show_caret: bool,
    top_line: usize,
    scroll_sub_y_px: f32,
    scroll_x_px: f32,
    hover_v_sb: bool,
    hover_h_sb: bool,
    hover_minimap: bool,
    font_size_f32: f32,
    line_h_f32: f32,
    gutter_w_f32: f32,
    text_pad_f32: f32,
    gutter_right_pad_f32: f32,
    v_track_w_f32: f32,
    minimap_w_f32: f32,
    h_track_h_f32: f32,
    metrics_arc: &Arc<Mutex<PaintMetrics>>,
    cache_arc: &Arc<Mutex<LineShapeCache>>,
    window: &mut Window,
    cx: &mut gpui::App,
) {
    let tokens = palette.tokens;
    let is_dark = palette.is_dark;
    let scale = scale.max(1.0);
    let origin_x = snap_px_f32(f32::from(bounds.origin.x), scale);
    let origin_y = snap_px_f32(f32::from(bounds.origin.y), scale);
    let line_h = px(line_h_f32);
    let font_size = px(font_size_f32);
    let canvas_w = f32::from(bounds.size.width);
    let canvas_h = f32::from(bounds.size.height);

    // 0. Editor background.
    window.paint_quad(fill(bounds, palette.editor_bg()));

    // 1. Populate LineShapeCache for visible lines and ensure space advance metric.
    let Ok(mut cache) = cache_arc.lock() else {
        return;
    };
    cache.sync_key(
        &snap.doc_id,
        snap.doc_rev,
        snap.hl_rev,
        is_dark,
        font_size_f32,
        snap.total_lines,
    );
    let space_adv = *cache.space_advance_px.get_or_insert_with(|| {
        let s = shape_plain_line(" ", font_size_f32, window, hsla_color(tokens.text_primary));
        f32::from(s.width).max(font_size_f32 * 0.55)
    });

    for prep in &snap.line_preps {
        let Some((ref raw_text, ref spans, hl_hash, used_fallback)) = prep.unshaped_miss else {
            continue;
        };
        let (vis_cow, tab_map) = VisualTabMap::expand_line(raw_text);
        let vis_str = vis_cow.into_owned();
        let line_marked = snap.marked_bytes.as_ref().filter(|m| {
            m.end > prep.line_byte_start && m.start < prep.line_byte_start + prep.raw_len
        });
        let (runs, color_runs) = build_visual_line_runs(
            &vis_str,
            &tab_map,
            prep.line_byte_start,
            prep.raw_len,
            spans,
            line_marked,
            &tokens.syntax,
            tokens.text_primary,
            tokens.accent,
            tokens.editor_bg,
            tokens.active_line_bg,
        );
        let vis_shared = SharedString::from(vis_str);
        let shaped = window
            .text_system()
            .shape_line(vis_shared.clone(), font_size, &runs, None);
        let width_px = f32::from(shaped.width);
        cache.record_line_width(prep.line_no, width_px);
        let entry = Arc::new(CachedShapedLine {
            shaped,
            vis_text: vis_shared,
            runs,
            color_runs,
            tab_map,
            hl_hash,
            hl_rev: snap.hl_rev,
            used_fallback,
        });
        cache.lines.insert(prep.line_no, entry);
    }
    cache.evict_if_oversized(top_line);
    let max_line_width_px = cache.max_width_px;

    // 2. Build visual row slices (1:1 unwrapped or soft-wrapped) with Retina-snapped `y`.
    let code_area_w =
        snap_px_f32((canvas_w - gutter_w_f32 - v_track_w_f32 - minimap_w_f32).max(1.0), scale);
    let wrap_width_px = (code_area_w - text_pad_f32 - 8.0).max(64.0);
    let mut slices: Vec<VisualSlice<'_>> = Vec::with_capacity(snap.line_preps.len() + 8);
    let mut visual_rows: Vec<VisualRowMetrics> = Vec::with_capacity(snap.line_preps.len() + 8);
    let mut y_cursor = -scroll_sub_y_px;

    for prep in &snap.line_preps {
        if y_cursor > canvas_h + line_h_f32 {
            break;
        }
        let Some(cached) = cache.lines.get(&prep.line_no).cloned() else {
            y_cursor += line_h_f32;
            continue;
        };
        if !snap.word_wrap {
            let y_rel = snap_px_f32(y_cursor, scale);
            let raw_range = 0..prep.raw_len;
            let vis_range = 0..cached.vis_text.len();
            visual_rows.push(VisualRowMetrics {
                line_no: prep.line_no,
                line_byte_start: prep.line_byte_start,
                raw_byte_range: raw_range.clone(),
                vis_byte_range: vis_range.clone(),
                y_rel,
            });
            slices.push(VisualSlice {
                prep,
                cached,
                seg_idx: 0,
                vis_range,
                raw_range,
                shaped_override: None,
                y: px(snap_px_f32(origin_y + y_rel, scale)),
            });
            y_cursor += line_h_f32;
        } else {
            let segs = compute_wrap_segments(&cached.vis_text, &cached.shaped, wrap_width_px);
            let single = segs.len() <= 1;
            for (seg_idx, vis_range) in segs.into_iter().enumerate() {
                if y_cursor > canvas_h + line_h_f32 {
                    break;
                }
                let raw_s = cached.tab_map.visual_to_raw(vis_range.start);
                let raw_e = cached.tab_map.visual_to_raw(vis_range.end);
                let raw_range = raw_s..raw_e.max(raw_s).min(prep.raw_len);
                let shaped_override = if single {
                    None
                } else {
                    let sub_runs = slice_text_runs(&cached.runs, &vis_range);
                    let sub_text =
                        SharedString::from(cached.vis_text[vis_range.clone()].to_owned());
                    Some(
                        window
                            .text_system()
                            .shape_line(sub_text, font_size, &sub_runs, None),
                    )
                };
                let y_rel = snap_px_f32(y_cursor, scale);
                visual_rows.push(VisualRowMetrics {
                    line_no: prep.line_no,
                    line_byte_start: prep.line_byte_start,
                    raw_byte_range: raw_range.clone(),
                    vis_byte_range: vis_range.clone(),
                    y_rel,
                });
                slices.push(VisualSlice {
                    prep,
                    cached: cached.clone(),
                    seg_idx,
                    vis_range,
                    raw_range,
                    shaped_override,
                    y: px(snap_px_f32(origin_y + y_rel, scale)),
                });
                y_cursor += line_h_f32;
            }
        }
    }

    if let Ok(mut m) = metrics_arc.lock() {
        m.max_line_width_px = max_line_width_px;
        m.visual_rows = visual_rows;
    }

    // Color palette for editor highlights (both GPUI Rgba and ColorRgba for exact contrast math).
    let active_line_border = if is_dark {
        rgba(0x282828FF)
    } else {
        rgba(0xEEEEEEFF)
    };
    let sel_color_rgba = if is_focused {
        tokens.selection_bg
    } else if is_dark {
        ColorRgba::from_rgba_u32(0x3A3D41B8)
    } else {
        ColorRgba::from_rgba_u32(0xE5EBF1E0)
    };
    let sel_fill = rgba_color(sel_color_rgba);

    let occ_color_rgba = if is_dark {
        ColorRgba::from_rgba_u32(0x5757576E)
    } else {
        ColorRgba::from_rgba_u32(0xADD6FF78)
    };
    let occ_fill = rgba_color(occ_color_rgba);

    let find_color_rgba = if is_dark {
        ColorRgba::from_rgba_u32(0xEA5C0055)
    } else {
        ColorRgba::from_rgba_u32(0xEA5C0044)
    };
    let find_fill = rgba_color(find_color_rgba);

    let find_active_color_rgba = if is_dark {
        ColorRgba::from_rgba_u32(0x515C6ACC)
    } else {
        ColorRgba::from_rgba_u32(0xA8AC94BB)
    };
    let find_active_fill = rgba_color(find_active_color_rgba);
    let find_active_border = rgba(0xEA5C00FF);

    let bracket_fill = if is_dark {
        rgba(0x0064001A)
    } else {
        rgba(0x00640012)
    };
    let bracket_border = if is_dark {
        rgba(0x888888BB)
    } else {
        rgba(0x9E9E9ED9)
    };
    let indent_guide_color = if is_dark {
        rgba(0x40404080)
    } else {
        rgba(0xD3D3D3A0)
    };
    let active_guide_color = if is_dark {
        rgba(0x707070D9)
    } else {
        rgba(0x939393D9)
    };
    let caret_color = if is_dark {
        rgba(0xAEAFADFF)
    } else {
        rgba(0x000000FF)
    };
    let line_num_fg: Hsla =
        hsla_color(ensure_wcag_contrast(tokens.line_number_fg, tokens.editor_bg, 4.55));
    let line_num_active_fg: Hsla =
        hsla_color(ensure_wcag_contrast(tokens.line_number_active_fg, tokens.editor_bg, 6.0));
    let link_underline_col = rgba_color(ensure_wcag_contrast(tokens.accent, tokens.editor_bg, 4.8));

    // 3. Pass 1: Active line highlight + Retina-snapped gutter line numbers + Git gutter bars.
    let git_bar_x = px(snap_px_f32(
        origin_x + gutter_w_f32 - (5.0 * zoom).max(4.0),
        scale,
    ));
    let num_right_x_f32 = snap_px_f32(origin_x + gutter_w_f32 - gutter_right_pad_f32, scale);
    let text_top_offset = px(snap_px_f32(
        ((line_h_f32 - font_size_f32 * 1.2) * 0.5).max(0.0),
        scale,
    ));
    let full_row_w = px(snap_px_f32(
        (canvas_w - v_track_w_f32 - minimap_w_f32).max(0.0),
        scale,
    ));

    for slice in &slices {
        let is_active_line = snap.caret_lines.contains(&slice.prep.line_no);
        if is_active_line && !snap.has_any_selection {
            let border_t = px(1.0);
            window.paint_quad(fill(
                Bounds::new(point(px(origin_x), slice.y), size(full_row_w, border_t)),
                active_line_border,
            ));
            window.paint_quad(fill(
                Bounds::new(
                    point(
                        px(origin_x),
                        px(snap_px_f32(f32::from(slice.y) + line_h_f32 - 1.0, scale)),
                    ),
                    size(full_row_w, border_t),
                ),
                active_line_border,
            ));
        }

        if slice.seg_idx == 0 {
            let num_key = (slice.prep.line_no, is_active_line);
            let num_color = if is_active_line {
                line_num_active_fg
            } else {
                line_num_fg
            };
            let shaped_num = cache.gutter_nums.entry(num_key).or_insert_with(|| {
                let s = (slice.prep.line_no + 1).to_string();
                shape_plain_line(&s, font_size_f32, window, num_color)
            });
            let num_x = px(snap_px_f32(
                num_right_x_f32 - f32::from(shaped_num.width),
                scale,
            ));
            let text_y = px(snap_px_f32(
                f32::from(slice.y) + f32::from(text_top_offset),
                scale,
            ));
            let _ = shaped_num.paint(point(num_x, text_y), line_h, window, cx);

            if let Some(&mark) = snap.git_gutter_marks.get(&slice.prep.line_no) {
                paint_git_gutter_mark(
                    window, mark, git_bar_x, slice.y, line_h, zoom, scale, is_dark,
                );
            }
        }
    }
    drop(cache);

    // 4. Pass 2: Clipped code content (Retina-snapped indent guides, highlights, text, links, carets).
    let code_clip = Bounds::new(
        point(px(snap_px_f32(origin_x + gutter_w_f32, scale)), px(origin_y)),
        size(px(code_area_w), bounds.size.height),
    );
    let text_x_base_f32 = snap_px_f32(origin_x + gutter_w_f32 + text_pad_f32 - scroll_x_px, scale);
    let text_x_base = px(text_x_base_f32);
    let guide_step = snap.indent_step_cols.max(1);
    let mut bg_bands_local: Vec<(Range<usize>, ColorRgba)> = Vec::with_capacity(8);

    window.with_content_mask(Some(ContentMask { bounds: code_clip }), |window| {
        for slice in &slices {
            let ln = slice.prep.line_no;
            let seg_abs_s = slice.prep.line_byte_start + slice.raw_range.start;
            let seg_abs_e = slice.prep.line_byte_start + slice.raw_range.end;
            let sub_text = &slice.cached.vis_text[slice.vis_range.clone()];
            bg_bands_local.clear();

            // Indent guides + active scope guide (snapped to physical pixel columns).
            if slice.seg_idx == 0 && slice.prep.indent_cols >= guide_step {
                let mut col = guide_step;
                while col < slice.prep.indent_cols {
                    let gx = px(snap_px_f32(
                        text_x_base_f32 + (col as f32) * space_adv,
                        scale,
                    ));
                    let is_active_guide =
                        snap.active_indent_scope
                            .is_some_and(|(active_col, s_start, s_end)| {
                                active_col == col && ln >= s_start && ln <= s_end
                            });
                    let color = if is_active_guide {
                        active_guide_color
                    } else {
                        indent_guide_color
                    };
                    window.paint_quad(fill(
                        Bounds::new(point(gx, slice.y), size(px(1.0), line_h)),
                        color,
                    ));
                    col += guide_step;
                }
                if let Some((active_col, s_start, s_end)) = snap.active_indent_scope
                    && active_col == 0
                    && ln >= s_start
                    && ln <= s_end
                {
                    window.paint_quad(fill(
                        Bounds::new(point(text_x_base, slice.y), size(px(1.0), line_h)),
                        active_guide_color,
                    ));
                }
            }

            // Occurrence highlights.
            for occ in &snap.occurrence_highlights {
                if occ.end > seg_abs_s && occ.start < seg_abs_e {
                    paint_byte_band(
                        window,
                        slice,
                        occ,
                        text_x_base,
                        line_h,
                        space_adv,
                        false,
                        occ_fill,
                        scale,
                    );
                    if let Some(local_r) = slice.raw_range_to_local_vis(sub_text, occ) {
                        bg_bands_local.push((local_r, occ_color_rgba));
                    }
                }
            }

            // Find match highlights (O(log M) via binary search).
            if !snap.find_matches.is_empty() {
                let first_idx = snap.find_matches.partition_point(|r| r.end <= seg_abs_s);
                for (offset, m) in snap.find_matches[first_idx..].iter().enumerate() {
                    if m.start >= seg_abs_e {
                        break;
                    }
                    let idx = first_idx + offset;
                    let is_cur = snap.find_current == Some(idx);
                    paint_byte_band(
                        window,
                        slice,
                        m,
                        text_x_base,
                        line_h,
                        space_adv,
                        false,
                        if is_cur { find_active_fill } else { find_fill },
                        scale,
                    );
                    if let Some(local_r) = slice.raw_range_to_local_vis(sub_text, m) {
                        bg_bands_local.push((
                            local_r,
                            if is_cur {
                                find_active_color_rgba
                            } else {
                                find_color_rgba
                            },
                        ));
                    }
                    if is_cur {
                        let rel_s = m
                            .start
                            .saturating_sub(slice.prep.line_byte_start)
                            .clamp(slice.raw_range.start, slice.raw_range.end);
                        let rel_e = m
                            .end
                            .saturating_sub(slice.prep.line_byte_start)
                            .clamp(slice.raw_range.start, slice.raw_range.end);
                        let x1 = slice.x_for_raw_rel(rel_s, text_x_base, scale);
                        let x2 = slice.x_for_raw_rel(rel_e, text_x_base, scale);
                        if x2 > x1 {
                            paint_rect_box(
                                window,
                                Bounds::new(point(x1, slice.y), size(x2 - x1, line_h)),
                                find_active_border,
                                scale,
                            );
                        }
                    }
                }
            }

            // Selection highlights (primary + multi-cursor).
            for sel in &snap.all_selections {
                if !sel.is_empty() {
                    paint_byte_band(
                        window,
                        slice,
                        sel,
                        text_x_base,
                        line_h,
                        space_adv,
                        true,
                        sel_fill,
                        scale,
                    );
                    if let Some(local_r) = slice.raw_range_to_local_vis(sub_text, sel) {
                        bg_bands_local.push((local_r, sel_color_rgba));
                    }
                }
            }

            // Matching bracket highlight boxes.
            if let Some((b1, b2)) = snap.bracket_pair {
                for bpos in [b1, b2] {
                    if bpos >= seg_abs_s && bpos < seg_abs_e {
                        let rel = bpos - slice.prep.line_byte_start;
                        let x1 = slice.x_for_raw_rel(rel, text_x_base, scale);
                        let x2 = slice
                            .x_for_raw_rel((rel + 1).min(slice.raw_range.end), text_x_base, scale)
                            .max(px(snap_px_f32(f32::from(x1) + space_adv, scale)));
                        let rect = Bounds::new(point(x1, slice.y), size(x2 - x1, line_h));
                        window.paint_quad(fill(rect, bracket_fill));
                        paint_rect_box(window, rect, bracket_border, scale);
                    }
                }
            }

            // Syntax-highlighted text (with automatic WCAG >= 4.6:1 contrast boost on overlapping
            // selection / occurrence / find-match bands so blue tokens are razor-sharp!).
            let text_y = px(snap_px_f32(
                f32::from(slice.y) + f32::from(text_top_offset),
                scale,
            ));
            if bg_bands_local.is_empty() || sub_text.is_empty() {
                let _ = slice
                    .shaped()
                    .paint(point(text_x_base, text_y), line_h, window, cx);
            } else {
                let boosted_runs = build_contrast_boosted_slice_runs(
                    sub_text,
                    &slice.cached.color_runs,
                    &slice.vis_range,
                    &bg_bands_local,
                    tokens.editor_bg,
                    4.60,
                );
                let boosted_shaped = window.text_system().shape_line(
                    SharedString::from(sub_text.to_owned()),
                    font_size,
                    &boosted_runs,
                    None,
                );
                let _ = boosted_shaped.paint(point(text_x_base, text_y), line_h, window, cx);
            }

            // Cmd+hover link underline.
            if let Some(ref link) = snap.hovered_link_bytes
                && link.end > seg_abs_s
                && link.start < seg_abs_e
            {
                let rel_s = link
                    .start
                    .saturating_sub(slice.prep.line_byte_start)
                    .clamp(slice.raw_range.start, slice.raw_range.end);
                let rel_e = link
                    .end
                    .saturating_sub(slice.prep.line_byte_start)
                    .clamp(slice.raw_range.start, slice.raw_range.end);
                let x1 = slice.x_for_raw_rel(rel_s, text_x_base, scale);
                let x2 = slice.x_for_raw_rel(rel_e, text_x_base, scale);
                if x2 > x1 {
                    let ul_y = px(snap_px_f32(f32::from(slice.y) + line_h_f32 - 2.0, scale));
                    window.paint_quad(fill(
                        Bounds::new(point(x1, ul_y), size(x2 - x1, px(1.0))),
                        link_underline_col,
                    ));
                }
            }

            // Primary & secondary carets.
            if is_focused && show_caret {
                let is_last_seg = slice.raw_range.end == slice.prep.raw_len;
                for &cb in &snap.all_carets {
                    let in_seg =
                        cb >= seg_abs_s && (cb < seg_abs_e || (is_last_seg && cb == seg_abs_e));
                    if in_seg {
                        let rel = cb - slice.prep.line_byte_start;
                        let cx_pos = slice.x_for_raw_rel(rel, text_x_base, scale);
                        let caret_w =
                            px(snap_px_f32((2.0 * zoom).clamp(1.5, 3.0), scale).max(1.5));
                        let caret_y = px(snap_px_f32(f32::from(slice.y) + 1.0, scale));
                        let caret_h = px(snap_px_f32((line_h_f32 - 2.0).max(8.0), scale));
                        window.paint_quad(fill(
                            Bounds::new(point(cx_pos, caret_y), size(caret_w, caret_h)),
                            caret_color,
                        ));
                    }
                }
            }
        }

        // Left horizontal scroll shadow.
        if !snap.word_wrap && scroll_x_px > 0.5 {
            let shadow = if is_dark {
                rgba(0x00000048)
            } else {
                rgba(0x00000014)
            };
            window.paint_quad(fill(
                Bounds::new(code_clip.origin, size(px(5.0), code_clip.size.height)),
                shadow,
            ));
        }
    });

    // Subtle 6px top scroll shadow under tabs/breadcrumbs across full editor width (VS Code `scrollbar.shadow`).
    if top_line > 0 || scroll_sub_y_px > 0.5 {
        let alphas: [u32; 6] = if is_dark {
            [0x54, 0x3E, 0x2B, 0x1C, 0x10, 0x06]
        } else {
            [0x22, 0x1A, 0x12, 0x0C, 0x07, 0x03]
        };
        let shadow_w = px(snap_px_f32((canvas_w - v_track_w_f32).max(0.0), scale));
        for (i, alpha) in alphas.into_iter().enumerate() {
            window.paint_quad(fill(
                Bounds::new(
                    point(px(origin_x), px(snap_px_f32(origin_y + i as f32, scale))),
                    size(shadow_w, px(1.0)),
                ),
                rgba(alpha),
            ));
        }
    }

    // 5. Pass 3: VS Code Minimap (left of vertical scrollbar).
    paint_minimap(
        window,
        bounds,
        &snap.minimap,
        snap.total_lines,
        &snap.caret_line_indices,
        &tokens.syntax,
        tokens.text_primary,
        is_dark,
        zoom,
        scale,
        top_line,
        scroll_sub_y_px,
        line_h_f32,
        v_track_w_f32,
        minimap_w_f32,
        hover_minimap,
    );

    // 6. Pass 4: Sharp `0px`-radius vertical & horizontal scrollbars + overview ruler ticks.
    paint_scrollbars(
        window,
        bounds,
        snap,
        tokens.border_subtle,
        is_dark,
        zoom,
        scale,
        top_line,
        scroll_sub_y_px,
        scroll_x_px,
        line_h_f32,
        gutter_w_f32,
        text_pad_f32,
        v_track_w_f32,
        minimap_w_f32,
        h_track_h_f32,
        max_line_width_px,
        hover_v_sb,
        hover_h_sb,
    );
}
