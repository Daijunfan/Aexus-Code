//! Virtualized 120Hz GPUI canvas snapshot & element setup for the code editor.

use std::collections::{BTreeMap, HashSet};
use std::ops::Range;
use std::sync::{Arc, Mutex};

use aexus_contract::DocumentId;
use aexus_doc::{HighlightSpan, lex_line_spans};
use gpui::{
    Bounds, Context, CursorStyle, ElementInputHandler, Hitbox, HitboxBehavior, IntoElement, Pixels,
    Styled, Window, canvas, point, px, size,
};

use super::canvas_paint::paint_editor_canvas;
use super::gutter::{GitGutterMark, compute_active_indent_scope, compute_visible_indent_cols};
use super::minimap::{MinimapSnapshot, effective_minimap_width_px, sample_minimap_lines};
use super::shape_cache::{
    BASE_EDITOR_FONT_SIZE_PX, BASE_EDITOR_LINE_HEIGHT_PX, BASE_GUTTER_RIGHT_PAD_PX,
    BASE_H_SCROLLBAR_HEIGHT_PX, BASE_TEXT_LEFT_PAD_PX, BASE_V_SCROLLBAR_TRACK_PX, LineShapeCache,
    PaintMetrics, VisibleLinePrep, compute_gutter_width_px, compute_visible_occurrence_highlights,
    hash_line_highlights,
};
use super::{CachedBracketPair, EditorView, ScrollbarDrag};
use crate::components::tree_row::snap_px_f32;
use crate::theme::ThemePalette;

pub(super) struct CanvasSnapshot {
    pub(super) doc_id: DocumentId,
    pub(super) doc_path: String,
    pub(super) doc_rev: u64,
    pub(super) hl_rev: Option<u64>,
    pub(super) total_lines: usize,
    pub(super) primary_line_1based: usize,
    pub(super) indent_step_cols: usize,
    pub(super) word_wrap: bool,
    pub(super) line_preps: Vec<VisibleLinePrep>,
    pub(super) caret_lines: HashSet<usize>,
    pub(super) all_carets: Vec<usize>,
    pub(super) all_selections: Vec<Range<usize>>,
    pub(super) has_any_selection: bool,
    pub(super) marked_bytes: Option<Range<usize>>,
    pub(super) bracket_pair: Option<(usize, usize)>,
    pub(super) active_indent_scope: Option<(usize, usize, usize)>,
    pub(super) occurrence_highlights: Vec<Range<usize>>,
    pub(super) hovered_link_bytes: Option<Range<usize>>,
    pub(super) find_matches: Arc<[Range<usize>]>,
    pub(super) find_current: Option<usize>,
    pub(super) find_match_lines: Vec<usize>,
    pub(super) git_gutter_marks: Arc<BTreeMap<usize, GitGutterMark>>,
    pub(super) caret_line_indices: Vec<usize>,
    pub(super) minimap: MinimapSnapshot,
}

