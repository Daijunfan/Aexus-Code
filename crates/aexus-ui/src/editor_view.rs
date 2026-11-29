//! Center Code Editor (100% VS Code Modern Ergonomics) with real CJK IME (`EntityInputHandler`),
//! Tree-sitter + expanded fallback Dark+/Light+ highlighting, 22px Breadcrumbs bar,
//! mouse drag / double-click / triple-click selection, smooth trackpad vertical & horizontal
//! scrolling + vertical scrollbar, full macOS/VS Code shortcuts, `Cmd+F` Find in File overlay,
//! and pixel-exact `ShapedLine` caret/selection/click hit-testing.

use std::ops::Range;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use aexus_contract::{DocumentId, LineEnding};
use aexus_design::geometry::BREADCRUMB_HEIGHT_PX;
use aexus_design::{ColorRgba, SyntaxPalette, TypeScale};
use aexus_doc::{HighlightScope, HighlightSpan, TextBuffer};
use gpui::prelude::*;
use gpui::{
    Bounds, ClipboardItem, ContentMask, Context, CursorStyle, ElementInputHandler,
    EntityInputHandler, FocusHandle, Focusable, Hsla, KeyDownEvent, MouseButton, MouseDownEvent,
    MouseMoveEvent, MouseUpEvent, Pixels, Point, ScrollWheelEvent, ShapedLine, SharedString,
    TextRun, UTF16Selection, UnderlineStyle, Window, canvas, div, fill, point, px, rgb, rgba,
    size,
};

use crate::assets::{codicon, icon};
use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::ime::{EditorImeState, relative_utf16_to_byte};
use crate::theme::{hsla_color, mono_font, rgba_color, ui_font};

const EDITOR_FONT_SIZE_PX: f32 = 13.0;
const EDITOR_LINE_HEIGHT_PX: f32 = 20.0;
const GUTTER_WIDTH_PX: f32 = 56.0;
const GUTTER_RIGHT_PAD_PX: f32 = 16.0;
const TEXT_LEFT_PAD_PX: f32 = 12.0;
const SCROLLBAR_WIDTH_PX: f32 = 8.0;
const SCROLLBAR_MIN_THUMB_PX: f32 = 24.0;
const MAX_HORIZONTAL_SCROLL_PX: f32 = 4096.0;

#[derive(Clone, Default)]
struct PaintMetrics {
    canvas_bounds: Bounds<Pixels>,
    top_line: usize,
    visible_lines: usize,
}

pub struct EditorView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    ime: EditorImeState,
    top_line: usize,
    scroll_accum_y: f32,
    scroll_x_px: f32,
    dragging_selection: bool,
    drag_anchor_byte: Option<usize>,
    last_focus_seq: u64,
    last_doc_id: Option<DocumentId>,
    last_published_status: Option<(usize, usize, String, String)>,
    metrics: Arc<Mutex<PaintMetrics>>,
    // Cmd+F Find in File overlay state
    find_open: bool,
    find_focused: bool,
    find_query: String,
    find_matches: Vec<Range<usize>>,
    find_current: Option<usize>,
}

