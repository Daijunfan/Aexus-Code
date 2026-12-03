//! 120Hz bounded `ShapedLine` + `VisualTabMap` cache, viewport paint metrics,
//! syntax run construction, WCAG >= 4.55:1 contrast enforcement over editor/selection/find
//! backgrounds, word-wrap segment splitting, and visible occurrence highlights.

use std::collections::HashMap;
use std::ops::Range;
use std::sync::Arc;

use aexus_contract::DocumentId;
use aexus_design::{ColorRgba, SyntaxPalette};
use aexus_doc::{HighlightScope, HighlightSpan, TextBuffer};
use gpui::{Bounds, Hsla, Pixels, ShapedLine, SharedString, TextRun, UnderlineStyle, Window, px};

use crate::components::tree_row::{composite_rgba_over, ensure_wcag_contrast};
use crate::ime::VisualTabMap;
use crate::theme::{
    DEFAULT_EDITOR_FONT_SIZE_PX, DEFAULT_EDITOR_LINE_HEIGHT_PX, hsla_color, mono_font,
};
use crate::ui_utils::clamp_char_boundary;

pub(super) const BASE_EDITOR_FONT_SIZE_PX: f32 = DEFAULT_EDITOR_FONT_SIZE_PX;
pub(super) const BASE_EDITOR_LINE_HEIGHT_PX: f32 = DEFAULT_EDITOR_LINE_HEIGHT_PX;
pub(super) const BASE_GUTTER_WIDTH_PX: f32 = 56.0;
pub(super) const BASE_GUTTER_RIGHT_PAD_PX: f32 = 16.0;
pub(super) const BASE_TEXT_LEFT_PAD_PX: f32 = 12.0;
pub(super) const BASE_V_SCROLLBAR_TRACK_PX: f32 = 14.0;
pub(super) const BASE_H_SCROLLBAR_HEIGHT_PX: f32 = 10.0;
pub(super) const BASE_SCROLLBAR_MIN_THUMB_PX: f32 = 24.0;
pub(super) const MAX_HORIZONTAL_SCROLL_PX: f32 = 8192.0;
pub(super) const MAX_SHAPED_LINE_CACHE_ENTRIES: usize = 1024;
pub(super) const MAX_LINE_WIDTH_ENTRIES: usize = 16_384;
pub(super) const MIN_EDITOR_TOKEN_CONTRAST: f64 = 4.55;

/// A painted visual row (supports both 1:1 unwrapped lines and wrapped continuation segments).
#[derive(Clone, Debug)]
pub(super) struct VisualRowMetrics {
    pub(super) line_no: usize,
    pub(super) line_byte_start: usize,
    pub(super) raw_byte_range: Range<usize>,
    pub(super) vis_byte_range: Range<usize>,
    pub(super) y_rel: f32,
}

/// Snapshot of layout metrics updated during prepaint/paint for pixel-exact hit-testing.
#[derive(Clone)]
pub(super) struct PaintMetrics {
    pub(super) canvas_bounds: Bounds<Pixels>,
    pub(super) top_line: usize,
    pub(super) scroll_sub_y_px: f32,
    pub(super) visible_lines: usize,
    pub(super) total_lines: usize,
    pub(super) max_line_width_px: f32,
    pub(super) gutter_w: f32,
    pub(super) text_pad: f32,
    pub(super) line_h: f32,
    pub(super) font_size: f32,
    pub(super) v_track_w: f32,
    pub(super) minimap_w: f32,
    pub(super) h_track_h: f32,
    pub(super) word_wrap: bool,
    pub(super) visual_rows: Vec<VisualRowMetrics>,
}