impl EditorView {
    pub(super) fn prepare_canvas_snapshot(
        &mut self,
        doc_id: &DocumentId,
        is_dark: bool,
        font_size_f32: f32,
        cx: &mut Context<Self>,
    ) -> Option<CanvasSnapshot> {
        let buf_lock = self.ctx.doc_store.get(doc_id)?;
        let (indent_spaces, _) = self.active_indent_config();
        let tab_width = indent_spaces.max(1);
        let word_wrap = self.ctx.cursor_status().word_wrap;
        let visible_cap = self
            .metrics
            .lock()
            .ok()
            .map(|m| m.visible_lines)
            .unwrap_or(24)
            .max(24);

        let (
            doc_rev,
            hl_rev,
            total_lines,
            doc_path,
            is_local,
            primary_ln,
            line_preps,
            caret_lines,
            all_carets,
            all_selections,
            has_any_selection,
            marked_bytes,
            bracket_pair,
            active_indent_scope,
            occurrence_highlights,
            find_match_lines,
            caret_line_indices,
            minimap,
        ) = {
            let buf = buf_lock.read().ok()?;
            let doc_rev = buf.revision().0;
            let hl_rev = self
                .ctx
                .doc_store
                .highlighter()
                .completed_revision(doc_id)
                .map(|r| r.0);
            let total_lines = buf.len_lines().max(1);
            let doc_path = buf.resource().path.clone();
            let is_local = buf.resource().is_local();

            self.ime.clamp_to_buffer(&buf);

            let max_top = total_lines.saturating_sub(1);
            if self.top_line > max_top {
                self.top_line = max_top;
                self.scroll_sub_y_px = 0.0;
            }
            let start_line = self.top_line;
            let end_line = (start_line + visible_cap + 4).min(total_lines);

            let primary_sel = self.ime.selected_bytes.clone();
            let primary_cb = self.ime.caret_byte().min(buf.len_bytes());
            let mut all_selections = Vec::with_capacity(1 + self.extra_selections.len());
            let mut all_carets = Vec::with_capacity(1 + self.extra_selections.len());
            let mut caret_lines = HashSet::new();
            let mut caret_line_indices = Vec::with_capacity(1 + self.extra_selections.len());

            all_selections.push(primary_sel.clone());
            all_carets.push(primary_cb);
            let (primary_ln, _) = buf.byte_to_line_col(primary_cb);
            caret_lines.insert(primary_ln);
            caret_line_indices.push(primary_ln);

            for extra in &self.extra_selections {
                let s = buf.clamp_char_boundary(extra.range.start);
                let e = buf.clamp_char_boundary(extra.range.end).max(s);
                let h = if extra.reversed { s } else { e };
                all_selections.push(s..e);
                all_carets.push(h);
                let (ln, _) = buf.byte_to_line_col(h);
                caret_lines.insert(ln);
                caret_line_indices.push(ln);
            }
            let has_any_selection = all_selections.iter().any(|r| !r.is_empty());

            let marked_bytes = self
                .ime
                .marked_bytes
                .as_ref()
                .filter(|r| r.start < r.end)
                .cloned();

            let bracket_pair = if let Some(ref c) = self.cached_bracket_pair
                && c.doc_id == *doc_id
                && c.revision == doc_rev
                && c.caret_byte == primary_cb
            {
                c.pair
            } else {
                let pair = buf.matching_bracket_pair(primary_cb);
                self.cached_bracket_pair = Some(CachedBracketPair {
                    doc_id: doc_id.clone(),
                    revision: doc_rev,
                    caret_byte: primary_cb,
                    pair,
                });
                pair
            };

            let indent_cols =
                compute_visible_indent_cols(&buf, start_line, end_line, total_lines, tab_width);
            let active_indent_scope = compute_active_indent_scope(
                &buf,
                &indent_cols,
                start_line,
                end_line,
                total_lines,
                primary_ln,
                tab_width,
            );
            let occurrence_highlights = compute_visible_occurrence_highlights(
                &buf,
                &primary_sel,
                primary_cb,
                start_line,
                end_line,
            );

            let mut cache = self.shape_cache.lock().ok()?;
            cache.sync_key(doc_id, doc_rev, hl_rev, is_dark, font_size_f32, total_lines);

            let mut line_preps = Vec::with_capacity(end_line.saturating_sub(start_line));
            for (idx, ln) in (start_line..end_line).enumerate() {
                let lr = buf.line_byte_range(ln).unwrap_or(0..0);
                let raw_len = lr.end.saturating_sub(lr.start);
                let has_marked = marked_bytes
                    .as_ref()
                    .is_some_and(|m| m.end > lr.start && m.start < lr.end);

                let ts_spans = self.ctx.doc_store.highlights_for_line(doc_id, ln);
                let ts_fresh = hl_rev == Some(doc_rev) && !ts_spans.is_empty();

                let mut need_shape = has_marked;
                let mut chosen_spans: Option<(Arc<[HighlightSpan]>, u64, bool)> = None;

                if !need_shape {
                    if let Some(existing) = cache.lines.get(&ln) {
                        if ts_fresh || (existing.hl_rev != hl_rev && !ts_spans.is_empty()) {
                            let h = hash_line_highlights(lr.start, raw_len, &ts_spans);
                            if existing.hl_hash != h || existing.used_fallback {
                                need_shape = true;
                                chosen_spans = Some((ts_spans.clone(), h, false));
                            }
                        }
                    } else {
                        need_shape = true;
                    }
                }

                let unshaped_miss = if need_shape {
                    let raw_text = buf.line_text(ln).unwrap_or_default();
                    let (spans, hl_hash, used_fallback) = if let Some(c) = chosen_spans {
                        c
                    } else if !ts_spans.is_empty() {
                        let h = hash_line_highlights(lr.start, raw_len, &ts_spans);
                        (ts_spans, h, false)
                    } else {
                        let lexed: Arc<[HighlightSpan]> =
                            lex_line_spans(&raw_text, lr.start, &doc_path).into();
                        let h = hash_line_highlights(lr.start, raw_len, &lexed);
                        (lexed, h, true)
                    };
                    Some((raw_text, spans, hl_hash, used_fallback))
                } else {
                    None
                };

                line_preps.push(VisibleLinePrep {
                    line_no: ln,
                    line_byte_start: lr.start,
                    raw_len,
                    indent_cols: indent_cols.get(idx).copied().unwrap_or(0),
                    unshaped_miss,
                });
            }

            let find_match_lines = if self.find_open && !self.find_matches.is_empty() {
                let step = (self.find_matches.len() / 240).max(1);
                let mut out = Vec::with_capacity(self.find_matches.len().min(240));
                for r in self.find_matches.iter().step_by(step) {
                    let (ln, _) = buf.byte_to_line_col(r.start.min(buf.len_bytes()));
                    if out.last().copied() != Some(ln) {
                        out.push(ln);
                    }
                }
                out
            } else {
                Vec::new()
            };

            let minimap = sample_minimap_lines(&buf, total_lines, self.top_line);

            (
                doc_rev,
                hl_rev,
                total_lines,
                doc_path,
                is_local,
                primary_ln,
                line_preps,
                caret_lines,
                all_carets,
                all_selections,
                has_any_selection,
                marked_bytes,
                bracket_pair,
                active_indent_scope,
                occurrence_highlights,
                find_match_lines,
                caret_line_indices,
                minimap,
            )
        };

        self.refresh_git_gutter_if_needed(doc_id, &doc_path, doc_rev, is_local, cx);

        Some(CanvasSnapshot {
            doc_id: doc_id.clone(),
            doc_path,
            doc_rev,
            hl_rev,
            total_lines,
            primary_line_1based: primary_ln + 1,
            indent_step_cols: tab_width,
            word_wrap,
            line_preps,
            caret_lines,
            all_carets,
            all_selections,
            has_any_selection,
            marked_bytes,
            bracket_pair,
            active_indent_scope,
            occurrence_highlights,
            hovered_link_bytes: self
                .hovered_link
                .as_ref()
                .filter(|(id, _, _)| id == doc_id)
                .map(|(_, r, _)| r.clone()),
            find_matches: if self.find_open {
                self.find_matches.clone()
            } else {
                Arc::from([])
            },
            find_current: if self.find_open {
                self.find_current
            } else {
                None
            },
            find_match_lines,
            git_gutter_marks: self.git_gutter_marks.clone(),
            caret_line_indices,
            minimap,
        })
    }