impl Focusable for EditorView {
    fn focus_handle(&self, _cx: &gpui::App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl EditorView {
    pub fn new(ctx: WorkbenchContext, cx: &mut Context<Self>) -> Self {
        Self {
            ctx,
            focus_handle: cx.focus_handle(),
            ime: EditorImeState::new(),
            top_line: 0,
            scroll_accum_y: 0.0,
            scroll_x_px: 0.0,
            dragging_selection: false,
            drag_anchor_byte: None,
            last_focus_seq: 0,
            last_doc_id: None,
            last_published_status: None,
            metrics: Arc::new(Mutex::new(PaintMetrics::default())),
            find_open: false,
            find_focused: false,
            find_query: String::new(),
            find_matches: Vec::new(),
            find_current: None,
        }
    }

    fn active_doc_id(&self) -> Option<DocumentId> {
        self.ctx.docs.active_document()
    }

    fn sync_active_doc_state(&mut self) {
        let current = self.active_doc_id();
        if current != self.last_doc_id {
            self.last_doc_id = current;
            self.ime = EditorImeState::new();
            self.top_line = 0;
            self.scroll_accum_y = 0.0;
            self.scroll_x_px = 0.0;
            self.dragging_selection = false;
            self.drag_anchor_byte = None;
            if self.find_open {
                self.recompute_find_matches(false);
            } else {
                self.find_matches.clear();
                self.find_current = None;
            }
        }
        if let Some(doc_id) = &self.last_doc_id
            && let Some(buf_lock) = self.ctx.docs.get(doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            self.ime.clamp_to_buffer(&buf);
        }
        self.publish_cursor_status();
    }

    fn consume_jump_to_line_request(&mut self) {
        let Some(active_id) = self.active_doc_id() else {
            return;
        };
        let requested_line = if let Ok(mut req) = self.ctx.jump_to_line_request.write() {
            if req.as_ref().is_some_and(|(id, _)| id == &active_id) {
                req.take().map(|(_, line_1based)| line_1based)
            } else {
                None
            }
        } else {
            None
        };
        let Some(line_1based) = requested_line else {
            return;
        };
        let Some(buf_lock) = self.ctx.docs.get(&active_id) else {
            return;
        };
        if let Ok(buf) = buf_lock.read() {
            let total_lines = buf.len_lines().max(1);
            let target_line = line_1based.saturating_sub(1).min(total_lines - 1);
            let target_byte = buf.line_col_to_byte(target_line, 0);
            self.ime.marked_bytes = None;
            self.ime.set_caret(target_byte);
            let visible = self
                .metrics
                .lock()
                .map(|m| m.visible_lines.max(10))
                .unwrap_or(24);
            self.top_line = target_line
                .saturating_sub(visible / 2)
                .min(total_lines.saturating_sub(1));
            self.scroll_accum_y = 0.0;
            self.scroll_x_px = 0.0;
        }
        self.publish_cursor_status();
    }

    fn publish_cursor_status(&mut self) {
        let next = if let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.docs.get(&doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            let (line, col) = buf.byte_to_line_col(self.ime.caret_byte());
            let lang = display_language_name(buf.language_id(), &buf.resource().path);
            let eol = match buf.line_ending() {
                LineEnding::CrLf => "CRLF",
                LineEnding::Lf => "LF",
            };
            Some((line + 1, col + 1, lang, eol.to_owned()))
        } else {
            None
        };

        if let Some((line, col, lang, eol)) = next {
            let key = (line, col, lang.clone(), eol.clone());
            if self.last_published_status.as_ref() != Some(&key) {
                self.last_published_status = Some(key);
                self.ctx.update_cursor_status(line, col, lang, "UTF-8", eol);
            }
        }
    }

    fn ensure_caret_visible(&mut self) {
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.docs.get(&doc_id) else {
            return;
        };
        let Some((caret_line, total_lines)) = buf_lock.read().ok().map(|buf| {
            let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
            (line, buf.len_lines())
        }) else {
            return;
        };
        let visible = self
            .metrics
            .lock()
            .map(|m| m.visible_lines.max(10))
            .unwrap_or(24);
        if caret_line < self.top_line {
            self.top_line = caret_line;
        } else if caret_line >= self.top_line + visible {
            self.top_line = caret_line.saturating_sub(visible.saturating_sub(1));
        }
        if self.top_line >= total_lines {
            self.top_line = total_lines.saturating_sub(1);
        }
    }

    fn center_line_in_viewport(&mut self, line: usize, total_lines: usize) {
        let visible = self
            .metrics
            .lock()
            .map(|m| m.visible_lines.max(10))
            .unwrap_or(24);
        self.top_line = line
            .saturating_sub(visible / 2)
            .min(total_lines.saturating_sub(1));
        self.scroll_accum_y = 0.0;
    }

    fn selection_anchor(&self) -> usize {
        if self.ime.selection_reversed {
            self.ime.selected_bytes.end
        } else {
            self.ime.selected_bytes.start
        }
    }

    fn set_selection_from_anchor(&mut self, anchor: usize, head: usize) {
        if head < anchor {
            self.ime.selected_bytes = head..anchor;
            self.ime.selection_reversed = true;
        } else {
            self.ime.selected_bytes = anchor..head;
            self.ime.selection_reversed = false;
        }
    }

    fn move_caret(&mut self, target_byte: usize, extend_selection: bool) {
        if extend_selection {
            let anchor = self.selection_anchor();
            self.set_selection_from_anchor(anchor, target_byte);
        } else {
            self.ime.set_caret(target_byte);
        }
    }

    fn apply_edit_bytes(
        &mut self,
        byte_range: Range<usize>,
        replacement: &str,
        cx: &mut Context<Self>,
    ) {
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        if self
            .ctx
            .docs
            .edit(&doc_id, byte_range.clone(), replacement)
            .is_ok()
        {
            let new_caret = byte_range.start + replacement.len();
            self.ime.set_caret(new_caret);
            self.ime.marked_bytes = None;
            if self.find_open {
                self.recompute_find_matches(false);
            }
            self.ensure_caret_visible();
            self.publish_cursor_status();
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
        }
    }

    fn save_active(&mut self, cx: &mut Context<Self>) {
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let _ = self.ctx.docs.save_local(&doc_id, false);
        self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
        cx.notify();
    }

    fn open_find_bar(&mut self, cx: &mut Context<Self>) {
        self.find_open = true;
        self.find_focused = true;
        // Pre-populate query from single-line active selection (VS Code behavior)
        if !self.ime.selected_bytes.is_empty()
            && let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.docs.get(&doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            let sel = buf.slice_bytes(self.ime.selected_bytes.clone());
            if !sel.is_empty() && !sel.contains('\n') && sel.len() <= 200 {
                self.find_query = sel;
            }
        }
        self.recompute_find_matches(true);
        cx.notify();
    }

    fn close_find_bar(&mut self, cx: &mut Context<Self>) {
        self.find_open = false;
        self.find_focused = false;
        self.find_matches.clear();
        self.find_current = None;
        cx.notify();
    }

    fn recompute_find_matches(&mut self, jump_to_nearest: bool) {
        self.find_matches.clear();
        self.find_current = None;
        if self.find_query.is_empty() {
            return;
        }
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.docs.get(&doc_id) else {
            return;
        };
        let Ok(buf) = buf_lock.read() else {
            return;
        };
        let full_text = buf.text();
        self.find_matches = find_case_insensitive_matches(&full_text, &self.find_query);
        if self.find_matches.is_empty() {
            return;
        }
        let caret = self.ime.caret_byte();
        let idx = self
            .find_matches
            .iter()
            .position(|r| r.start >= caret)
            .unwrap_or(0);
        self.find_current = Some(idx);
        if jump_to_nearest {
            let m = self.find_matches[idx].clone();
            let (line, _) = buf.byte_to_line_col(m.start);
            let total = buf.len_lines().max(1);
            drop(buf);
            self.ime.selected_bytes = m;
            self.ime.selection_reversed = false;
            self.center_line_in_viewport(line, total);
            self.publish_cursor_status();
        }
    }

    fn step_find_match(&mut self, backwards: bool, cx: &mut Context<Self>) {
        if self.find_matches.is_empty() {
            self.recompute_find_matches(true);
            cx.notify();
            return;
        }
        let len = self.find_matches.len();
        let next_idx = match self.find_current {
            Some(cur) if backwards => (cur + len - 1) % len,
            Some(cur) => (cur + 1) % len,
            None => 0,
        };
        self.find_current = Some(next_idx);
        let target = self.find_matches[next_idx].clone();
        if let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.docs.get(&doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            let (line, _) = buf.byte_to_line_col(target.start);
            let total = buf.len_lines().max(1);
            drop(buf);
            self.ime.marked_bytes = None;
            self.ime.selected_bytes = target;
            self.ime.selection_reversed = false;
            self.center_line_in_viewport(line, total);
            self.publish_cursor_status();
        }
        cx.notify();
    }

    fn handle_find_key_down(&mut self, ev: &KeyDownEvent, cx: &mut Context<Self>) {
        let mods = &ev.keystroke.modifiers;
        let cmd = mods.platform || mods.control;
        let key = ev.keystroke.key.as_str();

        if cmd {
            match key {
                "f" => {
                    self.open_find_bar(cx);
                    return;
                }
                "v" => {
                    if let Some(item) = cx.read_from_clipboard()
                        && let Some(text) = item.text()
                    {
                        let first_line = text.lines().next().unwrap_or("");
                        self.find_query.push_str(first_line);
                        self.recompute_find_matches(true);
                        cx.notify();
                    }
                    return;
                }
                "c" => {
                    if !self.find_query.is_empty() {
                        cx.write_to_clipboard(ClipboardItem::new_string(self.find_query.clone()));
                    }
                    return;
                }
                "x" => {
                    if !self.find_query.is_empty() {
                        cx.write_to_clipboard(ClipboardItem::new_string(self.find_query.clone()));
                        self.find_query.clear();
                        self.recompute_find_matches(false);
                        cx.notify();
                    }
                    return;
                }
                "backspace" => {
                    self.find_query.clear();
                    self.recompute_find_matches(false);
                    cx.notify();
                    return;
                }
                _ => return,
            }
        }

        match key {
            "escape" => self.close_find_bar(cx),
            "enter" => self.step_find_match(mods.shift, cx),
            "backspace" => {
                self.find_query.pop();
                self.recompute_find_matches(true);
                cx.notify();
            }
            _ => {}
        }
    }

    fn handle_key_down(
        &mut self,
        ev: &KeyDownEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.sync_active_doc_state();
        if self.find_open && self.find_focused {
            self.handle_find_key_down(ev, cx);
            return;
        }

        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.docs.get(&doc_id) else {
            return;
        };

        let mods = &ev.keystroke.modifiers;
        let cmd = mods.platform || mods.control;
        let alt = mods.alt;
        let shift = mods.shift;
        let key = ev.keystroke.key.as_str();

        if cmd {
            match key {
                "f" => {
                    self.open_find_bar(cx);
                    return;
                }
                "s" => {
                    self.save_active(cx);
                    return;
                }
                "z" if shift => {
                    if self.ctx.docs.redo(&doc_id).is_ok() {
                        if let Ok(buf) = buf_lock.read() {
                            self.ime.clamp_to_buffer(&buf);
                        }
                        if self.find_open {
                            self.recompute_find_matches(false);
                        }
                        self.publish_cursor_status();
                        self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                        cx.notify();
                    }
                    return;
                }
                "z" => {
                    if self.ctx.docs.undo(&doc_id).is_ok() {
                        if let Ok(buf) = buf_lock.read() {
                            self.ime.clamp_to_buffer(&buf);
                        }
                        if self.find_open {
                            self.recompute_find_matches(false);
                        }
                        self.publish_cursor_status();
                        self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                        cx.notify();
                    }
                    return;
                }
                "c" => {
                    if let Ok(buf) = buf_lock.read() {
                        let range = if !self.ime.selected_bytes.is_empty() {
                            self.ime.selected_bytes.clone()
                        } else {
                            let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
                            buf.line_byte_range_with_newline(line)
                                .unwrap_or(self.ime.caret_byte()..self.ime.caret_byte())
                        };
                        if !range.is_empty() {
                            let text = buf.slice_bytes(range);
                            cx.write_to_clipboard(ClipboardItem::new_string(text));
                        }
                    }
                    return;
                }
                "x" => {
                    let cut_info = buf_lock.read().ok().and_then(|buf| {
                        let range = if !self.ime.selected_bytes.is_empty() {
                            self.ime.selected_bytes.clone()
                        } else {
                            let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
                            buf.line_byte_range_with_newline(line)?
                        };
                        if range.is_empty() {
                            return None;
                        }
                        let text = buf.slice_bytes(range.clone());
                        Some((range, text))
                    });
                    if let Some((range, text)) = cut_info {
                        cx.write_to_clipboard(ClipboardItem::new_string(text));
                        self.apply_edit_bytes(range, "", cx);
                    }
                    return;
                }
                "v" => {
                    if let Some(item) = cx.read_from_clipboard()
                        && let Some(text) = item.text()
                    {
                        let range = self.ime.selected_bytes.clone();
                        self.apply_edit_bytes(range, &text, cx);
                    }
                    return;
                }
                "a" => {
                    if let Ok(buf) = buf_lock.read() {
                        let len = buf.len_bytes();
                        self.ime.selected_bytes = 0..len;
                        self.ime.selection_reversed = false;
                        cx.notify();
                    }
                    return;
                }
                "left" => {
                    let Some(target) = buf_lock.read().ok().map(|buf| {
                        let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
                        buf.line_col_to_byte(line, 0)
                    }) else {
                        return;
                    };
                    self.move_caret(target, shift);
                    self.scroll_x_px = 0.0;
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                    return;
                }
                "right" => {
                    let Some(target) = buf_lock.read().ok().map(|buf| {
                        let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
                        buf.line_col_to_byte(line, usize::MAX)
                    }) else {
                        return;
                    };
                    self.move_caret(target, shift);
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                    return;
                }
                "up" => {
                    self.move_caret(0, shift);
                    self.scroll_x_px = 0.0;
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                    return;
                }
                "down" => {
                    let Some(len) = buf_lock.read().ok().map(|buf| buf.len_bytes()) else {
                        return;
                    };
                    self.move_caret(len, shift);
                    self.ensure_caret_visible();
                    self.publish_cursor_status();
                    cx.notify();
                    return;
                }
                "backspace" => {
                    let range = if !self.ime.selected_bytes.is_empty() {
                        self.ime.selected_bytes.clone()
                    } else {
                        let caret = self.ime.caret_byte();
                        let Some(line_start) = buf_lock.read().ok().map(|buf| {
                            let (line, _) = buf.byte_to_line_col(caret);
                            buf.line_col_to_byte(line, 0)
                        }) else {
                            return;
                        };
                        if caret > line_start {
                            line_start..caret
                        } else if caret > 0 {
                            let Some(prev) = buf_lock.read().ok().map(|buf| {
                                let ch_idx = buf.rope().byte_to_char(caret);
                                buf.rope().char_to_byte(ch_idx.saturating_sub(1))
                            }) else {
                                return;
                            };
                            prev..caret
                        } else {
                            return;
                        }
                    };
                    self.apply_edit_bytes(range, "", cx);
                    return;
                }
                _ => return,
            }
        }

        // If IME composition is active, let EntityInputHandler own text keys
        if self.ime.marked_bytes.is_some() && !matches!(key, "escape") {
            return;
        }

        match key {
            "escape" => {
                if self.find_open {
                    self.close_find_bar(cx);
                } else if !self.ime.selected_bytes.is_empty() {
                    let caret = self.ime.caret_byte();
                    self.ime.set_caret(caret);
                    cx.notify();
                }
            }
            "enter" => {
                let range = self.ime.selected_bytes.clone();
                let indent = buf_lock
                    .read()
                    .ok()
                    .map(|buf| leading_indent_before(&buf, range.start))
                    .unwrap_or_default();
                let mut insertion = String::with_capacity(1 + indent.len());
                insertion.push('\n');
                insertion.push_str(&indent);
                self.apply_edit_bytes(range, &insertion, cx);
            }
            "tab" => {
                let range = self.ime.selected_bytes.clone();
                self.apply_edit_bytes(range, "    ", cx);
            }
            "backspace" => {
                let range = if !self.ime.selected_bytes.is_empty() {
                    self.ime.selected_bytes.clone()
                } else {
                    let caret = self.ime.caret_byte();
                    if caret == 0 {
                        return;
                    }
                    let Some(buf) = buf_lock.read().ok() else {
                        return;
                    };
                    let prev_byte = if alt {
                        prev_word_boundary(&buf, caret)
                    } else {
                        let ch_idx = buf.rope().byte_to_char(caret);
                        buf.rope().char_to_byte(ch_idx.saturating_sub(1))
                    };
                    prev_byte..caret
                };
                self.apply_edit_bytes(range, "", cx);
            }
            "delete" => {
                let range = if !self.ime.selected_bytes.is_empty() {
                    self.ime.selected_bytes.clone()
                } else {
                    let Some(buf) = buf_lock.read().ok() else {
                        return;
                    };
                    let caret = self.ime.caret_byte();
                    if caret >= buf.len_bytes() {
                        return;
                    }
                    let next_byte = if alt {
                        next_word_boundary(&buf, caret)
                    } else {
                        let ch_idx = buf.rope().byte_to_char(caret);
                        buf.rope()
                            .char_to_byte((ch_idx + 1).min(buf.len_chars()))
                    };
                    caret..next_byte
                };
                self.apply_edit_bytes(range, "", cx);
            }
            "left" => {
                let Some(target) = buf_lock.read().ok().map(|buf| {
                    if !shift && !alt && !self.ime.selected_bytes.is_empty() {
                        return self.ime.selected_bytes.start;
                    }
                    let caret = self.ime.caret_byte();
                    if alt {
                        prev_word_boundary(&buf, caret)
                    } else {
                        let ch_idx = buf.rope().byte_to_char(caret);
                        buf.rope().char_to_byte(ch_idx.saturating_sub(1))
                    }
                }) else {
                    return;
                };
                self.move_caret(target, shift);
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "right" => {
                let Some(target) = buf_lock.read().ok().map(|buf| {
                    if !shift && !alt && !self.ime.selected_bytes.is_empty() {
                        return self.ime.selected_bytes.end;
                    }
                    let caret = self.ime.caret_byte();
                    if alt {
                        next_word_boundary(&buf, caret)
                    } else {
                        let ch_idx = buf.rope().byte_to_char(caret);
                        buf.rope()
                            .char_to_byte((ch_idx + 1).min(buf.len_chars()))
                    }
                }) else {
                    return;
                };
                self.move_caret(target, shift);
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "up" => {
                let Some(target) = buf_lock.read().ok().map(|buf| {
                    let (line, col) = buf.byte_to_line_col(self.ime.caret_byte());
                    let target_line = line.saturating_sub(1);
                    buf.line_col_to_byte(target_line, col)
                }) else {
                    return;
                };
                self.move_caret(target, shift);
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "down" => {
                let Some(target) = buf_lock.read().ok().map(|buf| {
                    let (line, col) = buf.byte_to_line_col(self.ime.caret_byte());
                    let target_line = (line + 1).min(buf.len_lines().saturating_sub(1));
                    buf.line_col_to_byte(target_line, col)
                }) else {
                    return;
                };
                self.move_caret(target, shift);
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "home" => {
                let Some(target) = buf_lock.read().ok().map(|buf| {
                    let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
                    buf.line_col_to_byte(line, 0)
                }) else {
                    return;
                };
                self.move_caret(target, shift);
                self.scroll_x_px = 0.0;
                self.publish_cursor_status();
                cx.notify();
            }
            "end" => {
                let Some(target) = buf_lock.read().ok().map(|buf| {
                    let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
                    buf.line_col_to_byte(line, usize::MAX)
                }) else {
                    return;
                };
                self.move_caret(target, shift);
                self.publish_cursor_status();
                cx.notify();
            }
            "pageup" => {
                let visible = self
                    .metrics
                    .lock()
                    .map(|m| m.visible_lines.max(10))
                    .unwrap_or(24);
                let Some(target) = buf_lock.read().ok().map(|buf| {
                    let (line, col) = buf.byte_to_line_col(self.ime.caret_byte());
                    let target_line = line.saturating_sub(visible);
                    buf.line_col_to_byte(target_line, col)
                }) else {
                    return;
                };
                self.move_caret(target, shift);
                self.top_line = self.top_line.saturating_sub(visible);
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "pagedown" => {
                let visible = self
                    .metrics
                    .lock()
                    .map(|m| m.visible_lines.max(10))
                    .unwrap_or(24);
                let Some((target, total)) = buf_lock.read().ok().map(|buf| {
                    let total = buf.len_lines().max(1);
                    let (line, col) = buf.byte_to_line_col(self.ime.caret_byte());
                    let target_line = (line + visible).min(total - 1);
                    (buf.line_col_to_byte(target_line, col), total)
                }) else {
                    return;
                };
                self.move_caret(target, shift);
                self.top_line = (self.top_line + visible).min(total.saturating_sub(1));
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            _ => {}
        }
    }

    fn hit_test_byte_offset(&self, pos: Point<Pixels>, window: &Window) -> Option<usize> {
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.docs.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        let metrics = self.metrics.lock().ok()?.clone();
        let rel_x: f32 = (pos.x - metrics.canvas_bounds.origin.x).into();
        let rel_y: f32 = (pos.y - metrics.canvas_bounds.origin.y).into();

        let total_lines = buf.len_lines().max(1);
        let line_offset = (rel_y.max(0.0) / EDITOR_LINE_HEIGHT_PX).floor() as usize;
        let line = (metrics.top_line + line_offset).min(total_lines.saturating_sub(1));
        let text_x = (rel_x - GUTTER_WIDTH_PX - TEXT_LEFT_PAD_PX + self.scroll_x_px).max(0.0);

        let line_text = buf.line_text(line).unwrap_or_default();
        let line_byte_start = buf.line_byte_range(line).map(|r| r.start).unwrap_or(0);
        let rel_byte = if line_text.is_empty() {
            0
        } else {
            let shaped = shape_plain_line(
                &line_text,
                window,
                hsla_color(self.ctx.theme().text_primary),
            );
            clamp_char_boundary(&line_text, shaped.closest_index_for_x(px(text_x)))
        };
        Some((line_byte_start + rel_byte).min(buf.len_bytes()))
    }

    fn handle_mouse_down(
        &mut self,
        ev: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.find_focused = false;
        window.focus(&self.focus_handle);
        self.sync_active_doc_state();
        let Some(target_byte) = self.hit_test_byte_offset(ev.position, window) else {
            return;
        };
        self.ime.marked_bytes = None;

        match ev.click_count {
            2 => {
                if let Some(doc_id) = self.active_doc_id()
                    && let Some(buf_lock) = self.ctx.docs.get(&doc_id)
                    && let Ok(buf) = buf_lock.read()
                {
                    let word_range = word_range_at(&buf, target_byte);
                    self.ime.selected_bytes = word_range;
                    self.ime.selection_reversed = false;
                }
                self.dragging_selection = false;
                self.drag_anchor_byte = None;
            }
            3.. => {
                if let Some(doc_id) = self.active_doc_id()
                    && let Some(buf_lock) = self.ctx.docs.get(&doc_id)
                    && let Ok(buf) = buf_lock.read()
                {
                    let (line, _) = buf.byte_to_line_col(target_byte);
                    let line_range = buf
                        .line_byte_range_with_newline(line)
                        .unwrap_or(target_byte..target_byte);
                    self.ime.selected_bytes = line_range;
                    self.ime.selection_reversed = false;
                }
                self.dragging_selection = false;
                self.drag_anchor_byte = None;
            }
            _ => {
                if ev.modifiers.shift {
                    let anchor = self.selection_anchor();
                    self.set_selection_from_anchor(anchor, target_byte);
                    self.drag_anchor_byte = Some(anchor);
                    self.dragging_selection = true;
                } else {
                    self.ime.set_caret(target_byte);
                    self.drag_anchor_byte = Some(target_byte);
                    self.dragging_selection = true;
                }
            }
        }
        self.publish_cursor_status();
        cx.notify();
    }

    fn handle_mouse_move(
        &mut self,
        ev: &MouseMoveEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.dragging_selection {
            return;
        }
        if !ev.dragging() {
            self.dragging_selection = false;
            self.drag_anchor_byte = None;
            return;
        }
        let Some(anchor) = self.drag_anchor_byte else {
            self.dragging_selection = false;
            return;
        };
        let Some(target_byte) = self.hit_test_byte_offset(ev.position, window) else {
            return;
        };
        let prev_sel = self.ime.selected_bytes.clone();
        let prev_rev = self.ime.selection_reversed;
        self.set_selection_from_anchor(anchor, target_byte);
        if self.ime.selected_bytes != prev_sel || self.ime.selection_reversed != prev_rev {
            self.ensure_caret_visible();
            self.publish_cursor_status();
            cx.notify();
        }
    }

    fn handle_mouse_up(
        &mut self,
        _ev: &MouseUpEvent,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) {
        self.dragging_selection = false;
        self.drag_anchor_byte = None;
    }

    fn handle_scroll_wheel(
        &mut self,
        ev: &ScrollWheelEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.docs.get(&doc_id) else {
            return;
        };
        let Some(total_lines) = buf_lock.read().ok().map(|buf| buf.len_lines()) else {
            return;
        };
        let px_delta = ev.delta.pixel_delta(px(EDITOR_LINE_HEIGHT_PX));
        let dy: f32 = px_delta.y.into();
        let dx: f32 = px_delta.x.into();
        let mut changed = false;

        // Fractional vertical accumulator so small macOS trackpad deltas never stall at 0
        self.scroll_accum_y -= dy;
        let line_step = (self.scroll_accum_y / EDITOR_LINE_HEIGHT_PX).trunc() as isize;
        if line_step != 0 {
            self.scroll_accum_y -= (line_step as f32) * EDITOR_LINE_HEIGHT_PX;
            let max_top = total_lines.saturating_sub(1);
            let next = (self.top_line as isize + line_step).clamp(0, max_top as isize) as usize;
            if next != self.top_line {
                self.top_line = next;
                changed = true;
            } else {
                // Reset accumulator at bounds so reversing scroll direction is instantaneous
                self.scroll_accum_y = 0.0;
            }
        }

        // Horizontal scroll (also supports Shift+Wheel on mice)
        let horiz_delta = if dx.abs() > 0.1 {
            dx
        } else if ev.modifiers.shift && dy.abs() > 0.1 {
            dy
        } else {
            0.0
        };
        if horiz_delta.abs() > 0.1 {
            let next_x = (self.scroll_x_px - horiz_delta).clamp(0.0, MAX_HORIZONTAL_SCROLL_PX);
            if (next_x - self.scroll_x_px).abs() > 0.05 {
                self.scroll_x_px = next_x;
                changed = true;
            }
        }

        if changed {
            cx.notify();
        }
    }

    fn breadcrumb_segments(&self, full_path: &str) -> Vec<String> {
        let rel = if let Some(ws) = self.ctx.current_workspace() {
            let root = ws.root.path.trim_end_matches('/');
            if let Some(stripped) = full_path.strip_prefix(root) {
                stripped.trim_start_matches('/')
            } else {
                full_path
            }
        } else {
            full_path
        };
        let segs: Vec<String> = rel
            .split('/')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_owned())
            .collect();
        if segs.is_empty() {
            vec![full_path.to_owned()]
        } else {
            segs
        }
    }

    fn render_find_overlay(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let is_dark = theme.appearance.is_dark();
        let bar_bg = if is_dark {
            rgba_color(ColorRgba::from_rgb(0x252526))
        } else {
            rgba_color(ColorRgba::from_rgb(0xF3F3F3))
        };
        let bar_border = if is_dark {
            rgba_color(ColorRgba::from_rgb(0x3C3C3C))
        } else {
            rgba_color(ColorRgba::from_rgb(0xCECECE))
        };
        let match_count = self.find_matches.len();
        let counter_label = if self.find_query.is_empty() {
            String::new()
        } else if match_count == 0 {
            "No results".to_owned()
        } else {
            let cur = self.find_current.unwrap_or(0) + 1;
            format!("{cur} of {match_count}")
        };
        let counter_color = if !self.find_query.is_empty() && match_count == 0 {
            rgba_color(theme.danger)
        } else {
            rgba_color(theme.text_muted)
        };

        div()
            .id("editor-find-overlay")
            .occlude()
            .absolute()
            .top(px(6.0))
            .right(px(16.0))
            .px(px(8.0))
            .py(px(5.0))
            .rounded(px(4.0))
            .bg(bar_bg)
            .border_1()
            .border_color(bar_border)
            .shadow_md()
            .flex()
            .items_center()
            .gap(px(6.0))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, window, cx| {
                    cx.stop_propagation();
                    this.find_focused = true;
                    window.focus(&this.focus_handle);
                    cx.notify();
                }),
            )
            .child(
                div()
                    .id("editor-find-input")
                    .w(px(184.0))
                    .h(px(24.0))
                    .px(px(6.0))
                    .rounded(px(2.0))
                    .bg(rgba_color(theme.input_bg))
                    .border_1()
                    .border_color(if self.find_focused {
                        rgba_color(theme.accent)
                    } else {
                        rgba_color(theme.input_border)
                    })
                    .flex()
                    .items_center()
                    .overflow_hidden()
                    .text_size(px(TypeScale::TEXT_XS))
                    .text_color(if self.find_query.is_empty() {
                        rgba_color(theme.input_placeholder)
                    } else {
                        rgba_color(theme.text_strong)
                    })
                    .child(SharedString::from(if self.find_query.is_empty() {
                        "Find".to_owned()
                    } else {
                        self.find_query.clone()
                    })),
            )
            .child(
                div()
                    .min_w(px(62.0))
                    .text_size(px(11.0))
                    .text_color(counter_color)
                    .child(SharedString::from(counter_label)),
            )
            .child(
                div()
                    .id("editor-find-prev")
                    .cursor_pointer()
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(3.0))
                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, window, cx| {
                            cx.stop_propagation();
                            window.focus(&this.focus_handle);
                            this.step_find_match(true, cx);
                        }),
                    )
                    .child(codicon(
                        icon::ARROW_LEFT,
                        13.0,
                        hsla_color(theme.text_secondary),
                    )),
            )
            .child(
                div()
                    .id("editor-find-next")
                    .cursor_pointer()
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(3.0))
                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, window, cx| {
                            cx.stop_propagation();
                            window.focus(&this.focus_handle);
                            this.step_find_match(false, cx);
                        }),
                    )
                    .child(codicon(
                        icon::CHEVRON_RIGHT,
                        13.0,
                        hsla_color(theme.text_secondary),
                    )),
            )
            .child(
                div()
                    .id("editor-find-close")
                    .cursor_pointer()
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(3.0))
                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _ev, window, cx| {
                            cx.stop_propagation();
                            window.focus(&this.focus_handle);
                            this.close_find_bar(cx);
                        }),
                    )
                    .child(codicon(
                        icon::CLOSE,
                        13.0,
                        hsla_color(theme.text_secondary),
                    )),
            )
    }
}

