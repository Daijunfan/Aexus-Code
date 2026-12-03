//! 120Hz GPU-painted VT100/TrueColor terminal snapshot renderer, official VS Code
//! `minimumContrastRatio = 4.5` WCAG luminance solver, Retina physical-pixel grid snapper,
//! and 2-generation `ShapedLine` row cache shared by `TerminalCanvasView` and `TerminalGridView`.

use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex};

use aexus_design::{ColorRgba, TerminalAnsiPalette};
use aexus_terminal::vt_actor::{TerminalCursorShape, TerminalSearchMatch};
use aexus_terminal::{TerminalCellSnapshot, TerminalColor, TerminalRenderSnapshot};
use gpui::{
    App, Bounds, Font, FontStyle, FontWeight, Hsla, Pixels, Point, Rgba, ShapedLine, SharedString,
    Size, StrikethroughStyle, TextRun, UnderlineStyle, Window, fill, point, px, rgb, size,
};

use super::protocol::{CellSelection, compute_scrollback_thumb};
use crate::theme::{hsla_color, mono_font, rgba_color};

pub(super) const FALLBACK_CELL_CHAR_WIDTH_PX: f32 = 7.5;
/// Official VS Code `terminal.integrated.minimumContrastRatio` default (`4.5:1` WCAG AA).
pub const MIN_TERMINAL_CONTRAST_RATIO: f32 = 4.5;
///Readable `SGR 2` (`dim`) blend weight toward the cell background before WCAG contrast floor,
/// matching VS Code `descriptionForeground` (`#9D9D9D` on `#1F1F1F`) without washing out glyphs.
const DIM_FOREGROUND_WEIGHT: f32 = 0.76;
const MAX_SHAPED_ROW_CACHE_GEN: usize = 1024;

/// Snaps a logical-pixel coordinate `v` to the display's physical pixel grid (`(v * scale).round() / scale`).
#[inline]
pub(super) fn snap_px(v: f32, scale: f32) -> f32 {
    let s = if scale.is_finite() && scale >= 1.0 {
        scale
    } else {
        1.0
    };
    (v * s).round() / s
}

/// Snaps a terminal row line height (logical px) to an exact integer number of physical pixels.
#[inline]
pub(super) fn snap_line_height_px(raw_line_h_px: f32, scale: f32) -> f32 {
    let s = if scale.is_finite() && scale >= 1.0 {
        scale
    } else {
        1.0
    };
    let clamped = raw_line_h_px.max(10.0);
    (clamped * s).round().max(s) / s
}

#[inline]
fn snap_stroke_px(logical_px: f32, scale: f32) -> f32 {
    let s = if scale.is_finite() && scale >= 1.0 {
        scale
    } else {
        1.0
    };
    (logical_px * s).round().max(1.0) / s
}