    pub(super) fn build_editor_canvas(
        &self,
        snapshot: CanvasSnapshot,
        palette: ThemePalette,
        zoom: f32,
        is_focused: bool,
        show_caret: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let view_entity = cx.entity();
        let focus_handle = self.focus_handle.clone();
        let bounds_registry = self.ctx.bounds_registry.clone();
        let metrics_arc: Arc<Mutex<PaintMetrics>> = self.metrics.clone();
        let cache_arc: Arc<Mutex<LineShapeCache>> = self.shape_cache.clone();

        let top_line = self.top_line;
        let scroll_sub_y_px = self.scroll_sub_y_px;
        let scroll_x_px = if snapshot.word_wrap {
            0.0
        } else {
            self.scroll_x_px
        };
        let hover_v_sb = self.hover_v_scrollbar
            || matches!(self.scrollbar_drag, Some(ScrollbarDrag::Vertical { .. }));
        let hover_h_sb = self.hover_h_scrollbar
            || matches!(self.scrollbar_drag, Some(ScrollbarDrag::Horizontal { .. }));
        let hover_minimap = self.hover_minimap
            || matches!(self.scrollbar_drag, Some(ScrollbarDrag::Minimap { .. }));
        let is_dragging_scrollbar = self.scrollbar_drag.is_some();
        let is_dragging_gutter = self.dragging_gutter_line.is_some();
        let has_hovered_link = snapshot.hovered_link_bytes.is_some();

        let font_size_f32 = (BASE_EDITOR_FONT_SIZE_PX * zoom).clamp(7.0, 42.0);
        let raw_line_h_f32 = (BASE_EDITOR_LINE_HEIGHT_PX * zoom).round().max(12.0);
        let raw_gutter_w_f32 = compute_gutter_width_px(snapshot.total_lines, zoom);
        let raw_text_pad_f32 = (BASE_TEXT_LEFT_PAD_PX * zoom).round();
        let raw_gutter_right_pad_f32 = (BASE_GUTTER_RIGHT_PAD_PX * zoom).round();
        let raw_v_track_w_f32 = (BASE_V_SCROLLBAR_TRACK_PX * zoom).round().max(10.0);
        let raw_h_track_h_f32 = (BASE_H_SCROLLBAR_HEIGHT_PX * zoom).round().max(8.0);
        let total_lines = snapshot.total_lines;
        let word_wrap = snapshot.word_wrap;

        struct EditorCanvasPrepaint {
            scale: f32,
            line_h_f32: f32,
            gutter_w_f32: f32,
            text_pad_f32: f32,
            gutter_right_pad_f32: f32,
            v_track_w_f32: f32,
            h_track_h_f32: f32,
            minimap_w_f32: f32,
            canvas_hb: Hitbox,
            gutter_hb: Option<Hitbox>,
            right_chrome_hb: Option<Hitbox>,
            h_scrollbar_hb: Option<Hitbox>,
        }

        let metrics_pre = metrics_arc.clone();
        canvas(
            move |bounds: Bounds<Pixels>, window: &mut Window, _cx| {
                bounds_registry.record_bounds("editor-canvas", bounds);
                let scale = window.scale_factor().max(1.0);
                let line_h_f32 = snap_px_f32(raw_line_h_f32, scale).max(12.0);
                let gutter_w_f32 = snap_px_f32(raw_gutter_w_f32, scale);
                let text_pad_f32 = snap_px_f32(raw_text_pad_f32, scale);
                let gutter_right_pad_f32 = snap_px_f32(raw_gutter_right_pad_f32, scale);
                let v_track_w_f32 = snap_px_f32(raw_v_track_w_f32, scale).max(10.0);
                let h_track_h_f32 = snap_px_f32(raw_h_track_h_f32, scale).max(8.0);
                let canvas_w = f32::from(bounds.size.width).max(0.0);
                let canvas_h = f32::from(bounds.size.height).max(0.0);
                let visible_lines = (canvas_h / line_h_f32).floor().max(1.0) as usize;
                let minimap_w_f32 = snap_px_f32(
                    effective_minimap_width_px(canvas_w, gutter_w_f32, v_track_w_f32, zoom),
                    scale,
                );
                let mut max_line_w = 0.0_f32;
                if let Ok(mut m) = metrics_pre.lock() {
                    m.canvas_bounds = bounds;
                    m.top_line = top_line;
                    m.scroll_sub_y_px = scroll_sub_y_px;
                    m.visible_lines = visible_lines;
                    m.total_lines = total_lines;
                    m.gutter_w = gutter_w_f32;
                    m.text_pad = text_pad_f32;
                    m.line_h = line_h_f32;
                    m.font_size = font_size_f32;
                    m.v_track_w = v_track_w_f32;
                    m.minimap_w = minimap_w_f32;
                    m.h_track_h = h_track_h_f32;
                    m.word_wrap = word_wrap;
                    max_line_w = m.max_line_width_px;
                }

                let canvas_hb = window.insert_hitbox(bounds, HitboxBehavior::Normal);
                let gutter_hb = (gutter_w_f32 > 0.5 && canvas_w > 0.5 && canvas_h > 0.5).then(|| {
                    window.insert_hitbox(
                        Bounds::new(
                            bounds.origin,
                            size(px(gutter_w_f32.min(canvas_w)), bounds.size.height),
                        ),
                        HitboxBehavior::Normal,
                    )
                });
                let right_w =
                    (v_track_w_f32 + if minimap_w_f32 > 1.0 { minimap_w_f32 } else { 0.0 })
                        .min(canvas_w);
                let right_chrome_hb = (right_w > 0.5 && canvas_h > 0.5).then(|| {
                    window.insert_hitbox(
                        Bounds::new(
                            point(
                                px(snap_px_f32(
                                    f32::from(bounds.origin.x) + (canvas_w - right_w).max(0.0),
                                    scale,
                                )),
                                bounds.origin.y,
                            ),
                            size(px(right_w), bounds.size.height),
                        ),
                        HitboxBehavior::Normal,
                    )
                });
                let h_track_w = (canvas_w - gutter_w_f32 - right_w).max(0.0);
                let content_w = max_line_w + text_pad_f32 + 48.0;
                let has_h_sb = !word_wrap
                    && h_track_w > 16.0
                    && canvas_h > h_track_h_f32
                    && (hover_h_sb || content_w > h_track_w + 1.0);
                let h_scrollbar_hb = has_h_sb.then(|| {
                    window.insert_hitbox(
                        Bounds::new(
                            point(
                                px(snap_px_f32(f32::from(bounds.origin.x) + gutter_w_f32, scale)),
                                px(snap_px_f32(
                                    f32::from(bounds.origin.y) + (canvas_h - h_track_h_f32).max(0.0),
                                    scale,
                                )),
                            ),
                            size(px(snap_px_f32(h_track_w, scale)), px(h_track_h_f32)),
                        ),
                        HitboxBehavior::Normal,
                    )
                });

                EditorCanvasPrepaint {
                    scale,
                    line_h_f32,
                    gutter_w_f32,
                    text_pad_f32,
                    gutter_right_pad_f32,
                    v_track_w_f32,
                    h_track_h_f32,
                    minimap_w_f32,
                    canvas_hb,
                    gutter_hb,
                    right_chrome_hb,
                    h_scrollbar_hb,
                }
            },
            move |bounds: Bounds<Pixels>, pre: EditorCanvasPrepaint, window: &mut Window, cx| {
                let scale = pre.scale;
                let line_h_f32 = pre.line_h_f32;
                let gutter_w_f32 = pre.gutter_w_f32;
                let text_pad_f32 = pre.text_pad_f32;
                let gutter_right_pad_f32 = pre.gutter_right_pad_f32;
                let v_track_w_f32 = pre.v_track_w_f32;
                let h_track_h_f32 = pre.h_track_h_f32;
                let minimap_w_f32 = pre.minimap_w_f32;
                let base_cursor = if is_dragging_scrollbar
                    || is_dragging_gutter
                    || hover_v_sb
                    || hover_h_sb
                    || hover_minimap
                {
                    CursorStyle::Arrow
                } else if has_hovered_link {
                    CursorStyle::PointingHand
                } else {
                    CursorStyle::IBeam
                };
                window.set_cursor_style(base_cursor, &pre.canvas_hb);
                if let Some(ref hb) = pre.gutter_hb {
                    window.set_cursor_style(CursorStyle::Arrow, hb);
                }
                if let Some(ref hb) = pre.right_chrome_hb {
                    window.set_cursor_style(CursorStyle::Arrow, hb);
                }
                if let Some(ref hb) = pre.h_scrollbar_hb {
                    window.set_cursor_style(CursorStyle::Arrow, hb);
                }

                window.handle_input(
                    &focus_handle,
                    ElementInputHandler::new(bounds, view_entity.clone()),
                    cx,
                );
                paint_editor_canvas(
                    bounds,
                    &snapshot,
                    palette,
                    zoom,
                    scale,
                    is_focused,
                    show_caret,
                    top_line,
                    scroll_sub_y_px,
                    scroll_x_px,
                    hover_v_sb,
                    hover_h_sb,
                    hover_minimap,
                    font_size_f32,
                    line_h_f32,
                    gutter_w_f32,
                    text_pad_f32,
                    gutter_right_pad_f32,
                    v_track_w_f32,
                    minimap_w_f32,
                    h_track_h_f32,
                    &metrics_arc,
                    &cache_arc,
                    window,
                    cx,
                );
            },
        )
        .size_full()
    }
}
