//! Editor coordinate hit-testing (unwrapped & word-wrapped), scrollbar track geometry,
//! and unified right-click context menu rendering (`components::render_context_menu`).

use std::path::PathBuf;

use gpui::{AnyElement, ClipboardItem, Context, Pixels, Point, Window, px};

use crate::actions::OpenCommandPalette;
use crate::components::platform_open::reveal_in_file_manager;
use crate::components::{ContextMenuSpec, exact_byte_for_x, render_context_menu};
use crate::ime::VisualTabMap;
use crate::theme::hsla_color;
use crate::ui_utils::clamp_char_boundary;

use super::helpers::hit_test_line_with_sub_y;
use super::shape_cache::{
    BASE_EDITOR_FONT_SIZE_PX, BASE_SCROLLBAR_MIN_THUMB_PX, PaintMetrics, shape_plain_line,
};
use super::{EditorContextMenu, EditorView};

impl EditorView {
    pub(super) fn hit_test_line(&self, pos: Point<Pixels>, total_lines: usize) -> Option<usize> {
        let m = self.metrics.lock().ok()?;
        let rel_y: f32 = (pos.y - m.canvas_bounds.origin.y).into();
        if m.word_wrap && !m.visual_rows.is_empty() {
            for row in &m.visual_rows {
                if rel_y >= row.y_rel && rel_y < row.y_rel + m.line_h {
                    return Some(row.line_no.min(total_lines.saturating_sub(1)));
                }
            }
            if rel_y < m.visual_rows[0].y_rel {
                return Some(m.visual_rows[0].line_no);
            }
            return m
                .visual_rows
                .last()
                .map(|r| r.line_no.min(total_lines.saturating_sub(1)));
        }
        Some(hit_test_line_with_sub_y(
            rel_y,
            self.top_line,
            self.scroll_sub_y_px,
            m.line_h,
            total_lines,
        ))
    }

    pub(super) fn hit_test_byte_offset(
        &self,
        pos: Point<Pixels>,
        window: &Window,
    ) -> Option<usize> {
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.doc_store.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        let metrics = self.metrics.lock().ok()?.clone();
        let rel_x: f32 = (pos.x - metrics.canvas_bounds.origin.x).into();
        let rel_y: f32 = (pos.y - metrics.canvas_bounds.origin.y).into();

        if metrics.word_wrap && !metrics.visual_rows.is_empty() {
            let row = metrics
                .visual_rows
                .iter()
                .find(|r| rel_y >= r.y_rel && rel_y < r.y_rel + metrics.line_h)
                .or_else(|| {
                    if rel_y < metrics.visual_rows[0].y_rel {
                        metrics.visual_rows.first()
                    } else {
                        metrics.visual_rows.last()
                    }
                })?;
            let text_x = (rel_x - metrics.gutter_w - metrics.text_pad).max(0.0);
            let line_text = buf.line_text(row.line_no).unwrap_or_default();
            if line_text.is_empty() || row.vis_byte_range.is_empty() {
                return Some((row.line_byte_start + row.raw_byte_range.start).min(buf.len_bytes()));
            }
            let (vis_text, tab_map) = VisualTabMap::expand_line(&line_text);
            let vs = clamp_char_boundary(vis_text.as_ref(), row.vis_byte_range.start);
            let ve = clamp_char_boundary(vis_text.as_ref(), row.vis_byte_range.end).max(vs);
            let sub_vis = &vis_text.as_ref()[vs..ve];
            let font_size = BASE_EDITOR_FONT_SIZE_PX * self.zoom_factor();
            let shaped = shape_plain_line(
                sub_vis,
                font_size,
                window,
                hsla_color(self.ctx.theme().text_primary),
            );
            let sub_byte = exact_byte_for_x(&shaped, sub_vis, px(text_x));
            let raw_rel = clamp_char_boundary(&line_text, tab_map.visual_to_raw(vs + sub_byte));
            return Some((row.line_byte_start + raw_rel).min(buf.len_bytes()));
        }

        let total_lines = buf.len_lines().max(1);
        let line = hit_test_line_with_sub_y(
            rel_y,
            self.top_line,
            self.scroll_sub_y_px,
            metrics.line_h,
            total_lines,
        );
        let text_x = (rel_x - metrics.gutter_w - metrics.text_pad + self.scroll_x_px).max(0.0);
        Some(self.byte_for_line_and_x_px(&buf, line, text_x, window))
    }

