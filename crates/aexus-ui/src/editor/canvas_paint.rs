//! Low-level GPUI paint passes for the code editor canvas (gutter, highlights, text, scrollbars).

use std::ops::Range;
use std::sync::{Arc, Mutex};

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
    build_visual_line_runs, compute_wrap_segments, shape_plain_line, slice_text_runs,
};
use crate::ime::VisualTabMap;
use crate::theme::{ThemePalette, hsla_color, rgba_color};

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
    fn x_for_raw_rel(&self, raw_rel: usize, text_x_base: Pixels) -> Pixels {
        let clamped_raw = raw_rel.clamp(self.raw_range.start, self.raw_range.end);
        let vis_idx = self
            .cached
            .tab_map
            .raw_to_visual(clamped_raw)
            .clamp(self.vis_range.start, self.vis_range.end);
        let local_vis = vis_idx.saturating_sub(self.vis_range.start);
        text_x_base + self.shaped().x_for_index(local_vis)
    }
}

fn paint_rect_box(window: &mut Window, rect: Bounds<Pixels>, color: Rgba) {
    let t = px(1.0);
    window.paint_quad(fill(
        Bounds::new(rect.origin, size(rect.size.width, t)),
        color,
    ));
    window.paint_quad(fill(
        Bounds::new(
            point(rect.origin.x, rect.origin.y + rect.size.height - t),
            size(rect.size.width, t),
        ),
        color,
    ));
    window.paint_quad(fill(
        Bounds::new(rect.origin, size(t, rect.size.height)),
        color,
    ));
    window.paint_quad(fill(
        Bounds::new(
            point(rect.origin.x + rect.size.width - t, rect.origin.y),
            size(t, rect.size.height),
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
    let x1 = slice.x_for_raw_rel(rel_s, text_x_base);
    let mut x2 = slice.x_for_raw_rel(rel_e, text_x_base);
    if extend_newline && is_last_seg && range.end > seg_abs_e {
        x2 += px(space_adv.max(6.0));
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
        let runs = build_visual_line_runs(
            &vis_str,
            &tab_map,
            prep.line_byte_start,
            prep.raw_len,
            spans,
            line_marked,
            &tokens.syntax,
            tokens.text_primary,
            tokens.accent,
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
            tab_map,
            hl_hash,
            hl_rev: snap.hl_rev,
            used_fallback,
        });
        cache.lines.insert(prep.line_no, entry);
    }
    cache.evict_if_oversized(top_line);
    let max_line_width_px = cache.max_width_px;

    // 2. Build visual row slices (1:1 unwrapped or soft-wrapped).
    let code_area_w = (canvas_w - gutter_w_f32 - v_track_w_f32 - minimap_w_f32).max(1.0);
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
            let y_rel = y_cursor;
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
                y: bounds.origin.y + px(y_rel),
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
                let y_rel = y_cursor;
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
                    y: bounds.origin.y + px(y_rel),
                });
                y_cursor += line_h_f32;
            }
        }
    }

    if let Ok(mut m) = metrics_arc.lock() {
        m.max_line_width_px = max_line_width_px;
        m.visual_rows = visual_rows;
    }

    // Color palette for editor highlights.
    let active_line_border = if is_dark {
        rgba(0x282828FF)
    } else {
        rgba(0xEEEEEEFF)
    };
    let sel_fill = if is_focused {
        rgba_color(tokens.selection_bg)
    } else if is_dark {
        rgba(0x3A3D41B8)
    } else {
        rgba(0xE5EBF1E0)
    };
    let occ_fill = if is_dark {
        rgba(0x5757576E)
    } else {
        rgba(0xADD6FF78)
    };
    let find_fill = if is_dark {
        rgba(0xEA5C0055)
    } else {
        rgba(0xEA5C0044)
    };
    let find_active_fill = if is_dark {
        rgba(0x515C6ACC)
    } else {
        rgba(0xA8AC94BB)
    };
    let find_active_border = rgba(0xEA5C00FF);
    let bracket_fill = if is_dark {
        rgba(0x0064001A)
    } else {
        rgba(0x00640012)
    };
    let bracket_border = if is_dark {
        rgba(0x888888AA)
    } else {
        rgba(0xB9B9B9CC)
    };
    let indent_guide_color = if is_dark {
        rgba(0x40404066)
    } else {
        rgba(0xD3D3D388)
    };
    let active_guide_color = if is_dark {
        rgba(0x707070CC)
    } else {
        rgba(0x939393CC)
    };
    let caret_color = if is_dark {
        rgba(0xAEAFADFF)
    } else {
        rgba(0x000000FF)
    };
    let line_num_fg: Hsla = hsla_color(tokens.line_number_fg);
    let line_num_active_fg: Hsla = hsla_color(tokens.line_number_active_fg);

    // 3. Pass 1: Active line highlight + gutter line numbers + Git gutter bars.
    let git_bar_x = bounds.origin.x + px(gutter_w_f32 - (5.0 * zoom).max(4.0));
    let num_right_x = bounds.origin.x + px(gutter_w_f32 - gutter_right_pad_f32);
    let text_top_offset = px(((line_h_f32 - font_size_f32 * 1.2) * 0.5).max(0.0));
    let full_row_w = px((canvas_w - v_track_w_f32 - minimap_w_f32).max(0.0));

    for slice in &slices {
        let is_active_line = snap.caret_lines.contains(&slice.prep.line_no);
        if is_active_line && !snap.has_any_selection {
            let border_t = px(2.0);
            window.paint_quad(fill(
                Bounds::new(point(bounds.origin.x, slice.y), size(full_row_w, border_t)),
                active_line_border,
            ));
            window.paint_quad(fill(
                Bounds::new(
                    point(bounds.origin.x, slice.y + line_h - border_t),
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
            let num_x = num_right_x - shaped_num.width;
            let _ = shaped_num.paint(point(num_x, slice.y + text_top_offset), line_h, window, cx);

            if let Some(&mark) = snap.git_gutter_marks.get(&slice.prep.line_no) {
                paint_git_gutter_mark(window, mark, git_bar_x, slice.y, line_h, zoom, is_dark);
            }
        }
    }
    drop(cache);

    // 4. Pass 2: Clipped code content (indent guides, highlights, text, links, carets).
    let code_clip = Bounds::new(
        point(bounds.origin.x + px(gutter_w_f32), bounds.origin.y),
        size(px(code_area_w), bounds.size.height),
    );
    let text_x_base = bounds.origin.x + px(gutter_w_f32 + text_pad_f32 - scroll_x_px);
    let guide_step = snap.indent_step_cols.max(1);

    window.with_content_mask(Some(ContentMask { bounds: code_clip }), |window| {
        for slice in &slices {
            let ln = slice.prep.line_no;
            let seg_abs_s = slice.prep.line_byte_start + slice.raw_range.start;
            let seg_abs_e = slice.prep.line_byte_start + slice.raw_range.end;

            // Indent guides + active scope guide.
            if slice.seg_idx == 0 && slice.prep.indent_cols >= guide_step {
                let mut col = guide_step;
                while col < slice.prep.indent_cols {
                    let gx = text_x_base + px((col as f32) * space_adv);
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
                paint_byte_band(
                    window,
                    slice,
                    occ,
                    text_x_base,
                    line_h,
                    space_adv,
                    false,
                    occ_fill,
                );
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
                    );
                    if is_cur {
                        let rel_s = m
                            .start
                            .saturating_sub(slice.prep.line_byte_start)
                            .clamp(slice.raw_range.start, slice.raw_range.end);
                        let rel_e = m
                            .end
                            .saturating_sub(slice.prep.line_byte_start)
                            .clamp(slice.raw_range.start, slice.raw_range.end);
                        let x1 = slice.x_for_raw_rel(rel_s, text_x_base);
                        let x2 = slice.x_for_raw_rel(rel_e, text_x_base);
                        if x2 > x1 {
                            paint_rect_box(
                                window,
                                Bounds::new(point(x1, slice.y), size(x2 - x1, line_h)),
                                find_active_border,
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
                    );
                }
            }

            // Matching bracket highlight boxes.
            if let Some((b1, b2)) = snap.bracket_pair {
                for bpos in [b1, b2] {
                    if bpos >= seg_abs_s && bpos < seg_abs_e {
                        let rel = bpos - slice.prep.line_byte_start;
                        let x1 = slice.x_for_raw_rel(rel, text_x_base);
                        let x2 = slice
                            .x_for_raw_rel((rel + 1).min(slice.raw_range.end), text_x_base)
                            .max(x1 + px(space_adv));
                        let rect = Bounds::new(point(x1, slice.y), size(x2 - x1, line_h));
                        window.paint_quad(fill(rect, bracket_fill));
                        paint_rect_box(window, rect, bracket_border);
                    }
                }
            }

            // Syntax-highlighted text.
            let _ = slice.shaped().paint(
                point(text_x_base, slice.y + text_top_offset),
                line_h,
                window,
                cx,
            );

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
                let x1 = slice.x_for_raw_rel(rel_s, text_x_base);
                let x2 = slice.x_for_raw_rel(rel_e, text_x_base);
                if x2 > x1 {
                    window.paint_quad(fill(
                        Bounds::new(
                            point(x1, slice.y + line_h - px(2.0)),
                            size(x2 - x1, px(1.0)),
                        ),
                        rgba_color(tokens.accent),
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
                        let cx_pos = slice.x_for_raw_rel(rel, text_x_base);
                        let caret_w = px((2.0 * zoom).clamp(1.5, 3.0));
                        window.paint_quad(fill(
                            Bounds::new(
                                point(cx_pos, slice.y + px(1.0)),
                                size(caret_w, line_h - px(2.0)),
                            ),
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
        let shadow_w = px((canvas_w - v_track_w_f32).max(0.0));
        for (i, alpha) in alphas.into_iter().enumerate() {
            window.paint_quad(fill(
                Bounds::new(
                    point(bounds.origin.x, bounds.origin.y + px(i as f32)),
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