impl Default for PaintMetrics {
    fn default() -> Self {
        Self {
            canvas_bounds: Bounds::default(),
            top_line: 0,
            scroll_sub_y_px: 0.0,
            visible_lines: 24,
            total_lines: 1,
            max_line_width_px: 0.0,
            gutter_w: BASE_GUTTER_WIDTH_PX,
            text_pad: BASE_TEXT_LEFT_PAD_PX,
            line_h: BASE_EDITOR_LINE_HEIGHT_PX,
            font_size: BASE_EDITOR_FONT_SIZE_PX,
            v_track_w: BASE_V_SCROLLBAR_TRACK_PX,
            minimap_w: 0.0,
            h_track_h: BASE_H_SCROLLBAR_HEIGHT_PX,
            word_wrap: false,
            visual_rows: Vec::new(),
        }
    }
}

/// Color-preserving syntax run record used to re-boost foreground contrast on lines
/// overlapping selection (`#264F78` / `#ADD6FF`), occurrence, or find-match highlights.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ColorTextRun {
    pub(super) len: usize,
    pub(super) fg: ColorRgba,
    pub(super) underline_fg: Option<ColorRgba>,
}

pub(super) struct CachedShapedLine {
    pub(super) shaped: ShapedLine,
    pub(super) vis_text: SharedString,
    pub(super) runs: Vec<TextRun>,
    pub(super) color_runs: Vec<ColorTextRun>,
    pub(super) tab_map: VisualTabMap,
    pub(super) hl_hash: u64,
    pub(super) hl_rev: Option<u64>,
    pub(super) used_fallback: bool,
}

#[derive(Clone)]
pub(super) struct VisibleLinePrep {
    pub(super) line_no: usize,
    pub(super) line_byte_start: usize,
    pub(super) raw_len: usize,
    pub(super) indent_cols: usize,
    pub(super) unshaped_miss: Option<(String, Arc<[HighlightSpan]>, u64, bool)>,
}

#[inline]
pub(super) fn hash_line_highlights(
    line_byte_start: usize,
    raw_len: usize,
    spans: &[HighlightSpan],
) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    #[inline]
    fn mix(h: &mut u64, v: u64) {
        *h ^= v;
        *h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    let line_byte_end = line_byte_start.saturating_add(raw_len);
    for sp in spans {
        if sp.byte_range.end <= line_byte_start || sp.byte_range.start >= line_byte_end {
            continue;
        }
        let rs = sp.byte_range.start.saturating_sub(line_byte_start) as u64;
        let re = (sp.byte_range.end - line_byte_start).min(raw_len) as u64;
        mix(&mut h, rs ^ (re << 24) ^ ((sp.scope as u64) << 52));
    }
    h
}

#[derive(Default)]
pub(super) struct LineShapeCache {
    pub(super) doc_id: Option<DocumentId>,
    pub(super) revision: u64,
    pub(super) hl_revision: Option<u64>,
    pub(super) is_dark: bool,
    pub(super) font_size_bits: u32,
    pub(super) total_lines: usize,
    pub(super) lines: HashMap<usize, Arc<CachedShapedLine>>,
    pub(super) line_widths: HashMap<usize, f32>,
    pub(super) gutter_nums: HashMap<(usize, bool), ShapedLine>,
    pub(super) space_advance_px: Option<f32>,
    pub(super) max_width_px: f32,
}

impl LineShapeCache {
    pub(super) fn sync_key(
        &mut self,
        doc_id: &DocumentId,
        revision: u64,
        hl_revision: Option<u64>,
        is_dark: bool,
        font_size: f32,
        total_lines: usize,
    ) {
        let bits = font_size.to_bits();
        let doc_changed = self.doc_id.as_ref() != Some(doc_id);
        let font_changed = self.font_size_bits != bits;
        let theme_changed = self.is_dark != is_dark;

        if theme_changed || font_changed {
            self.gutter_nums.clear();
        }
        if font_changed {
            self.space_advance_px = None;
        }

        if doc_changed || font_changed {
            self.doc_id = Some(doc_id.clone());
            self.revision = revision;
            self.hl_revision = hl_revision;
            self.is_dark = is_dark;
            self.font_size_bits = bits;
            self.total_lines = total_lines;
            self.lines.clear();
            self.line_widths.clear();
            self.max_width_px = 0.0;
            return;
        }

        if theme_changed {
            self.is_dark = is_dark;
            self.revision = revision;
            self.hl_revision = hl_revision;
            self.total_lines = total_lines;
            self.lines.clear();
            return;
        }

        if self.revision != revision {
            self.revision = revision;
            self.hl_revision = hl_revision;
            self.lines.clear();
            if total_lines != self.total_lines {
                self.total_lines = total_lines;
                self.line_widths.retain(|&ln, _| ln < total_lines);
            }
            self.max_width_px = self.line_widths.values().copied().fold(0.0_f32, f32::max);
            return;
        }

        if self.hl_revision != hl_revision {
            self.hl_revision = hl_revision;
        }
    }