impl EntityInputHandler for EditorView {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        adjusted_range: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        if self.find_open && self.find_focused {
            let start = relative_utf16_to_byte(&self.find_query, range_utf16.start);
            let end = relative_utf16_to_byte(&self.find_query, range_utf16.end).max(start);
            *adjusted_range = Some(range_utf16);
            return Some(self.find_query[start..end].to_owned());
        }
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.docs.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        let byte_range = EditorImeState::utf16_range_to_bytes(&buf, range_utf16);
        *adjusted_range = Some(EditorImeState::bytes_to_utf16_range(
            &buf,
            byte_range.clone(),
        ));
        Some(buf.slice_bytes(byte_range))
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        if self.find_open && self.find_focused {
            let len16 = self.find_query.encode_utf16().count();
            return Some(UTF16Selection {
                range: len16..len16,
                reversed: false,
            });
        }
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.docs.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        self.ime.clamp_to_buffer(&buf);
        let range = EditorImeState::bytes_to_utf16_range(&buf, self.ime.selected_bytes.clone());
        Some(UTF16Selection {
            range,
            reversed: self.ime.selection_reversed,
        })
    }

    fn marked_text_range(
        &self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        if self.find_open && self.find_focused {
            return None;
        }
        let marked = self.ime.marked_bytes.as_ref()?;
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.docs.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        Some(EditorImeState::bytes_to_utf16_range(&buf, marked.clone()))
    }

    fn unmark_text(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.ime.marked_bytes = None;
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        text: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.find_open && self.find_focused {
            let clean = text.replace(['\r', '\n'], "");
            if !clean.is_empty() {
                self.find_query.push_str(&clean);
                self.recompute_find_matches(true);
                cx.notify();
            }
            return;
        }
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.docs.get(&doc_id) else {
            return;
        };
        let Some(replace_bytes) = buf_lock.read().ok().map(|buf| {
            self.ime.clamp_to_buffer(&buf);
            self.ime.resolve_replace_byte_range(&buf, range_utf16)
        }) else {
            return;
        };
        self.apply_edit_bytes(replace_bytes, text, cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.find_open && self.find_focused {
            let clean = new_text.replace(['\r', '\n'], "");
            if !clean.is_empty() {
                self.find_query.push_str(&clean);
                self.recompute_find_matches(true);
                cx.notify();
            }
            return;
        }
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.docs.get(&doc_id) else {
            return;
        };
        let Some(replace_bytes) = buf_lock.read().ok().map(|buf| {
            self.ime.clamp_to_buffer(&buf);
            self.ime.resolve_replace_byte_range(&buf, range_utf16)
        }) else {
            return;
        };

        if self
            .ctx
            .docs
            .edit(&doc_id, replace_bytes.clone(), new_text)
            .is_ok()
        {
            let marked_start = replace_bytes.start;
            let marked_end = marked_start + new_text.len();
            if new_text.is_empty() {
                self.ime.marked_bytes = None;
                self.ime.set_caret(marked_start);
            } else {
                self.ime.marked_bytes = Some(marked_start..marked_end);
                if let Some(sel16) = new_selected_range_utf16 {
                    let s = marked_start + relative_utf16_to_byte(new_text, sel16.start);
                    let e = marked_start + relative_utf16_to_byte(new_text, sel16.end);
                    self.ime.selected_bytes = s..e.max(s);
                    self.ime.selection_reversed = false;
                } else {
                    self.ime.set_caret(marked_end);
                }
            }
            self.ensure_caret_visible();
            self.publish_cursor_status();
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
        }
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        element_bounds: Bounds<Pixels>,
        window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.docs.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        let start_byte = buf.utf16_to_byte(range_utf16.start);
        let end_byte = buf.utf16_to_byte(range_utf16.end);
        let (line, _) = buf.byte_to_line_col(start_byte);
        let vis_row = line.saturating_sub(self.top_line);
        let line_text = buf.line_text(line).unwrap_or_default();
        let line_byte_start = buf.line_byte_range(line).map(|r| r.start).unwrap_or(0);

        let rel_start =
            clamp_char_boundary(&line_text, start_byte.saturating_sub(line_byte_start));
        let rel_end = clamp_char_boundary(&line_text, end_byte.saturating_sub(line_byte_start));

        let (x_start, width) = if line_text.is_empty() {
            (px(0.0), px(8.0))
        } else {
            let shaped = shape_plain_line(
                &line_text,
                window,
                hsla_color(self.ctx.theme().text_primary),
            );
            let xs = shaped.x_for_index(rel_start);
            let xe = shaped.x_for_index(rel_end.max(rel_start));
            let w_f32: f32 = (xe - xs).into();
            (xs, px(w_f32.max(8.0)))
        };

        let x = element_bounds.origin.x
            + px(GUTTER_WIDTH_PX + TEXT_LEFT_PAD_PX - self.scroll_x_px)
            + x_start;
        let y = element_bounds.origin.y + px((vis_row as f32) * EDITOR_LINE_HEIGHT_PX);
        Some(Bounds::new(
            point(x, y),
            size(width, px(EDITOR_LINE_HEIGHT_PX)),
        ))
    }

    fn character_index_for_point(
        &mut self,
        point_px: Point<Pixels>,
        window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.docs.get(&doc_id)?;
        let byte_off = self.hit_test_byte_offset(point_px, window)?;
        let buf = buf_lock.read().ok()?;
        Some(buf.byte_to_utf16(byte_off))
    }
}