#[inline]
fn srgb_channel_to_linear(channel: f32) -> f32 {
    let v = channel.clamp(0.0, 1.0);
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

/// Computes WCAG 2.1 relative luminance (`0.0..=1.0`) for an opaque sRGB [`Rgba`] color.
#[inline]
pub fn relative_luminance_rgba(c: Rgba) -> f32 {
    0.2126 * srgb_channel_to_linear(c.r)
        + 0.7152 * srgb_channel_to_linear(c.g)
        + 0.0722 * srgb_channel_to_linear(c.b)
}

#[inline]
fn contrast_ratio_luminance(l1: f32, l2: f32) -> f32 {
    let (hi, lo) = if l1 >= l2 { (l1, l2) } else { (l2, l1) };
    (hi + 0.05) / (lo + 0.05)
}

/// Computes the WCAG 2.1 contrast ratio (`1.0..=21.0`) of foreground `fg` composited over `bg`.
#[inline]
pub fn contrast_ratio_hsla(fg: Hsla, bg: Hsla) -> f32 {
    let bg_raw = bg.to_rgb();
    let bg_opaque = Rgba {
        r: bg_raw.r,
        g: bg_raw.g,
        b: bg_raw.b,
        a: 1.0,
    };
    let fg_composited = bg_opaque.blend(fg.to_rgb());
    contrast_ratio_luminance(
        relative_luminance_rgba(fg_composited),
        relative_luminance_rgba(bg_opaque),
    )
}

/// Enforces `contrast_ratio >= min_ratio` (`4.5` in VS Code) for `fg` against effective cell `bg`
/// by solving monotonic HSL lightness `l` while preserving hue & saturation, nudging harsh VGA
/// `240deg` navy blues into crisp VS Code Modern azure on dark surfaces.
pub fn ensure_min_contrast_hsla(fg: Hsla, bg: Hsla, min_ratio: f32) -> Hsla {
    let target = min_ratio.clamp(1.0, 21.0);
    let bg_raw = bg.to_rgb();
    let bg_opaque = Rgba {
        r: bg_raw.r,
        g: bg_raw.g,
        b: bg_raw.b,
        a: 1.0,
    };
    let eff_fg_rgb = if fg.a < 0.999 {
        bg_opaque.blend(fg.to_rgb())
    } else {
        let raw = fg.to_rgb();
        Rgba {
            r: raw.r,
            g: raw.g,
            b: raw.b,
            a: 1.0,
        }
    };
    let bg_lum = relative_luminance_rgba(bg_opaque);
    let fg_lum = relative_luminance_rgba(eff_fg_rgb);
    let eff_fg: Hsla = eff_fg_rgb.into();
    if contrast_ratio_luminance(fg_lum, bg_lum) >= target {
        return Hsla { a: 1.0, ..eff_fg };
    }

    // Pure VGA/xterm-256 deep blues (228°..252°, e.g. #000087..#0000FF) turn purple-lavender when
    // lightened at H=240°. Steer them gently toward VS Code Dark Modern azure (~212°, #4DAAFC).
    let mut h = eff_fg.h;
    let s = eff_fg.s;
    if bg_lum < 0.25 && s > 0.45 && (228.0 / 360.0..=252.0 / 360.0).contains(&h) {
        let vscode_azure_h = 212.0 / 360.0;
        h = vscode_azure_h + (h - vscode_azure_h) * 0.35;
    }

    let lum_at = |l: f32| -> (Hsla, f32) {
        let cand = Hsla {
            h,
            s,
            l: l.clamp(0.0, 1.0),
            a: 1.0,
        };
        (cand, relative_luminance_rgba(cand.to_rgb()))
    };

    let search_lighten = |start_l: f32| -> Option<Hsla> {
        if contrast_ratio_luminance(1.0, bg_lum) < target {
            return None;
        }
        let mut lo = start_l.clamp(0.0, 1.0);
        let mut hi = 1.0_f32;
        for _ in 0..12 {
            let mid = 0.5 * (lo + hi);
            let (_, l_mid) = lum_at(mid);
            if contrast_ratio_luminance(l_mid, bg_lum) >= target {
                hi = mid;
            } else {
                lo = mid;
            }
        }
        Some(lum_at(hi).0)
    };

    let search_darken = |start_l: f32| -> Option<Hsla> {
        if contrast_ratio_luminance(0.0, bg_lum) < target {
            return None;
        }
        let mut lo = 0.0_f32;
        let mut hi = start_l.clamp(0.0, 1.0);
        for _ in 0..12 {
            let mid = 0.5 * (lo + hi);
            let (_, l_mid) = lum_at(mid);
            if contrast_ratio_luminance(l_mid, bg_lum) >= target {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        Some(lum_at(lo).0)
    };

    let base_l = lum_at(eff_fg.l).0.l;
    if bg_lum <= 0.5 {
        if let Some(lightened) = search_lighten(base_l) {
            return lightened;
        }
        if let Some(darkened) = search_darken(base_l) {
            return darkened;
        }
    } else {
        if let Some(darkened) = search_darken(base_l) {
            return darkened;
        }
        if let Some(lightened) = search_lighten(base_l) {
            return lightened;
        }
    }

    if contrast_ratio_luminance(1.0, bg_lum) >= contrast_ratio_luminance(0.0, bg_lum) {
        Hsla::white()
    } else {
        Hsla::black()
    }
}

/// Matches official VS Code (`xterm.js`) contrast exemptions: Unicode block elements (`U+2580..U+259F`)
/// and Powerline separator glyphs (`U+E0B0..U+E0D4`) preserve exact artist/statusline colors unless selected.
#[inline]
fn should_enforce_cell_contrast(
    ch: char,
    underline: bool,
    strikethrough: bool,
    is_selected: bool,
) -> bool {
    if matches!(ch, ' ' | '\0') && !underline && !strikethrough {
        return false;
    }
    if !is_selected && matches!(ch, '\u{2580}'..='\u{259F}' | '\u{E0B0}'..='\u{E0D4}') {
        return false;
    }
    true
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct ShapedRowKey {
    content_hash: u64,
    font_bits: u32,
    cell_w_bits: u32,
    scale_bits: u32,
    palette_hash: u64,
    is_dark: bool,
}

#[derive(Clone)]
struct ShapedSegment {
    x_offset_px: f32,
    line: ShapedLine,
}

/// Bounded 2-generation GPUI `ShapedLine` row cache and monospace cell-width cache.
pub struct TerminalPaintCaches {
    shaped_rows_cur: HashMap<ShapedRowKey, Arc<[ShapedSegment]>>,
    shaped_rows_prev: HashMap<ShapedRowKey, Arc<[ShapedSegment]>>,
    mono_widths: HashMap<u32, f32>,
}

impl Default for TerminalPaintCaches {
    fn default() -> Self {
        Self {
            shaped_rows_cur: HashMap::with_capacity(256),
            shaped_rows_prev: HashMap::new(),
            mono_widths: HashMap::with_capacity(8),
        }
    }
}

impl TerminalPaintCaches {
    fn get_row(&mut self, key: &ShapedRowKey) -> Option<Arc<[ShapedSegment]>> {
        if let Some(hit) = self.shaped_rows_cur.get(key) {
            return Some(Arc::clone(hit));
        }
        if let Some(hit) = self.shaped_rows_prev.get(key).cloned() {
            if self.shaped_rows_cur.len() >= MAX_SHAPED_ROW_CACHE_GEN {
                self.shaped_rows_prev = std::mem::take(&mut self.shaped_rows_cur);
            }
            self.shaped_rows_cur.insert(*key, Arc::clone(&hit));
            return Some(hit);
        }
        None
    }

    fn insert_row(&mut self, key: ShapedRowKey, val: Arc<[ShapedSegment]>) {
        if self.shaped_rows_cur.len() >= MAX_SHAPED_ROW_CACHE_GEN {
            self.shaped_rows_prev = std::mem::take(&mut self.shaped_rows_cur);
        }
        self.shaped_rows_cur.insert(key, val);
    }
}

/// Measures and caches the monospace advance width for `"M"` at `font_size_px`.
pub fn measure_mono_cell_width(
    window: &mut Window,
    font_size_px: f32,
    caches: &Arc<Mutex<TerminalPaintCaches>>,
) -> f32 {
    let bits = font_size_px.to_bits();
    if let Ok(g) = caches.lock()
        && let Some(&w) = g.mono_widths.get(&bits)
    {
        return w;
    }
    let run = TextRun {
        len: 1,
        font: mono_font(),
        color: Hsla::white(),
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    let w: f32 = window
        .text_system()
        .shape_line(SharedString::from("M"), px(font_size_px), &[run], None)
        .width
        .into();
    let valid = if w.is_finite() && w > 2.0 {
        w
    } else {
        FALLBACK_CELL_CHAR_WIDTH_PX
    };
    if let Ok(mut g) = caches.lock() {
        g.mono_widths.insert(bits, valid);
    }
    valid
}

#[derive(Clone, Copy, PartialEq)]
struct RunStyleKey {
    fg: Hsla,
    bold: bool,
    italic: bool,
    underline: bool,
    strikethrough: bool,
}

fn resolve_terminal_color_opaque(
    color: TerminalColor,
    palette: &TerminalAnsiPalette,
    is_fg: bool,
    bold: bool,
) -> Hsla {
    let dfg = [palette.foreground.r(), palette.foreground.g(), palette.foreground.b()];
    let dbg = [palette.background.r(), palette.background.g(), palette.background.b()];
    let ansi16 = palette.as_ansi16();
    match color {
        TerminalColor::DefaultFg => hsla_color(palette.foreground),
        TerminalColor::DefaultBg => hsla_color(palette.background),
        TerminalColor::Indexed(idx) if idx < 16 => {
            let promoted = if is_fg && bold && idx < 8 { idx + 8 } else { idx };
            hsla_color(ansi16[promoted as usize])
        }
        other => {
            let [r, g, b] = other.to_rgb(dfg, dbg);
            rgb(((r as u32) << 16) | ((g as u32) << 8) | (b as u32)).into()
        }
    }
}

fn resolve_contrasted_cell_fg(
    cell: &TerminalCellSnapshot,
    palette: &TerminalAnsiPalette,
    default_bg_rgba: Rgba,
    selected_bg: Option<Hsla>,
    find_bg: Option<Hsla>,
) -> Hsla {
    let is_selected = selected_bg.is_some();
    let base_bg_hsla = if let Some(sel) = selected_bg {
        sel
    } else if cell.inverse() {
        resolve_terminal_color_opaque(cell.fg, palette, false, false)
    } else if cell.bg != TerminalColor::DefaultBg {
        resolve_terminal_color_opaque(cell.bg, palette, false, false)
    } else {
        default_bg_rgba.into()
    };

    let mut eff_bg_rgba = default_bg_rgba.blend(base_bg_hsla.to_rgb());
    if let Some(fbg) = find_bg {
        eff_bg_rgba = eff_bg_rgba.blend(fbg.to_rgb());
    }
    let eff_bg_hsla: Hsla = eff_bg_rgba.into();

    let raw_fg = if cell.inverse() {
        resolve_terminal_color_opaque(cell.bg, palette, false, false)
    } else {
        resolve_terminal_color_opaque(cell.fg, palette, true, cell.bold())
    };

    let fg_hsla = if cell.dim() {
        let fg_rgb = raw_fg.to_rgb();
        let inv_w = 1.0 - DIM_FOREGROUND_WEIGHT;
        Rgba {
            r: eff_bg_rgba.r * inv_w + fg_rgb.r * DIM_FOREGROUND_WEIGHT,
            g: eff_bg_rgba.g * inv_w + fg_rgb.g * DIM_FOREGROUND_WEIGHT,
            b: eff_bg_rgba.b * inv_w + fg_rgb.b * DIM_FOREGROUND_WEIGHT,
            a: 1.0,
        }
        .into()
    } else {
        raw_fg
    };

    if should_enforce_cell_contrast(cell.ch, cell.underline(), cell.strikethrough(), is_selected) {
        ensure_min_contrast_hsla(fg_hsla, eff_bg_hsla, MIN_TERMINAL_CONTRAST_RATIO)
    } else {
        fg_hsla
    }
}

fn make_text_run(base: &Font, s: RunStyleKey, len: usize, one_px: Pixels) -> TextRun {
    let mut font = base.clone();
    if s.bold {
        font.weight = FontWeight::BOLD;
    }
    if s.italic {
        font.style = FontStyle::Italic;
    }
    TextRun {
        len,
        font,
        color: s.fg,
        background_color: None,
        underline: s.underline.then(|| UnderlineStyle {
            thickness: one_px,
            color: Some(s.fg),
            wavy: false,
        }),
        strikethrough: s.strikethrough.then(|| StrikethroughStyle {
            thickness: one_px,
            color: Some(s.fg),
        }),
    }
}

/// Parameters for [`paint_terminal_snapshot`].
pub struct TerminalPaintParams<'a> {
    pub bounds: Bounds<Pixels>,
    pub cell_w: f32,
    pub cell_font_px: f32,
    pub cell_line_h_px: f32,
    pub snap: &'a TerminalRenderSnapshot,
    pub palette: TerminalAnsiPalette,
    pub cursor_visible_override: bool,
    pub cursor_has_focus: bool,
    pub cursor_blink_visible: bool,
    pub selection: Option<CellSelection>,
    pub find_highlights: Option<(&'a [TerminalSearchMatch], Option<usize>)>,
    pub link_underline: Option<(usize, usize, usize)>,
    pub ime_marked: Option<&'a str>,
    pub accent_hsla: Hsla,
    pub is_dark: bool,
    pub zoom: f32,
    pub is_dragging_scrollbar: bool,
}

#[derive(Clone, Copy)]
struct RowOverlayCtx<'a> {
    abs_line: isize,
    selection: Option<CellSelection>,
    sel_bg: Hsla,
    find_highlights: Option<(&'a [TerminalSearchMatch], Option<usize>)>,
    find_match_bg: Hsla,
    find_active_bg: Hsla,
}

impl RowOverlayCtx<'_> {
    #[inline]
    fn selected_bg_at(&self, col_idx: usize) -> Option<Hsla> {
        self.selection
            .filter(|s| s.contains_inclusive(self.abs_line, col_idx))
            .map(|_| self.sel_bg)
    }

    #[inline]
    fn find_bg_at(&self, col_idx: usize) -> Option<Hsla> {
        let (matches, active_idx) = self.find_highlights?;
        let mut matched: Option<Hsla> = None;
        for (idx, m) in matches.iter().enumerate() {
            if m.grid_line as isize == self.abs_line
                && col_idx >= m.start_col
                && col_idx <= m.end_col_inclusive
            {
                if active_idx == Some(idx) {
                    return Some(self.find_active_bg);
                }
                matched = Some(self.find_match_bg);
            }
        }
        matched
    }
}

/// GPU-paints a `TerminalRenderSnapshot` into `p.bounds` using merged bg quads, 2-gen shaped row
/// caching, WCAG 4.5:1 contrast guarantee, Retina pixel-grid snapping, scrollbar, IME, and cursor.
pub fn paint_terminal_snapshot(
    p: TerminalPaintParams<'_>,
    caches: &Arc<Mutex<TerminalPaintCaches>>,
    window: &mut Window,
    cx: &mut App,
) {
    let scale = window.scale_factor().max(1.0);
    let origin_x_f = snap_px(f32::from(p.bounds.origin.x), scale);
    let origin_y_f = snap_px(f32::from(p.bounds.origin.y), scale);
    let line_h = snap_line_height_px(p.cell_line_h_px, scale);
    let one_px = px(snap_stroke_px(1.0, scale));
    let link_stroke_f = snap_stroke_px(1.5, scale);
    let two_px_f = snap_stroke_px(2.0, scale);

    let base_font = mono_font();
    let default_bg: Rgba = rgba_color(p.palette.background);
    let sel_bg: Hsla = if p.is_dark {
        rgb(0x264F78).into()
    } else {
        rgb(0xADD6FF).into()
    };
    let find_match_bg = hsla_color(ColorRgba::from_rgba(
        234,
        92,
        0,
        if p.is_dark { 96 } else { 72 },
    ));
    let find_active_bg = hsla_color(if p.is_dark {
        ColorRgba::from_rgba(245, 158, 11, 178)
    } else {
        ColorRgba::from_rgba(234, 92, 0, 152)
    });

    window.paint_quad(fill(p.bounds, default_bg));

    let max_h: f32 = p.bounds.size.height.into();
    let visible_rows = ((max_h / line_h).floor() as usize).max(1);
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    p.palette.foreground.hash(&mut hasher);
    p.palette.background.hash(&mut hasher);
    p.palette.as_ansi16().hash(&mut hasher);
    let palette_hash = hasher.finish();
    let display_offset_i = p.snap.display_offset as isize;
    let mut cache_guard = caches.lock().ok();

    for (row_idx, row_snap) in p.snap.rows_data.iter().take(visible_rows).enumerate() {
        let y_f = snap_px(origin_y_f + row_idx as f32 * line_h, scale);
        let y_next_f = snap_px(origin_y_f + (row_idx + 1) as f32 * line_h, scale);
        let row_h_f = (y_next_f - y_f).max(line_h);
        let y = px(y_f);
        let abs_line = row_idx as isize - display_offset_i;

        // Pass 1: Horizontally merged background & selection quads (snapped to Retina pixel grid)
        let mut bg_run: Option<(usize, usize, Hsla)> = None;
        for (col_idx, cell) in row_snap.cells.iter().enumerate() {
            if cell.wide_spacer() {
                continue;
            }
            let span = if cell.wide() { 2 } else { 1 };
            let cell_bg = if p.selection.is_some_and(|s| s.contains_inclusive(abs_line, col_idx)) {
                Some(sel_bg)
            } else if cell.inverse() {
                Some(resolve_terminal_color_opaque(cell.fg, &p.palette, false, false))
            } else if cell.bg != TerminalColor::DefaultBg {
                Some(resolve_terminal_color_opaque(cell.bg, &p.palette, false, false))
            } else {
                None
            };
            match (bg_run, cell_bg) {
                (Some((s, e, c)), Some(nc)) if e == col_idx && c == nc => {
                    bg_run = Some((s, col_idx + span, c));
                }
                (Some((s, e, c)), next) => {
                    paint_cell_span_bg(window, origin_x_f, y, s, e, p.cell_w, row_h_f, scale, c);
                    bg_run = next.map(|nc| (col_idx, col_idx + span, nc));
                }
                (None, Some(nc)) => bg_run = Some((col_idx, col_idx + span, nc)),
                (None, None) => {}
            }
        }
        if let Some((s, e, c)) = bg_run {
            paint_cell_span_bg(window, origin_x_f, y, s, e, p.cell_w, row_h_f, scale, c);
        }

        // Pass 1.5: Find match highlights
        let mut row_has_find = false;
        if let Some((matches, active_idx)) = p.find_highlights {
            for (idx, m) in matches.iter().enumerate() {
                if m.grid_line as isize != abs_line {
                    continue;
                }
                row_has_find = true;
                let mx0 = snap_px(origin_x_f + m.start_col as f32 * p.cell_w, scale);
                let mx1 = snap_px(
                    origin_x_f + (m.end_col_inclusive.max(m.start_col) + 1) as f32 * p.cell_w,
                    scale,
                );
                window.paint_quad(fill(
                    Bounds::new(
                        point(px(mx0), y),
                        size(px((mx1 - mx0).max(0.0)), px(row_h_f)),
                    ),
                    if active_idx == Some(idx) {
                        find_active_bg
                    } else {
                        find_match_bg
                    },
                ));
            }
        }

        // Pass 2: Cached zero-drift row shaping with WCAG 4.5:1 contrast & selection-aware bypass
        let mut render_end = row_snap.cells.len();
        while render_end > 0 {
            let c = &row_snap.cells[render_end - 1];
            if (c.ch == ' ' || c.ch == '\0')
                && !c.wide_spacer()
                && !c.underline()
                && !c.strikethrough()
            {
                render_end -= 1;
            } else {
                break;
            }
        }
        if render_end > 0 {
            let row_has_selection = p.selection.is_some_and(|sel| {
                let ((sr, _), (er, _)) = sel.normalized();
                abs_line >= sr && abs_line <= er
            });

            if row_has_selection || row_has_find {
                let overlay = RowOverlayCtx {
                    abs_line,
                    selection: p.selection,
                    sel_bg,
                    find_highlights: p.find_highlights,
                    find_match_bg,
                    find_active_bg,
                };
                let direct_segs = shape_terminal_row(
                    &row_snap.cells[..render_end],
                    &base_font,
                    &p.palette,
                    default_bg,
                    Some(&overlay),
                    p.cell_w,
                    p.cell_font_px,
                    scale,
                    one_px,
                    window,
                );
                for seg in &direct_segs {
                    let sx = snap_px(origin_x_f + seg.x_offset_px, scale);
                    let _ = seg.line.paint(point(px(sx), y), px(line_h), window, cx);
                }
            } else {
                let key = ShapedRowKey {
                    content_hash: row_snap.row_hash,
                    font_bits: p.cell_font_px.to_bits(),
                    cell_w_bits: p.cell_w.to_bits(),
                    scale_bits: scale.to_bits(),
                    palette_hash,
                    is_dark: p.is_dark,
                };
                let segs = if let Some(hit) = cache_guard.as_mut().and_then(|g| g.get_row(&key)) {
                    hit
                } else {
                    let built = shape_terminal_row(
                        &row_snap.cells[..render_end],
                        &base_font,
                        &p.palette,
                        default_bg,
                        None,
                        p.cell_w,
                        p.cell_font_px,
                        scale,
                        one_px,
                        window,
                    );
                    let arc: Arc<[ShapedSegment]> = Arc::from(built);
                    if let Some(ref mut g) = cache_guard {
                        g.insert_row(key, Arc::clone(&arc));
                    }
                    arc
                };
                for seg in segs.iter() {
                    let sx = snap_px(origin_x_f + seg.x_offset_px, scale);
                    let _ = seg.line.paint(point(px(sx), y), px(line_h), window, cx);
                }
            }
        }

        if let Some((lr, sc, ec)) = p.link_underline
            && lr == row_idx
        {
            let lx0 = snap_px(origin_x_f + sc as f32 * p.cell_w, scale);
            let lx1 = snap_px(origin_x_f + (ec.max(sc) + 1) as f32 * p.cell_w, scale);
            let ly = snap_px(y_f + line_h - link_stroke_f, scale);
            let link_col = ensure_min_contrast_hsla(
                p.accent_hsla,
                default_bg.into(),
                MIN_TERMINAL_CONTRAST_RATIO,
            );
            window.paint_quad(fill(
                Bounds::new(
                    point(px(lx0), px(ly)),
                    size(px((lx1 - lx0).max(0.0)), px(link_stroke_f)),
                ),
                link_col,
            ));
        }
    }

    // Pass 3: Scroll shadow & sharp 10px VS Code scrollbar
    if !p.snap.alt_screen && p.snap.display_offset > 0 {
        let alphas: [u32; 4] = if p.is_dark {
            [0x00000048, 0x00000028, 0x00000014, 0x00000008]
        } else {
            [0x00000022, 0x00000014, 0x0000000A, 0x00000004]
        };
        for (i, a) in alphas.iter().enumerate() {
            window.paint_quad(fill(
                Bounds::new(
                    point(px(origin_x_f), px(snap_px(origin_y_f + i as f32, scale))),
                    size(p.bounds.size.width, px(1.0)),
                ),
                gpui::rgba(*a),
            ));
        }
    }
    if !p.snap.alt_screen
        && let Some((top, h)) = compute_scrollback_thumb(
            p.snap.history_size,
            p.snap.rows as usize,
            p.snap.display_offset,
            max_h,
        )
    {
        let sb_col = hsla_color(if p.is_dragging_scrollbar {
            if p.is_dark {
                ColorRgba::from_rgba(191, 191, 191, 102)
            } else {
                ColorRgba::from_rgba(0, 0, 0, 102)
            }
        } else if p.is_dark {
            ColorRgba::from_rgba(121, 121, 121, 102)
        } else {
            ColorRgba::from_rgba(100, 100, 100, 96)
        });
        let sb_w_f = snap_px((10.0 * p.zoom).max(10.0), scale);
        let sb_x_f = snap_px(
            f32::from(p.bounds.origin.x + p.bounds.size.width) - sb_w_f,
            scale,
        );
        let sb_y_f = snap_px(origin_y_f + top, scale);
        let sb_h_f = snap_px(h, scale).max(4.0);
        window.paint_quad(fill(
            Bounds::new(point(px(sb_x_f), px(sb_y_f)), size(px(sb_w_f), px(sb_h_f))),
            sb_col,
        ));
    }

    // Pass 4: CJK IME inline preedit overlay at cursor
    if let Some(marked) = p.ime_marked
        && !marked.is_empty()
        && p.snap.cursor_row < visible_rows
    {
        let cx_f = snap_px(origin_x_f + p.snap.cursor_col as f32 * p.cell_w, scale);
        let cy_f = snap_px(origin_y_f + p.snap.cursor_row as f32 * line_h, scale);
        let ime_fg = ensure_min_contrast_hsla(
            hsla_color(p.palette.foreground),
            default_bg.into(),
            MIN_TERMINAL_CONTRAST_RATIO,
        );
        let ime_ul = ensure_min_contrast_hsla(
            p.accent_hsla,
            default_bg.into(),
            MIN_TERMINAL_CONTRAST_RATIO,
        );
        let run = TextRun {
            len: marked.len(),
            font: base_font,
            color: ime_fg,
            background_color: None,
            underline: Some(UnderlineStyle {
                thickness: px(link_stroke_f),
                color: Some(ime_ul),
                wavy: false,
            }),
            strikethrough: None,
        };
        let shaped = window.text_system().shape_line(
            SharedString::from(marked.to_owned()),
            px(p.cell_font_px),
            &[run],
            None,
        );
        let preedit_w = snap_px(f32::from(shaped.width).max(p.cell_w) + 2.0, scale);
        window.paint_quad(fill(
            Bounds::new(point(px(cx_f), px(cy_f)), size(px(preedit_w), px(line_h))),
            default_bg,
        ));
        let _ = shaped.paint(point(px(cx_f), px(cy_f)), px(line_h), window, cx);
        return;
    }

    // Pass 5: VS Code Cursor (Focused Solid Block/Beam/Underline + contrasted glyph vs Unfocused 1px Hollow Outline)
    if p.cursor_visible_override && p.snap.cursor_visible && p.snap.cursor_row < visible_rows {
        let cur_cell = p
            .snap
            .rows_data
            .get(p.snap.cursor_row)
            .and_then(|r| r.cells.get(p.snap.cursor_col));
        let span = if cur_cell.is_some_and(|c| c.wide()) {
            2
        } else {
            1
        };
        let cx_f = snap_px(origin_x_f + p.snap.cursor_col as f32 * p.cell_w, scale);
        let cx_end_f = snap_px(
            origin_x_f + (p.snap.cursor_col + span) as f32 * p.cell_w,
            scale,
        );
        let cy_f = snap_px(origin_y_f + p.snap.cursor_row as f32 * line_h, scale);
        let cur_w = (cx_end_f - cx_f).max(snap_px(p.cell_w, scale));
        let cx_px = px(cx_f);
        let cy_px = px(cy_f);

        if p.cursor_has_focus && !p.cursor_blink_visible {
            return;
        }
        if p.cursor_has_focus && p.snap.cursor_shape != TerminalCursorShape::HollowBlock {
            let solid = hsla_color(p.palette.cursor.with_alpha(0.92));
            let eff_cursor_bg: Hsla = default_bg.blend(solid.to_rgb()).into();
            match p.snap.cursor_shape {
                TerminalCursorShape::Beam => window.paint_quad(fill(
                    Bounds::new(point(cx_px, cy_px), size(px(two_px_f), px(line_h))),
                    solid,
                )),
                TerminalCursorShape::Underline => {
                    let ul_y = snap_px(cy_f + line_h - two_px_f, scale);
                    window.paint_quad(fill(
                        Bounds::new(point(cx_px, px(ul_y)), size(px(cur_w), px(two_px_f))),
                        solid,
                    ));
                }
                TerminalCursorShape::Block | TerminalCursorShape::HollowBlock => {
                    window.paint_quad(fill(
                        Bounds::new(point(cx_px, cy_px), size(px(cur_w), px(line_h))),
                        solid,
                    ));
                    if let Some(cc) = cur_cell
                        && cc.ch != ' '
                        && cc.ch != '\0'
                    {
                        let s = cc.ch.to_string();
                        let cur_fg = ensure_min_contrast_hsla(
                            hsla_color(p.palette.background),
                            eff_cursor_bg,
                            MIN_TERMINAL_CONTRAST_RATIO,
                        );
                        let style = RunStyleKey {
                            fg: cur_fg,
                            bold: cc.bold(),
                            italic: cc.italic(),
                            underline: false,
                            strikethrough: false,
                        };
                        let shaped = window.text_system().shape_line(
                            SharedString::from(s.clone()),
                            px(p.cell_font_px),
                            &[make_text_run(&base_font, style, s.len(), one_px)],
                            None,
                        );
                        let pad = if cc.ch.is_ascii() && !cc.wide() {
                            0.0
                        } else {
                            ((cur_w - f32::from(shaped.width)) * 0.5).max(0.0)
                        };
                        let gx = snap_px(cx_f + pad, scale);
                        let _ = shaped.paint(point(px(gx), cy_px), px(line_h), window, cx);
                    }
                }
            }
        } else {
            let outline = hsla_color(p.palette.cursor.with_alpha(0.82));
            let stroke_f = f32::from(one_px);
            let bottom_y = snap_px(cy_f + (line_h - stroke_f).max(0.0), scale);
            let right_x = snap_px(cx_f + (cur_w - stroke_f).max(0.0), scale);
            window.paint_quad(fill(
                Bounds::new(point(cx_px, cy_px), size(px(cur_w), one_px)),
                outline,
            ));
            window.paint_quad(fill(
                Bounds::new(point(cx_px, px(bottom_y)), size(px(cur_w), one_px)),
                outline,
            ));
            window.paint_quad(fill(
                Bounds::new(point(cx_px, cy_px), size(one_px, px(line_h))),
                outline,
            ));
            window.paint_quad(fill(
                Bounds::new(point(px(right_x), cy_px), size(one_px, px(line_h))),
                outline,
            ));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn paint_cell_span_bg(
    window: &mut Window,
    origin_x_f: f32,
    y: Pixels,
    start_col: usize,
    end_col: usize,
    cell_w: f32,
    line_h: f32,
    scale: f32,
    color: Hsla,
) {
    let x0 = snap_px(origin_x_f + start_col as f32 * cell_w, scale);
    let x1 = snap_px(origin_x_f + end_col as f32 * cell_w, scale);
    window.paint_quad(fill(
        Bounds {
            origin: Point::new(px(x0), y),
            size: Size::new(px((x1 - x0).max(0.0)), px(line_h)),
        },
        color,
    ));
}

#[allow(clippy::too_many_arguments)]
fn shape_terminal_row(
    cells: &[TerminalCellSnapshot],
    base_font: &Font,
    palette: &TerminalAnsiPalette,
    default_bg_rgba: Rgba,
    overlay: Option<&RowOverlayCtx<'_>>,
    cell_w: f32,
    cell_font_px: f32,
    scale: f32,
    one_px: Pixels,
    window: &mut Window,
) -> Vec<ShapedSegment> {
    let mut built = Vec::with_capacity(4);
    let mut a_col: Option<usize> = None;
    let mut a_text = String::new();
    let mut a_runs = Vec::new();
    let mut cur_s: Option<RunStyleKey> = None;
    let mut rlen = 0usize;

    let flush = |built: &mut Vec<ShapedSegment>,
                 a_col: &mut Option<usize>,
                 a_text: &mut String,
                 a_runs: &mut Vec<TextRun>,
                 cur_s: &mut Option<RunStyleKey>,
                 rlen: &mut usize,
                 w: &mut Window| {
        if *rlen > 0
            && let Some(prev) = cur_s.take()
        {
            a_runs.push(make_text_run(base_font, prev, *rlen, one_px));
            *rlen = 0;
        }
        if let Some(sc) = a_col.take()
            && !a_text.is_empty()
        {
            let line = w.text_system().shape_line(
                SharedString::from(std::mem::take(a_text)),
                px(cell_font_px),
                a_runs,
                None,
            );
            a_runs.clear();
            built.push(ShapedSegment {
                x_offset_px: snap_px(sc as f32 * cell_w, scale),
                line,
            });
        }
    };

    for (col_idx, cell) in cells.iter().enumerate() {
        if cell.wide_spacer() {
            continue;
        }
        let (sel_bg, find_bg) = match overlay {
            Some(ov) => (ov.selected_bg_at(col_idx), ov.find_bg_at(col_idx)),
            None => (None, None),
        };
        let fg = resolve_contrasted_cell_fg(cell, palette, default_bg_rgba, sel_bg, find_bg);
        let style = RunStyleKey {
            fg,
            bold: cell.bold(),
            italic: cell.italic(),
            underline: cell.underline(),
            strikethrough: cell.strikethrough(),
        };
        let ch = if cell.ch == '\0' { ' ' } else { cell.ch };
        if ch.is_ascii() && !cell.wide() {
            if a_col.is_none() {
                a_col = Some(col_idx);
            }
            a_text.push(ch);
            if cur_s == Some(style) {
                rlen += 1;
            } else {
                if rlen > 0
                    && let Some(prev) = cur_s
                {
                    a_runs.push(make_text_run(base_font, prev, rlen, one_px));
                }
                cur_s = Some(style);
                rlen = 1;
            }
        } else {
            flush(
                &mut built, &mut a_col, &mut a_text, &mut a_runs, &mut cur_s, &mut rlen, window,
            );
            let s = ch.to_string();
            let line = window.text_system().shape_line(
                SharedString::from(s.clone()),
                px(cell_font_px),
                &[make_text_run(base_font, style, s.len(), one_px)],
                None,
            );
            let slot_w = if cell.wide() { cell_w * 2.0 } else { cell_w };
            let pad = ((slot_w - f32::from(line.width)) * 0.5).max(0.0);
            built.push(ShapedSegment {
                x_offset_px: snap_px(col_idx as f32 * cell_w + pad, scale),
                line,
            });
        }
    }
    flush(
        &mut built, &mut a_col, &mut a_text, &mut a_runs, &mut cur_s, &mut rlen, window,
    );
    built
}

#[cfg(test)]
mod tests {
    use super::*;
    use aexus_design::ThemeTokens;
    use aexus_terminal::vt_actor::CELL_FLAG_DIM;

    #[test]
    fn ensure_min_contrast_lifts_dark_blues_and_dim_colors_above_4_5_on_dark_modern() {
        let dark = ThemeTokens::dark();
        let bg_rgba = rgba_color(dark.editor_bg);
        let bg: Hsla = bg_rgba.into();
        let sel_bg: Hsla = rgb(0x264F78).into();

        // ANSI blue (#2472C8), xterm-256 dark blues (18..21, 24..27), TrueColor navy (#000080)
        let tricky = [
            TerminalColor::Indexed(4),
            TerminalColor::Indexed(18),
            TerminalColor::Indexed(19),
            TerminalColor::Indexed(20),
            TerminalColor::Indexed(21),
            TerminalColor::Indexed(24),
            TerminalColor::Indexed(25),
            TerminalColor::Indexed(236),
            TerminalColor::Rgb { r: 0, g: 0, b: 128 },
            TerminalColor::Rgb {
                r: 0,
                g: 45,
                b: 114,
            },
        ];

        for color in tricky {
            let cell = TerminalCellSnapshot {
                ch: 'A',
                fg: color,
                bg: TerminalColor::DefaultBg,
                flags: 0,
            };
            let fg_norm = resolve_contrasted_cell_fg(&cell, &dark.terminal, bg_rgba, None, None);
            assert!(
                contrast_ratio_hsla(fg_norm, bg) >= 4.49,
                "expected >= 4.5 contrast on #1F1F1F for {color:?}, got {}",
                contrast_ratio_hsla(fg_norm, bg)
            );

            let fg_sel =
                resolve_contrasted_cell_fg(&cell, &dark.terminal, bg_rgba, Some(sel_bg), None);
            assert!(
                contrast_ratio_hsla(fg_sel, sel_bg) >= 4.49,
                "expected >= 4.5 contrast on #264F78 selection for {color:?}, got {}",
                contrast_ratio_hsla(fg_sel, sel_bg)
            );

            let dim_cell = TerminalCellSnapshot {
                flags: CELL_FLAG_DIM,
                ..cell
            };
            let fg_dim = resolve_contrasted_cell_fg(&dim_cell, &dark.terminal, bg_rgba, None, None);
            assert!(
                contrast_ratio_hsla(fg_dim, bg) >= 4.49,
                "expected >= 4.5 contrast for dim {color:?}, got {}",
                contrast_ratio_hsla(fg_dim, bg)
            );
        }
    }

    #[test]
    fn ensure_min_contrast_darkens_pale_colors_on_light_modern_and_selection() {
        let light = ThemeTokens::light();
        let bg_rgba = rgba_color(light.editor_bg);
        let bg: Hsla = bg_rgba.into();
        let sel_bg: Hsla = rgb(0xADD6FF).into();

        for hex in [0xE5E510, 0x38BDF8, 0x4DAAFC, 0xCCCCCC, 0x005FB8] {
            let fg: Hsla = rgb(hex).into();
            let adj_bg = ensure_min_contrast_hsla(fg, bg, MIN_TERMINAL_CONTRAST_RATIO);
            assert!(contrast_ratio_hsla(adj_bg, bg) >= 4.49);

            let adj_sel = ensure_min_contrast_hsla(fg, sel_bg, MIN_TERMINAL_CONTRAST_RATIO);
            assert!(contrast_ratio_hsla(adj_sel, sel_bg) >= 4.49);
        }
    }

    #[test]
    fn retina_pixel_snapping_aligns_to_physical_grid() {
        assert_eq!(snap_px(10.24, 2.0), 10.0);
        assert_eq!(snap_px(10.26, 2.0), 10.5);
        assert_eq!(snap_line_height_px(18.5, 2.0), 18.5);
        assert_eq!(snap_line_height_px(18.3, 2.0), 18.5);
        assert_eq!(snap_line_height_px(19.0, 1.0), 19.0);
    }
}