    pub(super) fn invalidate_edited_lines(
        &mut self,
        doc_id: &DocumentId,
        new_revision: u64,
        old_total_lines: usize,
        new_total_lines: usize,
        edited_lines: &[usize],
    ) {
        if self.doc_id.as_ref() != Some(doc_id) {
            return;
        }
        if new_total_lines == old_total_lines
            && new_total_lines == self.total_lines
            && !edited_lines.is_empty()
        {
            let mut removed_near_max = false;
            for &ln in edited_lines {
                self.lines.remove(&ln);
                if let Some(prev_w) = self.line_widths.remove(&ln)
                    && prev_w + 0.5 >= self.max_width_px
                {
                    removed_near_max = true;
                }
            }
            if removed_near_max {
                self.max_width_px = self.line_widths.values().copied().fold(0.0_f32, f32::max);
            }
            self.revision = new_revision;
        } else if old_total_lines == self.total_lines && !edited_lines.is_empty() {
            let min_ln = *edited_lines.iter().min().unwrap();
            let max_ln = *edited_lines.iter().max().unwrap();
            let line_delta = new_total_lines as isize - old_total_lines as isize;
            let drop_end = if line_delta < 0 {
                max_ln.saturating_add((-line_delta) as usize)
            } else {
                max_ln
            };

            let old_lines = std::mem::take(&mut self.lines);
            self.lines.reserve(old_lines.len());
            for (ln, entry) in old_lines {
                if ln < min_ln {
                    self.lines.insert(ln, entry);
                } else if ln > drop_end {
                    let shifted = ln as isize + line_delta;
                    if shifted >= 0 && (shifted as usize) < new_total_lines {
                        self.lines.insert(shifted as usize, entry);
                    }
                }
            }

            let old_widths = std::mem::take(&mut self.line_widths);
            self.line_widths.reserve(old_widths.len());
            let mut new_max = 0.0_f32;
            for (ln, w) in old_widths {
                let target_ln = if ln < min_ln {
                    Some(ln)
                } else if ln > drop_end {
                    let shifted = ln as isize + line_delta;
                    (shifted >= 0 && (shifted as usize) < new_total_lines)
                        .then_some(shifted as usize)
                } else {
                    None
                };
                if let Some(dst) = target_ln {
                    self.line_widths.insert(dst, w);
                    if w > new_max {
                        new_max = w;
                    }
                }
            }
            self.total_lines = new_total_lines;
            self.max_width_px = new_max;
            self.revision = new_revision;
        } else {
            self.lines.clear();
            if let Some(&min_ln) = edited_lines.iter().min() {
                self.line_widths.retain(|&ln, _| ln < min_ln);
            } else {
                self.line_widths.retain(|&ln, _| ln < new_total_lines);
            }
            self.total_lines = new_total_lines;
            self.max_width_px = self.line_widths.values().copied().fold(0.0_f32, f32::max);
            self.revision = new_revision;
        }
    }

    #[inline]
    pub(super) fn matches_doc_rev_and_font(
        &self,
        doc_id: &DocumentId,
        revision: u64,
        font_size: f32,
    ) -> bool {
        self.doc_id.as_ref() == Some(doc_id)
            && self.revision == revision
            && self.font_size_bits == font_size.to_bits()
    }