// -----------------------------------------------------------------------------
// Pure Word / Line / Indent / Search Helpers
// -----------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum CharClass {
    Word,
    Whitespace,
    Punctuation,
}

fn classify_char(c: char) -> CharClass {
    if c.is_alphanumeric() || c == '_' {
        CharClass::Word
    } else if c.is_whitespace() {
        CharClass::Whitespace
    } else {
        CharClass::Punctuation
    }
}

fn word_range_at(buf: &TextBuffer, byte_offset: usize) -> Range<usize> {
    let clamped = buf.clamp_char_boundary(byte_offset);
    let (line, _) = buf.byte_to_line_col(clamped);
    let line_text = buf.line_text(line).unwrap_or_default();
    let line_start = buf.line_byte_range(line).map(|r| r.start).unwrap_or(0);
    if line_text.is_empty() {
        return clamped..clamped;
    }
    let rel = clamp_char_boundary(&line_text, clamped.saturating_sub(line_start));

    // Pick character at `rel`, or immediately before `rel` if at end-of-line
    let pivot = if rel < line_text.len() {
        rel
    } else {
        line_text
            .char_indices()
            .next_back()
            .map(|(i, _)| i)
            .unwrap_or(0)
    };
    let Some(pivot_ch) = line_text[pivot..].chars().next() else {
        return clamped..clamped;
    };
    let target_class = classify_char(pivot_ch);

    let mut start = pivot;
    for (idx, ch) in line_text[..pivot].char_indices().rev() {
        if classify_char(ch) == target_class {
            start = idx;
        } else {
            break;
        }
    }

    let mut end = pivot + pivot_ch.len_utf8();
    for (rel_idx, ch) in line_text[end..].char_indices() {
        if classify_char(ch) == target_class {
            end = pivot + pivot_ch.len_utf8() + rel_idx + ch.len_utf8();
        } else {
            break;
        }
    }

    (line_start + start)..(line_start + end)
}

fn prev_word_boundary(buf: &TextBuffer, byte_offset: usize) -> usize {
    let clamped = buf.clamp_char_boundary(byte_offset);
    if clamped == 0 {
        return 0;
    }
    let rope = buf.rope();
    let mut ch_idx = rope.byte_to_char(clamped);
    // Skip whitespace / newlines backward first
    while ch_idx > 0 {
        let ch = rope.char(ch_idx - 1);
        if ch == '\n' {
            if ch_idx == rope.byte_to_char(clamped) {
                return rope.char_to_byte(ch_idx - 1);
            }
            return rope.char_to_byte(ch_idx);
        }
        if !ch.is_whitespace() {
            break;
        }
        ch_idx -= 1;
    }
    if ch_idx == 0 {
        return 0;
    }
    let cls = classify_char(rope.char(ch_idx - 1));
    while ch_idx > 0 && classify_char(rope.char(ch_idx - 1)) == cls && rope.char(ch_idx - 1) != '\n'
    {
        ch_idx -= 1;
    }
    rope.char_to_byte(ch_idx)
}

