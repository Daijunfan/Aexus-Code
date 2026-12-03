//! 120Hz GPU-painted VT100/TrueColor terminal snapshot renderer and 2-generation `ShapedLine`
//! row cache shared by `TerminalCanvasView` and `TerminalGridView`.

use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex};

use aexus_design::{ColorRgba, TerminalAnsiPalette};
use aexus_terminal::vt_actor::{TerminalCursorShape, TerminalSearchMatch};
use aexus_terminal::{TerminalColor, TerminalRenderSnapshot};
use gpui::{
    App, Bounds, Font, FontStyle, FontWeight, Hsla, Pixels, Point, Rgba, ShapedLine, SharedString,
    Size, StrikethroughStyle, TextRun, UnderlineStyle, Window, fill, point, px, rgb, size,
};

use super::protocol::{CellSelection, compute_scrollback_thumb};
use crate::theme::{hsla_color, mono_font, rgba_color};

pub(super) const FALLBACK_CELL_CHAR_WIDTH_PX: f32 = 7.5;
const MAX_SHAPED_ROW_CACHE_GEN: usize = 1024;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct ShapedRowKey {
    content_hash: u64,
    font_bits: u32,
    cell_w_bits: u32,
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

fn resolve_terminal_color(
    color: TerminalColor,
    palette: &TerminalAnsiPalette,
    is_fg: bool,
    bold: bool,
    dim: bool,
) -> Hsla {
    let dfg = [palette.foreground.r(), palette.foreground.g(), palette.foreground.b()];
    let dbg = [palette.background.r(), palette.background.g(), palette.background.b()];
    let ansi16 = palette.as_ansi16();
    let mut c: Hsla = match color {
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
    };
    if is_fg && dim {
        c.a *= 0.62;
    }
    c
}

fn make_text_run(base: &Font, s: RunStyleKey, len: usize) -> TextRun {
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
            thickness: px(1.0),
            color: Some(s.fg),
            wavy: false,
        }),
        strikethrough: s.strikethrough.then(|| StrikethroughStyle {
            thickness: px(1.0),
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

/// GPU-paints a `TerminalRenderSnapshot` into `p.bounds` using merged bg quads, 2-gen shaped row
/// caching, zero-drift CJK/wide/box-drawing anchoring, scrollbar, IME preedit, and VS Code cursor.
pub fn paint_terminal_snapshot(
    p: TerminalPaintParams<'_>,
    caches: &Arc<Mutex<TerminalPaintCaches>>,
    window: &mut Window,
    cx: &mut App,
) {
    let base_font = mono_font();
    let default_bg: Rgba = rgba_color(p.palette.background);
    let sel_bg: Hsla = if p.is_dark {
        rgb(0x264F78).into()
    } else {
        rgb(0xADD6FF).into()
    };
    window.paint_quad(fill(p.bounds, default_bg));

    let max_h: f32 = p.bounds.size.height.into();
    let visible_rows = ((max_h / p.cell_line_h_px).floor() as usize).max(1);
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    p.palette.foreground.hash(&mut hasher);
    p.palette.background.hash(&mut hasher);
    p.palette.as_ansi16().hash(&mut hasher);
    let palette_hash = hasher.finish();
    let display_offset_i = p.snap.display_offset as isize;
    let mut cache_guard = caches.lock().ok();

    for (row_idx, row_snap) in p.snap.rows_data.iter().take(visible_rows).enumerate() {
        let y = p.bounds.origin.y + px(row_idx as f32 * p.cell_line_h_px);
        let abs_line = row_idx as isize - display_offset_i;

        // Pass 1: Horizontally merged background & selection quads
        let mut bg_run: Option<(usize, usize, Hsla)> = None;
        for (col_idx, cell) in row_snap.cells.iter().enumerate() {
            if cell.wide_spacer() {
                continue;
            }
            let span = if cell.wide() { 2 } else { 1 };
            let cell_bg = if p.selection.is_some_and(|s| s.contains_inclusive(abs_line, col_idx)) {
                Some(sel_bg)
            } else if cell.inverse() {
                Some(resolve_terminal_color(cell.fg, &p.palette, false, false, false))
            } else if cell.bg != TerminalColor::DefaultBg {
                Some(resolve_terminal_color(cell.bg, &p.palette, false, false, false))
            } else {
                None
            };
            match (bg_run, cell_bg) {
                (Some((s, e, c)), Some(nc)) if e == col_idx && c == nc => {
                    bg_run = Some((s, col_idx + span, c));
                }
                (Some((s, e, c)), next) => {
                    paint_cell_span_bg(window, p.bounds.origin.x, y, s, e, p.cell_w, p.cell_line_h_px, c);
                    bg_run = next.map(|nc| (col_idx, col_idx + span, nc));
                }
                (None, Some(nc)) => bg_run = Some((col_idx, col_idx + span, nc)),
                (None, None) => {}
            }
        }
        if let Some((s, e, c)) = bg_run {
            paint_cell_span_bg(window, p.bounds.origin.x, y, s, e, p.cell_w, p.cell_line_h_px, c);
        }

        // Pass 1.5: Find match highlights
        if let Some((matches, active_idx)) = p.find_highlights {
            let m_bg = hsla_color(ColorRgba::from_rgba(234, 92, 0, if p.is_dark { 96 } else { 72 }));
            let a_bg = hsla_color(if p.is_dark {
                ColorRgba::from_rgba(245, 158, 11, 178)
            } else {
                ColorRgba::from_rgba(234, 92, 0, 152)
            });
            for (idx, m) in matches.iter().enumerate() {
                if m.grid_line as isize != abs_line {
                    continue;
                }
                let mx = p.bounds.origin.x + px(m.start_col as f32 * p.cell_w);
                let mw = px(((m.end_col_inclusive.saturating_sub(m.start_col) + 1) as f32) * p.cell_w);
                window.paint_quad(fill(
                    Bounds::new(point(mx, y), size(mw, px(p.cell_line_h_px))),
                    if active_idx == Some(idx) { a_bg } else { m_bg },
                ));
            }
        }

        // Pass 2: Cached zero-drift row shaping
        let mut render_end = row_snap.cells.len();
        while render_end > 0 {
            let c = &row_snap.cells[render_end - 1];
            if (c.ch == ' ' || c.ch == '\0') && !c.wide_spacer() && !c.underline() && !c.strikethrough() {
                render_end -= 1;
            } else {
                break;
            }
        }
        if render_end > 0 {
            let key = ShapedRowKey {
                content_hash: row_snap.row_hash,
                font_bits: p.cell_font_px.to_bits(),
                cell_w_bits: p.cell_w.to_bits(),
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
                    p.cell_w,
                    p.cell_font_px,
                    window,
                );
                let arc: Arc<[ShapedSegment]> = Arc::from(built);
                if let Some(ref mut g) = cache_guard {
                    g.insert_row(key, Arc::clone(&arc));
                }
                arc
            };
            for seg in segs.iter() {
                let _ = seg.line.paint(
                    point(p.bounds.origin.x + px(seg.x_offset_px), y),
                    px(p.cell_line_h_px),
                    window,
                    cx,
                );
            }
        }

        if let Some((lr, sc, ec)) = p.link_underline
            && lr == row_idx
        {
            let lx = p.bounds.origin.x + px(sc as f32 * p.cell_w);
            let lw = px(((ec.saturating_sub(sc) + 1) as f32) * p.cell_w);
            window.paint_quad(fill(
                Bounds::new(point(lx, y + px(p.cell_line_h_px - 1.5)), size(lw, px(1.5))),
                p.accent_hsla,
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
                    point(p.bounds.origin.x, p.bounds.origin.y + px(i as f32)),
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
        let sb_w = px((10.0 * p.zoom).max(10.0));
        window.paint_quad(fill(
            Bounds::new(
                point(p.bounds.origin.x + p.bounds.size.width - sb_w, p.bounds.origin.y + px(top)),
                size(sb_w, px(h)),
            ),
            sb_col,
        ));
    }

    // Pass 4: CJK IME inline preedit overlay at cursor
    if let Some(marked) = p.ime_marked
        && !marked.is_empty()
        && p.snap.cursor_row < visible_rows
    {
        let cx_px = p.bounds.origin.x + px(p.snap.cursor_col as f32 * p.cell_w);
        let cy_px = p.bounds.origin.y + px(p.snap.cursor_row as f32 * p.cell_line_h_px);
        let run = TextRun {
            len: marked.len(),
            font: base_font,
            color: hsla_color(p.palette.foreground),
            background_color: None,
            underline: Some(UnderlineStyle {
                thickness: px(1.5),
                color: Some(p.accent_hsla),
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
        window.paint_quad(fill(
            Bounds::new(
                point(cx_px, cy_px),
                size(px(f32::from(shaped.width).max(p.cell_w) + 2.0), px(p.cell_line_h_px)),
            ),
            default_bg,
        ));
        let _ = shaped.paint(point(cx_px, cy_px), px(p.cell_line_h_px), window, cx);
        return;
    }

    // Pass 5: VS Code Cursor (Focused Solid Block/Beam/Underline + inverted glyph vs Unfocused 1px Hollow Outline)
    if p.cursor_visible_override && p.snap.cursor_visible && p.snap.cursor_row < visible_rows {
        let cx_px = p.bounds.origin.x + px(p.snap.cursor_col as f32 * p.cell_w);
        let cy_px = p.bounds.origin.y + px(p.snap.cursor_row as f32 * p.cell_line_h_px);
        let cur_cell = p
            .snap
            .rows_data
            .get(p.snap.cursor_row)
            .and_then(|r| r.cells.get(p.snap.cursor_col));
        let cur_w = if cur_cell.is_some_and(|c| c.wide()) {
            p.cell_w * 2.0
        } else {
            p.cell_w
        };
        if p.cursor_has_focus && !p.cursor_blink_visible {
            return;
        }
        if p.cursor_has_focus && p.snap.cursor_shape != TerminalCursorShape::HollowBlock {
            let solid = hsla_color(p.palette.cursor.with_alpha(0.92));
            match p.snap.cursor_shape {
                TerminalCursorShape::Beam => window.paint_quad(fill(
                    Bounds::new(point(cx_px, cy_px), size(px(2.0), px(p.cell_line_h_px))),
                    solid,
                )),
                TerminalCursorShape::Underline => window.paint_quad(fill(
                    Bounds::new(
                        point(cx_px, cy_px + px(p.cell_line_h_px - 2.0)),
                        size(px(cur_w), px(2.0)),
                    ),
                    solid,
                )),
                TerminalCursorShape::Block | TerminalCursorShape::HollowBlock => {
                    window.paint_quad(fill(
                        Bounds::new(point(cx_px, cy_px), size(px(cur_w), px(p.cell_line_h_px))),
                        solid,
                    ));
                    if let Some(cc) = cur_cell
                        && cc.ch != ' '
                        && cc.ch != '\0'
                    {
                        let s = cc.ch.to_string();
                        let style = RunStyleKey {
                            fg: hsla_color(p.palette.background),
                            bold: cc.bold(),
                            italic: cc.italic(),
                            underline: false,
                            strikethrough: false,
                        };
                        let shaped = window.text_system().shape_line(
                            SharedString::from(s.clone()),
                            px(p.cell_font_px),
                            &[make_text_run(&base_font, style, s.len())],
                            None,
                        );
                        let pad = if cc.ch.is_ascii() && !cc.wide() {
                            0.0
                        } else {
                            ((cur_w - f32::from(shaped.width)) * 0.5).max(0.0)
                        };
                        let _ = shaped.paint(
                            point(cx_px + px(pad), cy_px),
                            px(p.cell_line_h_px),
                            window,
                            cx,
                        );
                    }
                }
            }
        } else {
            let outline = hsla_color(p.palette.cursor.with_alpha(0.78));
            window.paint_quad(fill(Bounds::new(point(cx_px, cy_px), size(px(cur_w), px(1.0))), outline));
            window.paint_quad(fill(
                Bounds::new(point(cx_px, cy_px + px(p.cell_line_h_px - 1.0)), size(px(cur_w), px(1.0))),
                outline,
            ));
            window.paint_quad(fill(Bounds::new(point(cx_px, cy_px), size(px(1.0), px(p.cell_line_h_px))), outline));
            window.paint_quad(fill(
                Bounds::new(point(cx_px + px((cur_w - 1.0).max(0.0)), cy_px), size(px(1.0), px(p.cell_line_h_px))),
                outline,
            ));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn paint_cell_span_bg(
    window: &mut Window,
    origin_x: Pixels,
    y: Pixels,
    start_col: usize,
    end_col: usize,
    cell_w: f32,
    line_h: f32,
    color: Hsla,
) {
    window.paint_quad(fill(
        Bounds {
            origin: Point::new(origin_x + px(start_col as f32 * cell_w), y),
            size: Size::new(px((end_col - start_col) as f32 * cell_w), px(line_h)),
        },
        color,
    ));
}

fn shape_terminal_row(
    cells: &[aexus_terminal::TerminalCellSnapshot],
    base_font: &Font,
    palette: &TerminalAnsiPalette,
    cell_w: f32,
    cell_font_px: f32,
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
            a_runs.push(make_text_run(base_font, prev, *rlen));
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
                x_offset_px: sc as f32 * cell_w,
                line,
            });
        }
    };

    for (col_idx, cell) in cells.iter().enumerate() {
        if cell.wide_spacer() {
            continue;
        }
        let fg = if cell.inverse() {
            resolve_terminal_color(cell.bg, palette, false, false, false)
        } else {
            resolve_terminal_color(cell.fg, palette, true, cell.bold(), cell.dim())
        };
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
                    a_runs.push(make_text_run(base_font, prev, rlen));
                }
                cur_s = Some(style);
                rlen = 1;
            }
        } else {
            flush(&mut built, &mut a_col, &mut a_text, &mut a_runs, &mut cur_s, &mut rlen, window);
            let s = ch.to_string();
            let line = window.text_system().shape_line(
                SharedString::from(s.clone()),
                px(cell_font_px),
                &[make_text_run(base_font, style, s.len())],
                None,
            );
            let slot_w = if cell.wide() { cell_w * 2.0 } else { cell_w };
            let pad = ((slot_w - f32::from(line.width)) * 0.5).max(0.0);
            built.push(ShapedSegment {
                x_offset_px: col_idx as f32 * cell_w + pad,
                line,
            });
        }
    }
    flush(&mut built, &mut a_col, &mut a_text, &mut a_runs, &mut cur_s, &mut rlen, window);
    built
}