    pub(super) fn record_line_width(&mut self, line_no: usize, width_px: f32) {
        self.line_widths.insert(line_no, width_px);
        if width_px > self.max_width_px {
            self.max_width_px = width_px;
        }
    }

    pub(super) fn evict_if_oversized(&mut self, center_top_line: usize) {
        if self.lines.len() > MAX_SHAPED_LINE_CACHE_ENTRIES {
            let keep_start = center_top_line.saturating_sub(256);
            let keep_end = center_top_line.saturating_add(512);
            self.lines
                .retain(|&ln, _| ln >= keep_start && ln <= keep_end);
        }
        if self.line_widths.len() > MAX_LINE_WIDTH_ENTRIES {
            let keep_start = center_top_line.saturating_sub(2048);
            let keep_end = center_top_line.saturating_add(4096);
            let preserved_max = self.max_width_px;
            self.line_widths
                .retain(|&ln, &mut w| (ln >= keep_start && ln <= keep_end) || w >= preserved_max);
        }
        if self.gutter_nums.len() > MAX_SHAPED_LINE_CACHE_ENTRIES * 2 {
            let keep_start = center_top_line.saturating_sub(256);
            let keep_end = center_top_line.saturating_add(512);
            self.gutter_nums
                .retain(|&(ln, _), _| ln >= keep_start && ln <= keep_end);
        }
    }
}

fn decimal_digits(mut n: usize) -> usize {
    if n == 0 {
        return 1;
    }
    let mut d = 0usize;
    while n > 0 {
        d += 1;
        n /= 10;
    }
    d
}

pub(super) fn compute_gutter_width_px(total_lines: usize, zoom: f32) -> f32 {
    let digits = decimal_digits(total_lines.max(1));
    let extra_digits = digits.saturating_sub(4) as f32;
    ((BASE_GUTTER_WIDTH_PX + extra_digits * 9.0) * zoom).round()
}