fn next_word_boundary(buf: &TextBuffer, byte_offset: usize) -> usize {
    let clamped = buf.clamp_char_boundary(byte_offset);
    let len_chars = buf.len_chars();
    let rope = buf.rope();
    let mut ch_idx = rope.byte_to_char(clamped);
    if ch_idx >= len_chars {
        return buf.len_bytes();
    }
    // Skip whitespace forward
    while ch_idx < len_chars {
        let ch = rope.char(ch_idx);
        if ch == '\n' {
            if ch_idx == rope.byte_to_char(clamped) {
                return rope.char_to_byte(ch_idx + 1);
            }
            return rope.char_to_byte(ch_idx);
        }
        if !ch.is_whitespace() {
            break;
        }
        ch_idx += 1;
    }
    if ch_idx >= len_chars {
        return buf.len_bytes();
    }
    let cls = classify_char(rope.char(ch_idx));
    while ch_idx < len_chars && classify_char(rope.char(ch_idx)) == cls && rope.char(ch_idx) != '\n'
    {
        ch_idx += 1;
    }
    rope.char_to_byte(ch_idx)
}

fn leading_indent_before(buf: &TextBuffer, byte_offset: usize) -> String {
    let clamped = buf.clamp_char_boundary(byte_offset);
    let (line, _) = buf.byte_to_line_col(clamped);
    let line_text = buf.line_text(line).unwrap_or_default();
    let line_start = buf.line_byte_range(line).map(|r| r.start).unwrap_or(0);
    let rel = clamp_char_boundary(&line_text, clamped.saturating_sub(line_start));
    line_text[..rel]
        .chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .collect()
}

fn find_case_insensitive_matches(haystack: &str, needle: &str) -> Vec<Range<usize>> {
    if needle.is_empty() || haystack.is_empty() {
        return Vec::new();
    }
    // Fast path for ASCII needles (99% of code searches) with exact UTF-8 byte offsets
    if needle.is_ascii() {
        let hay_bytes = haystack.as_bytes();
        let ndl_bytes = needle.as_bytes();
        let n_len = ndl_bytes.len();
        if n_len > hay_bytes.len() {
            return Vec::new();
        }
        let mut out = Vec::new();
        let mut i = 0;
        while i + n_len <= hay_bytes.len() {
            if hay_bytes[i..i + n_len].eq_ignore_ascii_case(ndl_bytes)
                && haystack.is_char_boundary(i)
                && haystack.is_char_boundary(i + n_len)
            {
                out.push(i..(i + n_len));
                i += n_len;
            } else {
                i += 1;
            }
        }
        return out;
    }

    // Unicode fallback (handles CJK & accented queries with exact byte offsets)
    let needle_lower = needle.to_lowercase();
    let mut out = Vec::new();
    let mut byte_idx = 0;
    while byte_idx < haystack.len() {
        let rest = &haystack[byte_idx..];
        let mut matched_len = None;
        let mut hay_chars = rest.char_indices();
        let mut ndl_chars = needle_lower.chars();
        let mut ok = true;
        let mut end_rel = 0;
        for nc in &mut ndl_chars {
            if let Some((ci, hc)) = hay_chars.next() {
                if hc.to_lowercase().next() == Some(nc) {
                    end_rel = ci + hc.len_utf8();
                } else {
                    ok = false;
                    break;
                }
            } else {
                ok = false;
                break;
            }
        }
        if ok && end_rel > 0 {
            matched_len = Some(end_rel);
        }
        if let Some(mlen) = matched_len {
            out.push(byte_idx..(byte_idx + mlen));
            byte_idx += mlen;
        } else if let Some(ch) = rest.chars().next() {
            byte_idx += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

// -----------------------------------------------------------------------------
// Expanded Zero-Monochrome Fallback Line Lexer (VS Code Dark+ / Light+)
// -----------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum FallbackLang {
    GitIgnore,
    Toml,
    Yaml,
    Shell,
    Swift,
    CStyle,
    Css,
    Html,
    Generic,
}

fn detect_fallback_lang(file_path: &str) -> FallbackLang {
    let path = Path::new(file_path);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        file_name.as_str(),
        ".gitignore" | ".dockerignore" | ".npmignore" | ".eslintignore" | ".prettierignore"
    ) {
        return FallbackLang::GitIgnore;
    }
    if matches!(
        file_name.as_str(),
        "makefile" | "dockerfile" | ".bashrc" | ".zshrc" | ".env" | ".env.local" | ".env.example"
    ) {
        return FallbackLang::Shell;
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "gitignore" | "ignore" => FallbackLang::GitIgnore,
        "toml" | "ini" | "cfg" => FallbackLang::Toml,
        "yaml" | "yml" => FallbackLang::Yaml,
        "sh" | "bash" | "zsh" | "fish" | "env" => FallbackLang::Shell,
        "swift" => FallbackLang::Swift,
        "c" | "h" | "cpp" | "cc" | "cxx" | "hpp" | "go" | "java" | "kt" | "cs" | "zig" | "dart" => {
            FallbackLang::CStyle
        }
        "css" | "scss" | "less" => FallbackLang::Css,
        "html" | "htm" | "xml" | "svg" | "plist" => FallbackLang::Html,
        _ => FallbackLang::Generic,
    }
}

fn push_span(
    out: &mut Vec<HighlightSpan>,
    line_byte_start: usize,
    start: usize,
    end: usize,
    scope: HighlightScope,
) {
    if start < end {
        out.push(HighlightSpan {
            byte_range: (line_byte_start + start)..(line_byte_start + end),
            scope,
        });
    }
}

fn lex_fallback_line_spans(
    line_text: &str,
    line_byte_start: usize,
    file_path: &str,
) -> Vec<HighlightSpan> {
    if line_text.is_empty() {
        return Vec::new();
    }
    let lang = detect_fallback_lang(file_path);
    let mut out = Vec::new();
    let trimmed_start = line_text.len() - line_text.trim_start().len();
    let trimmed = &line_text[trimmed_start..];
    if trimmed.is_empty() {
        return out;
    }

    match lang {
        FallbackLang::GitIgnore => {
            if trimmed.starts_with('#') {
                push_span(&mut out, line_byte_start, trimmed_start, line_text.len(), HighlightScope::Comment);
                return out;
            }
            let mut i = trimmed_start;
            let bytes = line_text.as_bytes();
            if i < bytes.len() && bytes[i] == b'!' {
                push_span(&mut out, line_byte_start, i, i + 1, HighlightScope::Keyword);
                i += 1;
            }
            let is_dir_pattern = line_text.trim_end().ends_with('/');
            let mut seg_start = i;
            while i < bytes.len() {
                let b = bytes[i];
                if matches!(b, b'*' | b'?' | b'[' | b']') {
                    push_span(
                        &mut out,
                        line_byte_start,
                        seg_start,
                        i,
                        if is_dir_pattern {
                            HighlightScope::Property
                        } else {
                            HighlightScope::String
                        },
                    );
                    push_span(&mut out, line_byte_start, i, i + 1, HighlightScope::Operator);
                    i += 1;
                    seg_start = i;
                } else {
                    i += 1;
                }
            }
            push_span(
                &mut out,
                line_byte_start,
                seg_start,
                line_text.len(),
                if is_dir_pattern {
                    HighlightScope::Property
                } else {
                    HighlightScope::String
                },
            );
            return out;
        }
        FallbackLang::Toml => {
            if trimmed.starts_with('#') {
                push_span(&mut out, line_byte_start, trimmed_start, line_text.len(), HighlightScope::Comment);
                return out;
            }
            if trimmed.starts_with('[') {
                let comment_pos = find_unquoted_byte(line_text, b'#').unwrap_or(line_text.len());
                push_span(&mut out, line_byte_start, trimmed_start, comment_pos, HighlightScope::Type);
                if comment_pos < line_text.len() {
                    push_span(&mut out, line_byte_start, comment_pos, line_text.len(), HighlightScope::Comment);
                }
                return out;
            }
            if let Some(eq_pos) = find_unquoted_byte(line_text, b'=') {
                push_span(&mut out, line_byte_start, trimmed_start, eq_pos, HighlightScope::Property);
                push_span(&mut out, line_byte_start, eq_pos, eq_pos + 1, HighlightScope::Operator);
                lex_value_tokens(&mut out, line_text, line_byte_start, eq_pos + 1, b'#', &["true", "false"]);
                return out;
            }
        }
        FallbackLang::Yaml => {
            if trimmed.starts_with('#') {
                push_span(&mut out, line_byte_start, trimmed_start, line_text.len(), HighlightScope::Comment);
                return out;
            }
            let mut key_start = trimmed_start;
            if trimmed.starts_with("- ") {
                push_span(&mut out, line_byte_start, trimmed_start, trimmed_start + 1, HighlightScope::Operator);
                key_start = trimmed_start + 2;
            }
            if let Some(colon_rel) = find_unquoted_byte(&line_text[key_start..], b':') {
                let colon_pos = key_start + colon_rel;
                let after_colon = line_text.as_bytes().get(colon_pos + 1).copied();
                if after_colon.is_none() || after_colon == Some(b' ') || after_colon == Some(b'\t') {
                    push_span(&mut out, line_byte_start, key_start, colon_pos, HighlightScope::Property);
                    push_span(&mut out, line_byte_start, colon_pos, colon_pos + 1, HighlightScope::Punctuation);
                    lex_value_tokens(
                        &mut out,
                        line_text,
                        line_byte_start,
                        colon_pos + 1,
                        b'#',
                        &["true", "false", "null", "yes", "no"],
                    );
                    return out;
                }
            }
            lex_value_tokens(
                &mut out,
                line_text,
                line_byte_start,
                key_start,
                b'#',
                &["true", "false", "null"],
            );
            return out;
        }
        FallbackLang::Shell => {
            if trimmed.starts_with('#') {
                push_span(&mut out, line_byte_start, trimmed_start, line_text.len(), HighlightScope::Comment);
                return out;
            }
            lex_shell_line(&mut out, line_text, line_byte_start);
            return out;
        }
        FallbackLang::Swift => {
            lex_code_line(
                &mut out,
                line_text,
                line_byte_start,
                SWIFT_KEYWORDS,
                true,
                false,
            );
            return out;
        }
        FallbackLang::CStyle => {
            if trimmed.starts_with('#') {
                push_span(&mut out, line_byte_start, trimmed_start, line_text.len(), HighlightScope::Attribute);
                return out;
            }
            lex_code_line(
                &mut out,
                line_text,
                line_byte_start,
                CSTYLE_KEYWORDS,
                false,
                false,
            );
            return out;
        }
        FallbackLang::Css => {
            if trimmed.starts_with("/*") || trimmed.starts_with("//") || trimmed.starts_with('*') {
                push_span(&mut out, line_byte_start, trimmed_start, line_text.len(), HighlightScope::Comment);
                return out;
            }
            if trimmed.starts_with('@') {
                let end = trimmed
                    .find(|c: char| c.is_whitespace() || c == '{')
                    .map(|p| trimmed_start + p)
                    .unwrap_or(line_text.len());
                push_span(&mut out, line_byte_start, trimmed_start, end, HighlightScope::Keyword);
                return out;
            }
            if let Some(colon) = find_unquoted_byte(line_text, b':')
                && !trimmed.starts_with('.')
                && !trimmed.starts_with('#')
                && !line_text.contains('{')
            {
                push_span(&mut out, line_byte_start, trimmed_start, colon, HighlightScope::Property);
                lex_value_tokens(&mut out, line_text, line_byte_start, colon + 1, 0, &["none", "auto", "inherit", "important"]);
                return out;
            }
            lex_code_line(&mut out, line_text, line_byte_start, &[], false, false);
            return out;
        }
        FallbackLang::Html => {
            if trimmed.starts_with("<!--") {
                push_span(&mut out, line_byte_start, trimmed_start, line_text.len(), HighlightScope::Comment);
                return out;
            }
            lex_html_line(&mut out, line_text, line_byte_start);
            return out;
        }
        FallbackLang::Generic => {
            if trimmed.starts_with('#') || trimmed.starts_with("//") {
                push_span(&mut out, line_byte_start, trimmed_start, line_text.len(), HighlightScope::Comment);
                return out;
            }
            lex_value_tokens(&mut out, line_text, line_byte_start, trimmed_start, b'#', &["true", "false", "null"]);
            return out;
        }
    }

    out
}

const SWIFT_KEYWORDS: &[&str] = &[
    "import", "struct", "class", "enum", "protocol", "extension", "func", "var", "let", "if",
    "else", "guard", "switch", "case", "default", "for", "in", "while", "repeat", "return",
    "break", "continue", "throw", "throws", "rethrows", "try", "catch", "do", "async", "await",
    "public", "private", "internal", "fileprivate", "open", "static", "final", "mutating",
    "nonmutating", "override", "init", "deinit", "self", "Self", "super", "nil", "true", "false",
    "some", "any", "where", "typealias", "associatedtype", "actor", "weak", "unowned", "defer",
    "inout", "is", "as",
];

const CSTYLE_KEYWORDS: &[&str] = &[
    "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue",
    "return", "struct", "class", "enum", "union", "typedef", "const", "static", "extern",
    "inline", "void", "int", "long", "short", "char", "float", "double", "bool", "auto",
    "namespace", "using", "template", "typename", "public", "private", "protected", "virtual",
    "override", "new", "delete", "nullptr", "true", "false", "func", "package", "import", "type",
    "interface", "map", "chan", "go", "defer", "select", "range", "var", "nil", "fn", "pub",
    "let", "mut", "final", "abstract", "extends", "implements", "try", "catch", "throw", "async",
    "await",
];

const SHELL_KEYWORDS: &[&str] = &[
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "until", "case",
    "esac", "function", "local", "export", "readonly", "return", "exit", "set", "unset", "shift",
    "echo", "printf", "cd", "true", "false", "source",
];

fn find_unquoted_byte(s: &str, needle: u8) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut in_quote: Option<u8> = None;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = in_quote {
            if b == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if b == q {
                in_quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            in_quote = Some(b);
        } else if b == needle {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn lex_value_tokens(
    out: &mut Vec<HighlightSpan>,
    line: &str,
    line_byte_start: usize,
    mut i: usize,
    comment_byte: u8,
    keywords: &[&str],
) {
    let bytes = line.as_bytes();
    while i < bytes.len() {
        let b = bytes[i];
        if comment_byte != 0 && b == comment_byte {
            push_span(out, line_byte_start, i, bytes.len(), HighlightScope::Comment);
            return;
        }
        if b == b'"' || b == b'\'' {
            let q = b;
            let start = i;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            push_span(out, line_byte_start, start, i, HighlightScope::String);
            continue;
        }
        if b.is_ascii_digit() || (b == b'-' && bytes.get(i + 1).is_some_and(u8::is_ascii_digit)) {
            let start = i;
            i += 1;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'.' | b'_' | b'%'))
            {
                i += 1;
            }
            push_span(out, line_byte_start, start, i, HighlightScope::Number);
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &line[start..i];
            if keywords.contains(&word) {
                push_span(out, line_byte_start, start, i, HighlightScope::Keyword);
            }
            continue;
        }
        i += 1;
    }
}

fn lex_shell_line(out: &mut Vec<HighlightSpan>, line: &str, line_byte_start: usize) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'#' {
            push_span(out, line_byte_start, i, bytes.len(), HighlightScope::Comment);
            return;
        }
        if b == b'"' || b == b'\'' {
            let q = b;
            let start = i;
            i += 1;
            while i < bytes.len() {
                if q == b'"' && bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            push_span(out, line_byte_start, start, i, HighlightScope::String);
            continue;
        }
        if b == b'$' {
            let start = i;
            i += 1;
            if i < bytes.len() && bytes[i] == b'{' {
                while i < bytes.len() && bytes[i] != b'}' {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
            }
            push_span(out, line_byte_start, start, i, HighlightScope::Variable);
            continue;
        }
        if b.is_ascii_digit() {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            push_span(out, line_byte_start, start, i, HighlightScope::Number);
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &line[start..i];
            if bytes.get(i) == Some(&b'=') {
                push_span(out, line_byte_start, start, i, HighlightScope::Property);
            } else if SHELL_KEYWORDS.contains(&word) {
                push_span(out, line_byte_start, start, i, HighlightScope::Keyword);
            }
            continue;
        }
        i += 1;
    }
}

fn lex_code_line(
    out: &mut Vec<HighlightSpan>,
    line: &str,
    line_byte_start: usize,
    keywords: &[&str],
    allow_at_attr: bool,
    allow_hash_comment: bool,
) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if (b == b'/' && bytes.get(i + 1) == Some(&b'/'))
            || (allow_hash_comment && b == b'#')
        {
            push_span(out, line_byte_start, i, bytes.len(), HighlightScope::Comment);
            return;
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            let start = i;
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            push_span(out, line_byte_start, start, i, HighlightScope::Comment);
            continue;
        }
        if b == b'"' || b == b'\'' {
            let q = b;
            let start = i;
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if bytes[i] == q {
                    i += 1;
                    break;
                }
                i += 1;
            }
            push_span(out, line_byte_start, start, i, HighlightScope::String);
            continue;
        }
        if allow_at_attr && b == b'@' && bytes.get(i + 1).is_some_and(u8::is_ascii_alphabetic) {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            push_span(out, line_byte_start, start, i, HighlightScope::Attribute);
            continue;
        }
        if b.is_ascii_digit() {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'.' | b'_'))
            {
                i += 1;
            }
            push_span(out, line_byte_start, start, i, HighlightScope::Number);
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &line[start..i];
            if keywords.contains(&word) {
                push_span(out, line_byte_start, start, i, HighlightScope::Keyword);
            } else if bytes.get(i) == Some(&b'(') {
                push_span(out, line_byte_start, start, i, HighlightScope::Function);
            } else if word.chars().next().is_some_and(char::is_uppercase) {
                push_span(out, line_byte_start, start, i, HighlightScope::Type);
            }
            continue;
        }
        i += 1;
    }
}