    pub(super) fn v_scrollbar_geometry(&self, m: &PaintMetrics) -> Option<(f32, f32, f32)> {
        let scrolled_down = self.top_line > 0 || self.scroll_sub_y_px > 0.5;
        if m.total_lines <= m.visible_lines && !scrolled_down {
            return None;
        }
        let track_h: f32 = m.canvas_bounds.size.height.into();
        if track_h <= 12.0 {
            return None;
        }
        let min_thumb = BASE_SCROLLBAR_MIN_THUMB_PX * self.zoom_factor();
        let effective_total = if m.total_lines > m.visible_lines {
            m.total_lines
        } else {
            m.total_lines + m.visible_lines.saturating_sub(1)
        };
        let ratio = (m.visible_lines as f32 / effective_total.max(1) as f32).clamp(0.0, 1.0);
        let thumb_h = (track_h * ratio).clamp(min_thumb, track_h);
        let line_h = m.line_h.max(1.0);
        let max_scroll_y = (m.total_lines.saturating_sub(1).max(1) as f32) * line_h;
        let progress = (self.scroll_y_px(line_h) / max_scroll_y).clamp(0.0, 1.0);
        let thumb_top = progress * (track_h - thumb_h);
        Some((track_h, thumb_top, thumb_h))
    }

    pub(super) fn h_scrollbar_geometry(&self, m: &PaintMetrics) -> Option<(f32, f32, f32, f32)> {
        if m.word_wrap {
            return None;
        }
        let canvas_w: f32 = m.canvas_bounds.size.width.into();
        let track_w = (canvas_w - m.gutter_w - m.v_track_w - m.minimap_w).max(0.0);
        let content_w = (m.max_line_width_px + m.text_pad * 2.0).max(track_w + self.scroll_x_px);
        if track_w <= 24.0 || (content_w <= track_w + 4.0 && self.scroll_x_px <= 0.5) {
            return None;
        }
        let min_thumb = BASE_SCROLLBAR_MIN_THUMB_PX * self.zoom_factor();
        let ratio = (track_w / content_w).clamp(0.05, 1.0);
        let thumb_w = (track_w * ratio).clamp(min_thumb, track_w);
        let max_scroll_x = (content_w - track_w).max(1.0);
        let progress = (self.scroll_x_px / max_scroll_x).clamp(0.0, 1.0);
        let thumb_left = progress * (track_w - thumb_w);
        Some((track_w, max_scroll_x, thumb_left, thumb_w))
    }