pub(super) fn shape_plain_line(
    text: &str,
    font_size: f32,
    window: &Window,
    color: Hsla,
) -> ShapedLine {
    let run = TextRun {
        len: text.len(),
        font: mono_font(),
        color,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    let runs: &[TextRun] = if text.is_empty() {
        &[]
    } else {
        std::slice::from_ref(&run)
    };
    window.text_system().shape_line(
        SharedString::from(text.to_owned()),
        px(font_size),
        runs,
        None,
    )
}

#[inline]
pub(super) fn raw_scope_color_rgba(scope: HighlightScope, palette: &SyntaxPalette) -> ColorRgba {
    match scope {
        HighlightScope::Keyword => palette.keyword,
        HighlightScope::String => palette.string,
        HighlightScope::Type => palette.type_name,
        HighlightScope::Function => palette.function,
        HighlightScope::Comment => palette.comment,
        HighlightScope::Number => palette.number,
        HighlightScope::Operator => palette.operator,
        HighlightScope::Property => palette.property,
        HighlightScope::Constant => palette.constant,
        HighlightScope::Punctuation => palette.punctuation,
        HighlightScope::Variable => palette.variable,
        HighlightScope::Attribute => palette.attribute,
        HighlightScope::Heading | HighlightScope::Strong => palette.keyword_storage,
        HighlightScope::Emphasis | HighlightScope::Link => palette.type_name,
        HighlightScope::Code => palette.string,
    }
}

#[inline]
pub(super) fn scope_color_rgba(
    scope: HighlightScope,
    palette: &SyntaxPalette,
    editor_bg: ColorRgba,
    active_line_bg: ColorRgba,
) -> ColorRgba {
    let raw = raw_scope_color_rgba(scope, palette);
    let eff_active_bg = composite_rgba_over(active_line_bg, editor_bg);
    ensure_wcag_contrast(raw, editor_bg, MIN_EDITOR_TOKEN_CONTRAST)
        .ensure_min_contrast(eff_active_bg, MIN_EDITOR_TOKEN_CONTRAST)
}

#[inline]
fn color_run_to_gpui(cr: ColorTextRun, font: &gpui::Font) -> TextRun {
    TextRun {
        len: cr.len,
        font: font.clone(),
        color: hsla_color(cr.fg),
        background_color: None,
        underline: cr.underline_fg.map(|u| UnderlineStyle {
            thickness: px(1.5),
            color: Some(hsla_color(u)),
            wavy: false,
        }),
        strikethrough: None,
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_visual_line_runs(
    vis_text: &str,
    tab_map: &VisualTabMap,
    line_byte_start: usize,
    raw_line_len: usize,
    spans: &[HighlightSpan],
    marked_range: Option<&Range<usize>>,
    palette: &SyntaxPalette,
    default_fg: ColorRgba,
    underline_color: ColorRgba,
    editor_bg: ColorRgba,
    active_line_bg: ColorRgba,
) -> (Vec<TextRun>, Vec<ColorTextRun>) {
    if vis_text.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let line_byte_end = line_byte_start + raw_line_len;
    let font = mono_font();
    let eff_active_bg = composite_rgba_over(active_line_bg, editor_bg);
    let base_default_fg = ensure_wcag_contrast(default_fg, editor_bg, MIN_EDITOR_TOKEN_CONTRAST)
        .ensure_min_contrast(eff_active_bg, MIN_EDITOR_TOKEN_CONTRAST);
    let base_underline_fg =
        ensure_wcag_contrast(underline_color, editor_bg, MIN_EDITOR_TOKEN_CONTRAST);

    let mut cuts = vec![0usize, vis_text.len()];
    for sp in spans {
        if sp.byte_range.end <= line_byte_start || sp.byte_range.start >= line_byte_end {
            continue;
        }
        let raw_s = sp.byte_range.start.saturating_sub(line_byte_start);
        let raw_e = (sp.byte_range.end - line_byte_start).min(raw_line_len);
        let vs = tab_map.raw_to_visual(raw_s);
        let ve = tab_map.raw_to_visual(raw_e);
        if vis_text.is_char_boundary(vs) {
            cuts.push(vs);
        }
        if vis_text.is_char_boundary(ve) {
            cuts.push(ve);
        }
    }
    if let Some(m) = marked_range
        && m.end > line_byte_start
        && m.start < line_byte_end
    {
        let raw_s = m.start.saturating_sub(line_byte_start);
        let raw_e = (m.end - line_byte_start).min(raw_line_len);
        let vs = tab_map.raw_to_visual(raw_s);
        let ve = tab_map.raw_to_visual(raw_e);
        if vis_text.is_char_boundary(vs) {
            cuts.push(vs);
        }
        if vis_text.is_char_boundary(ve) {
            cuts.push(ve);
        }
    }
    cuts.sort_unstable();
    cuts.dedup();

    let mut runs = Vec::with_capacity(cuts.len());
    let mut color_runs = Vec::with_capacity(cuts.len());
    let mut span_cursor = 0usize;
    for pair in cuts.windows(2) {
        let seg_s = pair[0];
        let seg_e = pair[1];
        if seg_s >= seg_e {
            continue;
        }
        let raw_s = tab_map.visual_to_raw(seg_s);
        let abs_s = line_byte_start + raw_s;
        while span_cursor < spans.len() && spans[span_cursor].byte_range.end <= abs_s {
            span_cursor += 1;
        }
        let fg = spans
            .get(span_cursor)
            .filter(|sp| sp.byte_range.start <= abs_s && sp.byte_range.end > abs_s)
            .map(|sp| scope_color_rgba(sp.scope, palette, editor_bg, active_line_bg))
            .unwrap_or(base_default_fg);

        let is_marked = marked_range.is_some_and(|m| m.start <= abs_s && m.end > abs_s);
        let cr = ColorTextRun {
            len: seg_e - seg_s,
            fg,
            underline_fg: is_marked.then_some(base_underline_fg),
        };
        runs.push(color_run_to_gpui(cr, &font));
        color_runs.push(cr);
    }
    (runs, color_runs)
}

/// Slices a line's `TextRun` list to cover visual byte sub-range `sub_range` (for word wrap).
pub(super) fn slice_text_runs(runs: &[TextRun], sub_range: &Range<usize>) -> Vec<TextRun> {
    if sub_range.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(runs.len().min(16));
    let mut offset = 0usize;
    for run in runs {
        let run_end = offset + run.len;
        if run_end > sub_range.start && offset < sub_range.end {
            let s = offset.max(sub_range.start);
            let e = run_end.min(sub_range.end);
            if e > s {
                let mut cloned = run.clone();
                cloned.len = e - s;
                out.push(cloned);
            }
        }
        offset = run_end;
        if offset >= sub_range.end {
            break;
        }
    }
    out
}

/// Slices `ColorTextRun`s to cover `sub_range` and boosts foreground contrast to `>= min_ratio`
/// over any overlapping selection (`#264F78` / `#ADD6FF`), occurrence, or find-match background bands.
pub(super) fn build_contrast_boosted_slice_runs(
    sub_text: &str,
    color_runs: &[ColorTextRun],
    sub_range: &Range<usize>,
    bg_bands_local: &[(Range<usize>, ColorRgba)],
    base_bg: ColorRgba,
    min_ratio: f64,
) -> Vec<TextRun> {
    let slice_len = sub_text.len();
    if slice_len == 0 || sub_range.is_empty() {
        return Vec::new();
    }

    let mut local_runs: Vec<ColorTextRun> = Vec::with_capacity(color_runs.len().min(16));
    let mut offset = 0usize;
    for cr in color_runs {
        let end = offset + cr.len;
        if end > sub_range.start && offset < sub_range.end {
            let s = offset.max(sub_range.start);
            let e = end.min(sub_range.end);
            if e > s {
                local_runs.push(ColorTextRun {
                    len: e - s,
                    fg: cr.fg,
                    underline_fg: cr.underline_fg,
                });
            }
        }
        offset = end;
        if offset >= sub_range.end {
            break;
        }
    }
    if local_runs.is_empty() {
        return Vec::new();
    }

    let mut cuts = Vec::with_capacity(local_runs.len() + bg_bands_local.len() * 2 + 2);
    cuts.push(0);
    cuts.push(slice_len);
    let mut pos = 0usize;
    for lr in &local_runs {
        pos = (pos + lr.len).min(slice_len);
        cuts.push(clamp_char_boundary(sub_text, pos));
    }
    for (br, _) in bg_bands_local {
        cuts.push(clamp_char_boundary(sub_text, br.start.min(slice_len)));
        cuts.push(clamp_char_boundary(sub_text, br.end.min(slice_len)));
    }
    cuts.sort_unstable();
    cuts.dedup();

    let font = mono_font();
    let mut out_crs: Vec<ColorTextRun> = Vec::with_capacity(cuts.len());
    let mut run_idx = 0usize;
    let mut run_start = 0usize;

    for pair in cuts.windows(2) {
        let s = pair[0];
        let e = pair[1];
        if s >= e {
            continue;
        }
        while run_idx + 1 < local_runs.len() && run_start + local_runs[run_idx].len <= s {
            run_start += local_runs[run_idx].len;
            run_idx += 1;
        }
        let base_cr = local_runs[run_idx];

        let mut eff_bg = ColorRgba::from_rgb(base_bg.to_rgb_u32());
        for (br, band_col) in bg_bands_local {
            let bs = clamp_char_boundary(sub_text, br.start.min(slice_len));
            let be = clamp_char_boundary(sub_text, br.end.min(slice_len));
            if bs <= s && be > s {
                eff_bg = composite_rgba_over(*band_col, eff_bg);
            }
        }

        let boosted_fg = ensure_wcag_contrast(base_cr.fg, eff_bg, min_ratio);
        let boosted_ul = base_cr
            .underline_fg
            .map(|u| ensure_wcag_contrast(u, eff_bg, min_ratio));

        if let Some(last) = out_crs.last_mut()
            && last.fg == boosted_fg
            && last.underline_fg == boosted_ul
        {
            last.len += e - s;
        } else {
            out_crs.push(ColorTextRun {
                len: e - s,
                fg: boosted_fg,
                underline_fg: boosted_ul,
            });
        }
    }

    out_crs
        .into_iter()
        .map(|cr| color_run_to_gpui(cr, &font))
        .collect()
}

/// Splits `vis_text` into visual byte sub-ranges that fit within `wrap_width_px` using `shaped`.
pub(super) fn compute_wrap_segments(
    vis_text: &str,
    shaped: &ShapedLine,
    wrap_width_px: f32,
) -> Vec<Range<usize>> {
    if vis_text.is_empty() || wrap_width_px <= 32.0 || f32::from(shaped.width) <= wrap_width_px {
        return std::iter::once(0..vis_text.len()).collect();
    }
    let mut segments = Vec::new();
    let mut seg_start = 0usize;
    let total = vis_text.len();

    while seg_start < total {
        let start_x = f32::from(shaped.x_for_index(seg_start));
        let target_x = px(start_x + wrap_width_px);
        if target_x >= shaped.width {
            segments.push(seg_start..total);
            break;
        }
        let raw_break = shaped
            .index_for_x(target_x)
            .unwrap_or(total)
            .clamp(seg_start, total);
        let mut break_at = clamp_char_boundary(vis_text, raw_break);
        if break_at <= seg_start {
            break_at = vis_text[seg_start..]
                .chars()
                .next()
                .map(|c| seg_start + c.len_utf8())
                .unwrap_or(total);
        } else if break_at < total {
            // Prefer breaking right after a whitespace boundary within the segment
            if let Some(ws_rel) = vis_text[seg_start..break_at].rfind(|c: char| c.is_whitespace()) {
                let candidate = seg_start + ws_rel + 1;
                if candidate > seg_start && vis_text.is_char_boundary(candidate) {
                    break_at = candidate;
                }
            }
        }
        segments.push(seg_start..break_at);
        seg_start = break_at;
    }
    if segments.is_empty() {
        segments.push(0..total);
    }
    segments
}

#[inline]
fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Computes VS Code-style word / selection occurrence highlight ranges on visible lines only.
pub(super) fn compute_visible_occurrence_highlights(
    buf: &TextBuffer,
    primary_sel: &Range<usize>,
    caret_byte: usize,
    start_line: usize,
    end_line: usize,
) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let (needle, whole_word, exclude_range) = if !primary_sel.is_empty() {
        let len = primary_sel.end.saturating_sub(primary_sel.start);
        if len == 0 || len > 128 {
            return out;
        }
        let s = primary_sel.start.min(buf.len_bytes());
        let e = primary_sel.end.min(buf.len_bytes());
        if s >= e {
            return out;
        }
        let text = buf.slice_bytes(s..e);
        if text.contains('\n') || text.contains('\r') || text.trim().is_empty() {
            return out;
        }
        (text, false, Some(s..e))
    } else {
        let (ln, _) = buf.byte_to_line_col(caret_byte);
        let Some(lr) = buf.line_byte_range(ln) else {
            return out;
        };
        let Some(line_txt) = buf.line_text(ln) else {
            return out;
        };
        let bytes = line_txt.as_bytes();
        let rel = caret_byte.saturating_sub(lr.start).min(bytes.len());
        let anchor = if rel < bytes.len() && is_ident_byte(bytes[rel]) {
            rel
        } else if rel > 0 && is_ident_byte(bytes[rel - 1]) {
            rel - 1
        } else {
            return out;
        };
        let mut ws = anchor;
        while ws > 0 && is_ident_byte(bytes[ws - 1]) {
            ws -= 1;
        }
        let mut we = anchor + 1;
        while we < bytes.len() && is_ident_byte(bytes[we]) {
            we += 1;
        }
        let wlen = we.saturating_sub(ws);
        if wlen == 0 || !(bytes[ws].is_ascii_alphabetic() || (bytes[ws] == b'_' && wlen >= 2)) {
            return out;
        }
        (line_txt[ws..we].to_owned(), true, None)
    };

    let nlen = needle.len();
    if nlen == 0 {
        return out;
    }

    for ln in start_line..end_line {
        let Some(lr) = buf.line_byte_range(ln) else {
            continue;
        };
        let Some(line_txt) = buf.line_text(ln) else {
            continue;
        };
        let hay = line_txt.as_bytes();
        if hay.len() < nlen {
            continue;
        }
        let mut pos = 0;
        while pos + nlen <= hay.len() {
            if let Some(rel_idx) = line_txt[pos..].find(&needle) {
                let s = pos + rel_idx;
                let e = s + nlen;
                let boundary_ok = !whole_word
                    || ((s == 0 || !is_ident_byte(hay[s - 1]))
                        && (e == hay.len() || !is_ident_byte(hay[e])));
                if boundary_ok {
                    let abs = (lr.start + s)..(lr.start + e);
                    if exclude_range.as_ref() != Some(&abs) {
                        out.push(abs);
                    }
                    pos = e;
                } else {
                    pos = line_txt[s..]
                        .chars()
                        .next()
                        .map(|c| s + c.len_utf8())
                        .unwrap_or(hay.len());
                }
            } else {
                break;
            }
        }
    }
    if exclude_range.is_none() && out.len() < 2 {
        out.clear();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use aexus_design::ThemeTokens;

    #[test]
    fn all_syntax_tokens_and_blue_keywords_meet_4_5_contrast_on_editor_and_selection_bgs() {
        let scopes = [
            HighlightScope::Keyword,
            HighlightScope::String,
            HighlightScope::Type,
            HighlightScope::Function,
            HighlightScope::Comment,
            HighlightScope::Number,
            HighlightScope::Operator,
            HighlightScope::Property,
            HighlightScope::Constant,
            HighlightScope::Punctuation,
            HighlightScope::Variable,
            HighlightScope::Attribute,
            HighlightScope::Heading,
            HighlightScope::Strong,
            HighlightScope::Emphasis,
            HighlightScope::Link,
            HighlightScope::Code,
        ];

        for theme in [ThemeTokens::dark(), ThemeTokens::light()] {
            let sel_bg = composite_rgba_over(theme.selection_bg, theme.editor_bg);
            let active_bg = composite_rgba_over(theme.active_line_bg, theme.editor_bg);
            for scope in scopes {
                let base_fg =
                    scope_color_rgba(scope, &theme.syntax, theme.editor_bg, theme.active_line_bg);
                assert!(
                    base_fg.contrast_ratio(theme.editor_bg) >= 4.5,
                    "{scope:?} failed contrast on editor_bg in {:?}",
                    theme.appearance
                );
                assert!(
                    base_fg.contrast_ratio(active_bg) >= 4.5,
                    "{scope:?} failed contrast on active_line_bg in {:?}",
                    theme.appearance
                );
                let sel_fg = ensure_wcag_contrast(base_fg, sel_bg, 4.6);
                assert!(
                    sel_fg.contrast_ratio(sel_bg) >= 4.5,
                    "{scope:?} failed contrast on selection_bg ({}) in {:?}",
                    sel_bg.to_hex(),
                    theme.appearance
                );
            }
            // Explicitly check `keyword_storage` (`#569CD6` / `#0000FF`), `constant` (`#4FC1FF` / `#0070C1`),
            // and `property` (`#9CDCFE` / `#001080`) over `selection_bg` (`#264F78` / `#ADD6FF`).
            for blue_tok in [
                theme.syntax.keyword_storage,
                theme.syntax.constant,
                theme.syntax.property,
            ] {
                let boosted = ensure_wcag_contrast(blue_tok, sel_bg, 4.6);
                assert!(
                    boosted.contrast_ratio(sel_bg) >= 4.55,
                    "blue token {} failed contrast on {}",
                    blue_tok.to_hex(),
                    sel_bg.to_hex()
                );
            }
        }
    }
}