fn lex_html_line(out: &mut Vec<HighlightSpan>, line: &str, line_byte_start: usize) {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let mut j = i + 1;
            if j < bytes.len() && (bytes[j] == b'/' || bytes[j] == b'!' || bytes[j] == b'?') {
                j += 1;
            }
            let tag_start = j;
            while j < bytes.len()
                && (bytes[j].is_ascii_alphanumeric() || matches!(bytes[j], b'-' | b'_' | b':'))
            {
                j += 1;
            }
            push_span(out, line_byte_start, tag_start, j, HighlightScope::Keyword);
            i = j;
            continue;
        }
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i] != q {
                i += 1;
            }
            if i < bytes.len() {
                i += 1;
            }
            push_span(out, line_byte_start, start, i, HighlightScope::String);
            continue;
        }
        if bytes[i].is_ascii_alphabetic() {
            let start = i;
            while i < bytes.len()
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'-' | b'_' | b':'))
            {
                i += 1;
            }
            if bytes.get(i) == Some(&b'=') {
                push_span(out, line_byte_start, start, i, HighlightScope::Property);
            }
            continue;
        }
        i += 1;
    }
}

fn shape_plain_line(text: &str, window: &Window, color: Hsla) -> ShapedLine {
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
        px(EDITOR_FONT_SIZE_PX),
        runs,
        None,
    )
}

fn clamp_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn display_language_name(lang_id: Option<&str>, file_path: &str) -> String {
    if let Some(id) = lang_id
        && !id.is_empty()
        && id != "plain"
    {
        return match id {
            "rust" => "Rust",
            "typescript" => "TypeScript",
            "tsx" => "TypeScript JSX",
            "javascript" => "JavaScript",
            "jsx" => "JavaScript JSX",
            "python" => "Python",
            "json" => "JSON",
            "toml" => "TOML",
            "markdown" => "Markdown",
            "yaml" => "YAML",
            "html" => "HTML",
            "css" => "CSS",
            "bash" | "shell" | "sh" => "Shell Script",
            "swift" => "Swift",
            "c" => "C",
            "cpp" => "C++",
            "go" => "Go",
            "sql" => "SQL",
            other => other,
        }
        .to_owned();
    }

    let path = Path::new(file_path);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if matches!(
        file_name.as_str(),
        ".gitignore" | ".dockerignore" | ".npmignore" | ".eslintignore"
    ) {
        return "Ignore".to_owned();
    }
    if file_name == "dockerfile" {
        return "Dockerfile".to_owned();
    }
    if file_name == "makefile" {
        return "Makefile".to_owned();
    }
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "rs" => "Rust",
        "ts" | "mts" | "cts" => "TypeScript",
        "tsx" => "TypeScript JSX",
        "js" | "mjs" | "cjs" => "JavaScript",
        "jsx" => "JavaScript JSX",
        "py" | "pyi" => "Python",
        "json" | "jsonc" => "JSON",
        "toml" => "TOML",
        "md" | "markdown" => "Markdown",
        "yaml" | "yml" => "YAML",
        "html" | "htm" => "HTML",
        "xml" | "svg" | "plist" => "XML",
        "css" | "scss" | "less" => "CSS",
        "sh" | "bash" | "zsh" => "Shell Script",
        "swift" => "Swift",
        "c" | "h" => "C",
        "cpp" | "cc" | "hpp" => "C++",
        "go" => "Go",
        "java" => "Java",
        "kt" => "Kotlin",
        "sql" => "SQL",
        _ => "Plain Text",
    }
    .to_owned()
}

fn scope_color(scope: HighlightScope, palette: &SyntaxPalette) -> Hsla {
    let c = match scope {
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
    };
    hsla_color(c)
}