    pub(super) fn render_editor_context_menu(
        &self,
        menu: &EditorContextMenu,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let theme = self.ctx.theme();
        let is_mac = cfg!(target_os = "macos");
        let word_wrap_on = self.ctx.cursor_status().word_wrap;
        let local_path: Option<PathBuf> = self.active_doc_id().and_then(|doc_id| {
            if self.ctx.doc_store.is_untitled(&doc_id) {
                return None;
            }
            let buf_lock = self.ctx.doc_store.get(&doc_id)?;
            let buf = buf_lock.read().ok()?;
            buf.resource()
                .is_local()
                .then(|| PathBuf::from(&buf.resource().path))
        });

        let (local_x, local_y) = if let Ok(m) = self.metrics.lock() {
            (
                f32::from(menu.pos.x - m.canvas_bounds.origin.x),
                f32::from(menu.pos.y - m.canvas_bounds.origin.y),
            )
        } else {
            (24.0, 24.0)
        };

        let mut spec = ContextMenuSpec::new(
            "editor-context-menu",
            local_x,
            local_y,
            cx.listener(|this, _ev, _w, cx| {
                this.context_menu = None;
                cx.notify();
            }),
        )
        .min_width(224.0)
        .restore_focus(Some(self.focus_handle.clone()))
        .action(
            "ed-ctx-cut",
            "Cut",
            Some(if is_mac { "⌘X" } else { "Ctrl+X" }),
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                w.focus(&this.focus_handle);
                this.perform_cut(cx);
            }),
        )
        .action(
            "ed-ctx-copy",
            "Copy",
            Some(if is_mac { "⌘C" } else { "Ctrl+C" }),
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                w.focus(&this.focus_handle);
                this.perform_copy(cx);
            }),
        )
        .action(
            "ed-ctx-paste",
            "Paste",
            Some(if is_mac { "⌘V" } else { "Ctrl+V" }),
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                w.focus(&this.focus_handle);
                this.perform_paste(cx);
            }),
        )
        .action(
            "ed-ctx-select-all",
            "Select All",
            Some(if is_mac { "⌘A" } else { "Ctrl+A" }),
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                w.focus(&this.focus_handle);
                this.perform_select_all(cx);
            }),
        )
        .separator()
        .action(
            "ed-ctx-comment",
            "Toggle Line Comment",
            Some(if is_mac { "⌘/" } else { "Ctrl+/" }),
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                w.focus(&this.focus_handle);
                this.toggle_line_comment(cx);
            }),
        )
        .action(
            "ed-ctx-next-occ",
            "Add Next Occurrence",
            Some(if is_mac { "⌘D" } else { "Ctrl+D" }),
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                w.focus(&this.focus_handle);
                this.select_next_occurrence(cx);
            }),
        )
        .separator()
        .action(
            "ed-ctx-find",
            "Find",
            Some(if is_mac { "⌘F" } else { "Ctrl+F" }),
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                this.open_find_bar(false, w, cx);
            }),
        )
        .action(
            "ed-ctx-replace",
            "Replace",
            Some(if is_mac { "⌥⌘F" } else { "Ctrl+H" }),
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                this.open_find_bar(true, w, cx);
            }),
        )
        .action(
            "ed-ctx-goto",
            "Go to Line/Column...",
            Some(if is_mac { "⌃G" } else { "Ctrl+G" }),
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                this.open_goto_line_bar(w, cx);
            }),
        )
        .separator()
        .action(
            "ed-ctx-word-wrap",
            if word_wrap_on {
                "Disable Word Wrap"
            } else {
                "Toggle Word Wrap"
            },
            Some(if is_mac { "⌥Z" } else { "Alt+Z" }),
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                if this.ctx.toggle_word_wrap() {
                    this.scroll_x_px = 0.0;
                }
                w.focus(&this.focus_handle);
                cx.notify();
            }),
        )
        .action(
            "ed-ctx-trim-ws",
            "Format: Trim Trailing Whitespace",
            None::<&str>,
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                w.focus(&this.focus_handle);
                this.trim_trailing_whitespace(cx);
            }),
        );

        if let Some(full_path) = local_path {
            let copy_abs = full_path.clone();
            let copy_rel = full_path.clone();
            let reveal_explorer_path = full_path.to_string_lossy().into_owned();
            let reveal_os_path = full_path;
            spec = spec
                .separator()
                .action(
                    "ed-ctx-reveal-explorer",
                    "Reveal in Explorer",
                    None::<&str>,
                    cx.listener(move |this, _ev, _w, cx| {
                        cx.stop_propagation();
                        this.context_menu = None;
                        this.ctx
                            .request_reveal_in_explorer(reveal_explorer_path.clone());
                        cx.notify();
                    }),
                )
                .action(
                    "ed-ctx-copy-path",
                    "Copy Path",
                    None::<&str>,
                    cx.listener(move |this, _ev, w, cx| {
                        cx.stop_propagation();
                        this.context_menu = None;
                        cx.write_to_clipboard(ClipboardItem::new_string(
                            copy_abs.to_string_lossy().into_owned(),
                        ));
                        w.focus(&this.focus_handle);
                        cx.notify();
                    }),
                )
                .action(
                    "ed-ctx-copy-rel-path",
                    "Copy Relative Path",
                    None::<&str>,
                    cx.listener(move |this, _ev, w, cx| {
                        cx.stop_propagation();
                        this.context_menu = None;
                        let rel = this
                            .ctx
                            .current_workspace()
                            .filter(|ws| ws.root.is_local())
                            .and_then(|ws| {
                                copy_rel
                                    .strip_prefix(std::path::Path::new(&ws.root.path))
                                    .ok()
                                    .map(|p| p.to_string_lossy().into_owned())
                            })
                            .unwrap_or_else(|| copy_rel.to_string_lossy().into_owned());
                        cx.write_to_clipboard(ClipboardItem::new_string(rel));
                        w.focus(&this.focus_handle);
                        cx.notify();
                    }),
                )
                .action(
                    "ed-ctx-reveal-finder",
                    if is_mac {
                        "Reveal in Finder"
                    } else {
                        "Reveal in File Explorer"
                    },
                    None::<&str>,
                    cx.listener(move |this, _ev, w, cx| {
                        cx.stop_propagation();
                        this.context_menu = None;
                        let _ = reveal_in_file_manager(&reveal_os_path);
                        w.focus(&this.focus_handle);
                        cx.notify();
                    }),
                );
        }

        spec = spec.separator().action(
            "ed-ctx-cmd-palette",
            "Command Palette...",
            Some(if is_mac { "⇧⌘P" } else { "Ctrl+Shift+P" }),
            cx.listener(|this, _ev, w, cx| {
                cx.stop_propagation();
                this.context_menu = None;
                w.focus(&this.focus_handle);
                w.dispatch_action(Box::new(OpenCommandPalette), cx);
                cx.notify();
            }),
        );

        render_context_menu(spec, &theme, &self.context_menu_nav, window, cx.entity_id())
    }
}