fn build_line_runs(
    line_text: &str,
    line_byte_start: usize,
    spans: &[HighlightSpan],
    marked_range: Option<Range<usize>>,
    palette: &SyntaxPalette,
    default_fg: ColorRgba,
    underline_color: ColorRgba,
) -> Vec<TextRun> {
    if line_text.is_empty() {
        return Vec::new();
    }
    let line_byte_end = line_byte_start + line_text.len();
    let font = mono_font();
    let default_hsla = hsla_color(default_fg);

    // Collect boundary points relative to line start
    let mut cuts = vec![0usize, line_text.len()];
    for sp in spans {
        if sp.byte_range.end <= line_byte_start || sp.byte_range.start >= line_byte_end {
            continue;
        }
        let s = sp.byte_range.start.saturating_sub(line_byte_start);
        let e = (sp.byte_range.end - line_byte_start).min(line_text.len());
        if line_text.is_char_boundary(s) {
            cuts.push(s);
        }
        if line_text.is_char_boundary(e) {
            cuts.push(e);
        }
    }
    if let Some(m) = &marked_range
        && m.end > line_byte_start
        && m.start < line_byte_end
    {
        let s = m.start.saturating_sub(line_byte_start);
        let e = (m.end - line_byte_start).min(line_text.len());
        if line_text.is_char_boundary(s) {
            cuts.push(s);
        }
        if line_text.is_char_boundary(e) {
            cuts.push(e);
        }
    }
    cuts.sort_unstable();
    cuts.dedup();

    let mut runs = Vec::with_capacity(cuts.len());
    for pair in cuts.windows(2) {
        let seg_s = pair[0];
        let seg_e = pair[1];
        if seg_s >= seg_e {
            continue;
        }
        let abs_s = line_byte_start + seg_s;
        let abs_e = line_byte_start + seg_e;
        let color = spans
            .iter()
            .find(|sp| sp.byte_range.start <= abs_s && sp.byte_range.end >= abs_e)
            .map(|sp| scope_color(sp.scope, palette))
            .unwrap_or(default_hsla);

        let is_marked = marked_range
            .as_ref()
            .is_some_and(|m| m.start <= abs_s && m.end >= abs_e);

        runs.push(TextRun {
            len: seg_e - seg_s,
            font: font.clone(),
            color,
            background_color: None,
            underline: if is_marked {
                Some(UnderlineStyle {
                    thickness: px(1.5),
                    color: Some(hsla_color(underline_color)),
                    wavy: false,
                })
            } else {
                None
            },
            strikethrough: None,
        });
    }
    runs
}

fn shortcut_hint_row(
    label: &'static str,
    keys: &[&'static str],
    is_dark: bool,
    text_muted: ColorRgba,
    text_primary: ColorRgba,
) -> impl IntoElement {
    let keycap_bg = if is_dark {
        rgba_color(ColorRgba::from_rgb(0x2B2B2B))
    } else {
        rgba_color(ColorRgba::from_rgb(0xE5E5E5))
    };
    let keycap_border = if is_dark {
        rgba_color(ColorRgba::from_rgb(0x3C3C3C))
    } else {
        rgba_color(ColorRgba::from_rgb(0xCECECE))
    };

    let mut keycaps = div().w(px(110.0)).flex().items_center().gap(px(4.0));
    for k in keys {
        keycaps = keycaps.child(
            div()
                .h(px(20.0))
                .px(px(6.0))
                .rounded(px(3.0))
                .bg(keycap_bg)
                .border_1()
                .border_color(keycap_border)
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(11.0))
                .text_color(rgba_color(text_primary))
                .child(*k),
        );
    }

    div()
        .flex()
        .items_center()
        .gap(px(12.0))
        .child(
            div()
                .w(px(148.0))
                .flex()
                .justify_end()
                .text_size(px(TypeScale::TEXT_XS))
                .text_color(rgba_color(text_muted))
                .child(label),
        )
        .child(keycaps)
}

impl Render for EditorView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.sync_active_doc_state();
        self.consume_jump_to_line_request();

        // Auto-focus editor immediately when focus_editor_seq advances (tab click / file open)
        let focus_seq = self.ctx.focus_editor_seq.load(Ordering::Relaxed);
        if focus_seq != self.last_focus_seq {
            self.last_focus_seq = focus_seq;
            self.find_focused = false;
            window.focus(&self.focus_handle);
        }

        let theme = self.ctx.theme();
        let active_doc_id = self.active_doc_id();

        let content = if let Some(doc_id) = active_doc_id
            && let Some(buf_lock) = self.ctx.docs.get(&doc_id)
            && let Some((
                doc_path,
                total_lines,
                visible_lines_data,
                caret_line,
                caret_byte,
                marked_bytes,
                selected_bytes,
            )) = buf_lock.read().ok().map(|buf| {
                let total = buf.len_lines().max(1);
                let start_line = self.top_line.min(total.saturating_sub(1));
                let end_line = (start_line + 80).min(total);
                let ts_spans = self
                    .ctx
                    .docs
                    .highlights_for_line_range(&doc_id, start_line..end_line);
                let use_fallback_lexer = ts_spans.is_empty();
                let path_str = buf.resource().path.clone();

                let mut lines_vec = Vec::with_capacity(end_line - start_line);
                for ln in start_line..end_line {
                    let text = buf.line_text(ln).unwrap_or_default();
                    let byte_start = buf.line_byte_range(ln).map(|r| r.start).unwrap_or(0);
                    let line_spans = if use_fallback_lexer {
                        lex_fallback_line_spans(&text, byte_start, &path_str)
                    } else {
                        ts_spans.clone()
                    };
                    lines_vec.push((ln, byte_start, text, line_spans));
                }
                let cb = self.ime.caret_byte();
                let (cl, _) = buf.byte_to_line_col(cb);
                (
                    path_str,
                    total,
                    lines_vec,
                    cl,
                    cb,
                    self.ime.marked_bytes.clone(),
                    self.ime.selected_bytes.clone(),
                )
            }) {
            // 22px VS Code Breadcrumbs Bar
            let segments = self.breadcrumb_segments(&doc_path);
            let last_idx = segments.len().saturating_sub(1);
            let mut breadcrumbs = div()
                .id("editor-breadcrumbs")
                .w_full()
                .h(px(BREADCRUMB_HEIGHT_PX))
                .px(px(12.0))
                .flex()
                .items_center()
                .gap(px(4.0))
                .bg(rgba_color(theme.editor_bg))
                .overflow_hidden();

            for (i, seg) in segments.into_iter().enumerate() {
                if i > 0 {
                    breadcrumbs = breadcrumbs.child(codicon(
                        icon::CHEVRON_RIGHT,
                        12.0,
                        hsla_color(theme.text_muted),
                    ));
                }
                let is_file = i == last_idx;
                let mut seg_el = div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .text_size(px(TypeScale::TEXT_XS))
                    .text_color(if is_file {
                        rgba_color(theme.text_primary)
                    } else {
                        rgba_color(theme.text_muted)
                    });
                if is_file {
                    seg_el = seg_el.child(codicon(
                        icon::FILE_CODE,
                        14.0,
                        hsla_color(theme.text_muted),
                    ));
                }
                seg_el = seg_el.child(SharedString::from(seg));
                breadcrumbs = breadcrumbs.child(seg_el);
            }

            let focus_handle = self.focus_handle.clone();
            let view_entity = cx.entity();
            let metrics_arc = self.metrics.clone();
            let top_line = self.top_line;
            let scroll_x_px = self.scroll_x_px;
            let theme_copy = theme;
            let is_dark = theme.appearance.is_dark();
            let caret_color = if is_dark {
                rgb(0xAEAFAD)
            } else {
                rgb(0x000000)
            };
            let find_matches = if self.find_open {
                self.find_matches.clone()
            } else {
                Vec::new()
            };
            let find_current = self.find_current;

            let editor_canvas = canvas(
                move |bounds, _window, _cx| {
                    let h: f32 = bounds.size.height.into();
                    let vis = (h / EDITOR_LINE_HEIGHT_PX).ceil().max(1.0) as usize;
                    if let Ok(mut m) = metrics_arc.lock() {
                        m.canvas_bounds = bounds;
                        m.top_line = top_line;
                        m.visible_lines = vis;
                    }
                    (bounds, vis)
                },
                move |bounds, (_prepaint_bounds, visible_lines), window, cx| {
                    // Register real GPUI EntityInputHandler for CJK IME
                    window.handle_input(
                        &focus_handle,
                        ElementInputHandler::new(bounds, view_entity.clone()),
                        cx,
                    );

                    // Paint unified VS Code editor & gutter surface (#1F1F1F / #FFFFFF)
                    window.paint_quad(fill(bounds, rgba_color(theme_copy.editor_bg)));

                    let font_size = px(EDITOR_FONT_SIZE_PX);
                    let line_h = px(EDITOR_LINE_HEIGHT_PX);
                    let max_y: f32 = (bounds.origin.y + bounds.size.height).into();
                    let code_left = bounds.origin.x + px(GUTTER_WIDTH_PX);
                    let code_width = (bounds.size.width - px(GUTTER_WIDTH_PX)).max(px(0.0));
                    let code_clip = Bounds::new(
                        point(code_left, bounds.origin.y),
                        size(code_width, bounds.size.height),
                    );
                    let text_origin_x =
                        bounds.origin.x + px(GUTTER_WIDTH_PX + TEXT_LEFT_PAD_PX - scroll_x_px);

                    let find_match_bg = if is_dark {
                        rgba(0xEA5C0055)
                    } else {
                        rgba(0xEA5C0038)
                    };
                    let find_active_bg = if is_dark {
                        rgba(0x9E6A03CC)
                    } else {
                        rgba(0xEA5C0088)
                    };

                    // Pass 1: Gutter line numbers (never clipped by horizontal scroll)
                    for (idx, (line_no, _, _, _)) in visible_lines_data.iter().enumerate() {
                        let y = bounds.origin.y + px((idx as f32) * EDITOR_LINE_HEIGHT_PX);
                        let y_f32: f32 = y.into();
                        if y_f32 > max_y {
                            break;
                        }

                        if *line_no == caret_line {
                            let line_bg = Bounds::new(point(code_left, y), size(code_width, line_h));
                            window.paint_quad(fill(line_bg, rgba_color(theme_copy.active_line_bg)));
                        }

                        let ln_str = SharedString::from(format!("{}", line_no + 1));
                        let ln_color = if *line_no == caret_line {
                            hsla_color(theme_copy.line_number_active_fg)
                        } else {
                            hsla_color(theme_copy.line_number_fg)
                        };
                        let ln_run = TextRun {
                            len: ln_str.len(),
                            font: mono_font(),
                            color: ln_color,
                            background_color: None,
                            underline: None,
                            strikethrough: None,
                        };
                        let shaped_ln = window
                            .text_system()
                            .shape_line(ln_str, font_size, &[ln_run], None);
                        let ln_x = bounds.origin.x + px(GUTTER_WIDTH_PX - GUTTER_RIGHT_PAD_PX)
                            - shaped_ln.width;
                        let _ = shaped_ln.paint(point(ln_x, y + px(2.0)), line_h, window, cx);
                    }

                    // Pass 2: Horizontally clipped code area (find highlights, selection, text, caret)
                    window.with_content_mask(Some(ContentMask { bounds: code_clip }), |window| {
                        for (idx, (line_no, line_byte_start, text, spans)) in
                            visible_lines_data.iter().enumerate()
                        {
                            let y = bounds.origin.y + px((idx as f32) * EDITOR_LINE_HEIGHT_PX);
                            let y_f32: f32 = y.into();
                            if y_f32 > max_y {
                                break;
                            }

                            let shaped = if !text.is_empty() {
                                let runs = build_line_runs(
                                    text,
                                    *line_byte_start,
                                    spans,
                                    marked_bytes.clone(),
                                    &theme_copy.syntax,
                                    theme_copy.text_primary,
                                    theme_copy.accent,
                                );
                                Some(window.text_system().shape_line(
                                    SharedString::from(text.clone()),
                                    font_size,
                                    &runs,
                                    None,
                                ))
                            } else {
                                None
                            };

                            let line_byte_end = line_byte_start + text.len();

                            // Cmd+F match highlights behind visible matches
                            if !find_matches.is_empty() && !text.is_empty() {
                                for (m_idx, m_range) in find_matches.iter().enumerate() {
                                    if m_range.end <= *line_byte_start
                                        || m_range.start >= line_byte_end
                                    {
                                        continue;
                                    }
                                    let ms = clamp_char_boundary(
                                        text,
                                        m_range.start.saturating_sub(*line_byte_start),
                                    );
                                    let me = clamp_char_boundary(
                                        text,
                                        m_range.end.saturating_sub(*line_byte_start),
                                    );
                                    if let Some(ref s) = shaped {
                                        let x0 = s.x_for_index(ms);
                                        let x1 = s.x_for_index(me);
                                        let w_f32: f32 = (x1 - x0).into();
                                        let bg = if find_current == Some(m_idx) {
                                            find_active_bg
                                        } else {
                                            find_match_bg
                                        };
                                        window.paint_quad(fill(
                                            Bounds::new(
                                                point(text_origin_x + x0, y + px(1.0)),
                                                size(px(w_f32.max(4.0)), line_h - px(2.0)),
                                            ),
                                            bg,
                                        ));
                                    }
                                }
                            }

                            // Selection highlight using real ShapedLine::x_for_index
                            if !selected_bytes.is_empty()
                                && selected_bytes.end > *line_byte_start
                                && selected_bytes.start <= line_byte_end
                            {
                                let sel_s = clamp_char_boundary(
                                    text,
                                    selected_bytes.start.saturating_sub(*line_byte_start),
                                );
                                let sel_e = clamp_char_boundary(
                                    text,
                                    selected_bytes.end.saturating_sub(*line_byte_start),
                                );
                                let (sx_rel, sw) = if let Some(ref s) = shaped {
                                    let x0 = s.x_for_index(sel_s);
                                    let x1 = s.x_for_index(sel_e);
                                    let diff_f32: f32 = (x1 - x0).into();
                                    (x0, px(diff_f32.max(6.0)))
                                } else {
                                    (px(0.0), px(6.0))
                                };
                                window.paint_quad(fill(
                                    Bounds::new(
                                        point(text_origin_x + sx_rel, y),
                                        size(sw, line_h),
                                    ),
                                    rgba_color(theme_copy.selection_bg),
                                ));
                            }

                            // Paint shaped syntax-highlighted line text
                            if let Some(ref s) = shaped {
                                let _ =
                                    s.paint(point(text_origin_x, y + px(2.0)), line_h, window, cx);
                            }

                            // Caret bar using real ShapedLine::x_for_index (zero CJK/ASCII drift)
                            if *line_no == caret_line {
                                let caret_rel = clamp_char_boundary(
                                    text,
                                    caret_byte.saturating_sub(*line_byte_start),
                                );
                                let caret_x_rel = shaped
                                    .as_ref()
                                    .map(|s| s.x_for_index(caret_rel))
                                    .unwrap_or(px(0.0));
                                window.paint_quad(fill(
                                    Bounds::new(
                                        point(text_origin_x + caret_x_rel, y + px(1.0)),
                                        size(px(2.0), line_h - px(2.0)),
                                    ),
                                    caret_color,
                                ));
                            }
                        }
                    });

                    // Pass 3: Subtle VS Code-style vertical scrollbar thumb when total_lines > visible_lines
                    if total_lines > visible_lines {
                        let track_h: f32 = bounds.size.height.into();
                        if track_h > 8.0 {
                            let ratio = (visible_lines as f32 / total_lines as f32).clamp(0.0, 1.0);
                            let thumb_h = (track_h * ratio).clamp(SCROLLBAR_MIN_THUMB_PX, track_h);
                            let max_top = total_lines.saturating_sub(1).max(1) as f32;
                            let progress = (top_line as f32 / max_top).clamp(0.0, 1.0);
                            let thumb_y = bounds.origin.y + px(progress * (track_h - thumb_h));
                            let thumb_x =
                                bounds.origin.x + bounds.size.width - px(SCROLLBAR_WIDTH_PX + 2.0);
                            let thumb_color = if is_dark {
                                rgba(0x79797966) // rgba(121,121,121,0.40)
                            } else {
                                rgba(0x64646459) // rgba(100,100,100,0.35)
                            };
                            window.paint_quad(
                                fill(
                                    Bounds::new(
                                        point(thumb_x, thumb_y),
                                        size(px(SCROLLBAR_WIDTH_PX), px(thumb_h)),
                                    ),
                                    thumb_color,
                                )
                                .corner_radii(px(4.0)),
                            );
                        }
                    }
                },
            )
            .size_full();

            let mut canvas_container = div()
                .id("editor-canvas-container")
                .relative()
                .flex_1()
                .size_full()
                .cursor(CursorStyle::IBeam)
                .on_mouse_down(MouseButton::Left, cx.listener(Self::handle_mouse_down))
                .on_mouse_move(cx.listener(Self::handle_mouse_move))
                .on_mouse_up(MouseButton::Left, cx.listener(Self::handle_mouse_up))
                .on_mouse_up_out(MouseButton::Left, cx.listener(Self::handle_mouse_up))
                .on_scroll_wheel(cx.listener(Self::handle_scroll_wheel))
                .child(editor_canvas);

            if self.find_open {
                canvas_container = canvas_container.child(self.render_find_overlay(cx));
            }

            div()
                .flex_1()
                .size_full()
                .flex()
                .flex_col()
                .child(breadcrumbs)
                .child(canvas_container)
                .into_any_element()
        } else {
            // Authentic Minimal VS Code Empty State
            let is_dark = theme.appearance.is_dark();
            let watermark_color = if is_dark {
                ColorRgba::from_rgba_u32(0xFFFF_FF1A)
            } else {
                ColorRgba::from_rgba_u32(0x0000_0014)
            };

            div()
                .id("editor-empty-state")
                .flex_1()
                .size_full()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(22.0))
                .bg(rgba_color(theme.editor_bg))
                .child(codicon(icon::FILE_CODE, 56.0, hsla_color(watermark_color)))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(10.0))
                        .child(shortcut_hint_row(
                            "Show All Commands",
                            &["⌥", "⌘", "J"],
                            is_dark,
                            theme.text_muted,
                            theme.text_primary,
                        ))
                        .child(shortcut_hint_row(
                            "Go to File",
                            &["⌘", "P"],
                            is_dark,
                            theme.text_muted,
                            theme.text_primary,
                        ))
                        .child(shortcut_hint_row(
                            "Toggle Terminal",
                            &["⌘", "J"],
                            is_dark,
                            theme.text_muted,
                            theme.text_primary,
                        ))
                        .child(shortcut_hint_row(
                            "Toggle AI Chat",
                            &["⌥", "⌘", "B"],
                            is_dark,
                            theme.text_muted,
                            theme.text_primary,
                        )),
                )
                .into_any_element()
        };

        div()
            .id("aexus-editor-view")
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .font(ui_font())
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(theme.editor_bg))
            .child(content)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aexus_contract::ResourceId;

    #[test]
    fn fallback_lexer_highlights_gitignore_swift_toml_and_shell() {
        let gi_comment = lex_fallback_line_spans("# build artifacts", 0, "/repo/.gitignore");
        assert!(gi_comment.iter().any(|s| s.scope == HighlightScope::Comment));

        let gi_neg = lex_fallback_line_spans("!target/*.rs", 10, "/repo/.gitignore");
        assert!(gi_neg.iter().any(|s| s.scope == HighlightScope::Keyword));
        assert!(gi_neg.iter().any(|s| s.scope == HighlightScope::Operator));

        let swift = lex_fallback_line_spans("@MainActor struct AppView { let x = 42 }", 0, "App.swift");
        assert!(swift.iter().any(|s| s.scope == HighlightScope::Attribute));
        assert!(swift.iter().any(|s| s.scope == HighlightScope::Keyword));
        assert!(swift.iter().any(|s| s.scope == HighlightScope::Type));
        assert!(swift.iter().any(|s| s.scope == HighlightScope::Number));

        let toml = lex_fallback_line_spans("version = \"1.0.0\" # semver", 0, "Cargo.toml");
        assert!(toml.iter().any(|s| s.scope == HighlightScope::Property));
        assert!(toml.iter().any(|s| s.scope == HighlightScope::String));
        assert!(toml.iter().any(|s| s.scope == HighlightScope::Comment));

        let sh = lex_fallback_line_spans("export PATH=\"$HOME/bin\"", 0, "deploy.sh");
        assert!(sh.iter().any(|s| s.scope == HighlightScope::Keyword));
        assert!(sh.iter().any(|s| s.scope == HighlightScope::Property));
        assert!(sh.iter().any(|s| s.scope == HighlightScope::String));
    }

    #[test]
    fn word_range_and_boundaries_work_for_identifiers() {
        let buf = TextBuffer::from_content(
            DocumentId::generate(),
            ResourceId::local("/tmp/test.rs"),
            "let hello_world = 123;\n",
        );
        let range = word_range_at(&buf, 6);
        assert_eq!(buf.slice_bytes(range), "hello_world");
        assert_eq!(prev_word_boundary(&buf, 15), 4);
        assert_eq!(next_word_boundary(&buf, 4), 15);
    }

    #[test]
    fn case_insensitive_find_matches_ascii_and_cjk() {
        let matches = find_case_insensitive_matches("Foo bar FOO baz foo", "foo");
        assert_eq!(matches, vec![0..3, 8..11, 16..19]);

        let cjk = find_case_insensitive_matches("你好世界，你好Aexus", "你好");
        assert_eq!(cjk.len(), 2);
        assert_eq!(&"你好世界，你好Aexus"[cjk[0].clone()], "你好");
        assert_eq!(&"你好世界，你好Aexus"[cjk[1].clone()], "你好");
    }
}
