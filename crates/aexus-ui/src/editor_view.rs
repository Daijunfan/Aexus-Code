//! Center Code Editor (99% VS Code Modern) with real CJK IME (`EntityInputHandler`),
//! Tree-sitter Dark+/Light+ highlighting, 22px Breadcrumbs bar, and pixel-exact `ShapedLine`
//! caret/selection/click hit-testing.
//!
//! Features:
//! - Shared 35px Tab Bar lives in `workbench.rs`; this view renders the 22px Breadcrumbs bar
//!   (when a document is open) + full-bleed `#1F1F1F`/`#FFFFFF` code canvas (or minimal VS Code
//!   empty state with monochrome watermark & keycap shortcut hints when no document is open).
//! - Publishes live `(line, col, language, "UTF-8", eol)` to `WorkbenchContext::update_cursor_status`
//!   for the global 22px VS Code Status Bar.
//! - Real `ShapedLine::x_for_index` and `ShapedLine::closest_index_for_x` for zero-drift ASCII &
//!   CJK caret, selection, mouse click, and macOS IME candidate box positioning.
//! - Full 8-method `gpui::EntityInputHandler` with exact UTF-16 <-> UTF-8 byte mapping.

use std::ops::Range;
use std::sync::{Arc, Mutex};

use aexus_contract::{DocumentId, LineEnding};
use aexus_design::geometry::BREADCRUMB_HEIGHT_PX;
use aexus_design::{ColorRgba, SyntaxPalette, TypeScale};
use aexus_doc::{HighlightScope, HighlightSpan};
use gpui::prelude::*;
use gpui::{
    Bounds, ClipboardItem, Context, ElementInputHandler, EntityInputHandler, FocusHandle,
    Focusable, Hsla, KeyDownEvent, MouseButton, MouseDownEvent, Pixels, Point, ScrollWheelEvent,
    ShapedLine, SharedString, TextRun, UTF16Selection, UnderlineStyle, Window, canvas, div,
    fill, point, px, rgb, size,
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
    last_doc_id: Option<DocumentId>,
    last_published_status: Option<(usize, usize, String, String)>,
    metrics: Arc<Mutex<PaintMetrics>>,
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
            last_doc_id: None,
            last_published_status: None,
            metrics: Arc::new(Mutex::new(PaintMetrics::default())),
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
        }
        if let Some(doc_id) = &self.last_doc_id
            && let Some(buf_lock) = self.ctx.docs.get(doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            self.ime.clamp_to_buffer(&buf);
        }
        self.publish_cursor_status();
    }

    fn publish_cursor_status(&mut self) {
        let next = if let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.docs.get(&doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            let (line, col) = buf.byte_to_line_col(self.ime.caret_byte());
            let lang = display_language_name(buf.language_id());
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

    fn handle_key_down(
        &mut self,
        ev: &KeyDownEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.sync_active_doc_state();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.docs.get(&doc_id) else {
            return;
        };

        let mods = &ev.keystroke.modifiers;
        let cmd = mods.platform || mods.control;
        let key = ev.keystroke.key.as_str();

        if cmd {
            match key {
                "s" => {
                    self.save_active(cx);
                    return;
                }
                "z" if mods.shift => {
                    if self.ctx.docs.redo(&doc_id).is_ok() {
                        if let Ok(buf) = buf_lock.read() {
                            self.ime.clamp_to_buffer(&buf);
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
                        self.publish_cursor_status();
                        self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                        cx.notify();
                    }
                    return;
                }
                "c" => {
                    if !self.ime.selected_bytes.is_empty()
                        && let Ok(buf) = buf_lock.read()
                    {
                        let text = buf.slice_bytes(self.ime.selected_bytes.clone());
                        cx.write_to_clipboard(ClipboardItem::new_string(text));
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
                _ => return,
            }
        }

        // If IME composition is active, let EntityInputHandler own text keys
        if self.ime.marked_bytes.is_some() && !matches!(key, "escape") {
            return;
        }

        match key {
            "enter" => {
                let range = self.ime.selected_bytes.clone();
                self.apply_edit_bytes(range, "\n", cx);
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
                    let ch_idx = buf.rope().byte_to_char(caret);
                    let prev_byte = buf.rope().char_to_byte(ch_idx.saturating_sub(1));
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
                    let ch_idx = buf.rope().byte_to_char(caret);
                    let next_byte = buf
                        .rope()
                        .char_to_byte((ch_idx + 1).min(buf.len_chars()));
                    caret..next_byte
                };
                self.apply_edit_bytes(range, "", cx);
            }
            "left" => {
                let Some(buf) = buf_lock.read().ok() else {
                    return;
                };
                let caret = self.ime.caret_byte();
                let ch_idx = buf.rope().byte_to_char(caret);
                let prev = buf.rope().char_to_byte(ch_idx.saturating_sub(1));
                self.ime.set_caret(prev);
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "right" => {
                let Some(buf) = buf_lock.read().ok() else {
                    return;
                };
                let caret = self.ime.caret_byte();
                let ch_idx = buf.rope().byte_to_char(caret);
                let next = buf
                    .rope()
                    .char_to_byte((ch_idx + 1).min(buf.len_chars()));
                self.ime.set_caret(next);
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "up" => {
                let Some(buf) = buf_lock.read().ok() else {
                    return;
                };
                let (line, col) = buf.byte_to_line_col(self.ime.caret_byte());
                let target_line = line.saturating_sub(1);
                let target_byte = buf.line_col_to_byte(target_line, col);
                self.ime.set_caret(target_byte);
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "down" => {
                let Some(buf) = buf_lock.read().ok() else {
                    return;
                };
                let (line, col) = buf.byte_to_line_col(self.ime.caret_byte());
                let target_line = (line + 1).min(buf.len_lines().saturating_sub(1));
                let target_byte = buf.line_col_to_byte(target_line, col);
                self.ime.set_caret(target_byte);
                self.ensure_caret_visible();
                self.publish_cursor_status();
                cx.notify();
            }
            "home" => {
                let Some(buf) = buf_lock.read().ok() else {
                    return;
                };
                let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
                let target = buf.line_col_to_byte(line, 0);
                self.ime.set_caret(target);
                self.publish_cursor_status();
                cx.notify();
            }
            "end" => {
                let Some(buf) = buf_lock.read().ok() else {
                    return;
                };
                let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
                let target = buf.line_col_to_byte(line, usize::MAX);
                self.ime.set_caret(target);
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
        let text_x = (rel_x - GUTTER_WIDTH_PX - TEXT_LEFT_PAD_PX).max(0.0);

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
        window.focus(&self.focus_handle);
        self.sync_active_doc_state();
        let Some(target_byte) = self.hit_test_byte_offset(ev.position, window) else {
            return;
        };
        self.ime.marked_bytes = None;
        self.ime.set_caret(target_byte);
        self.publish_cursor_status();
        cx.notify();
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
        let delta_px: f32 = ev
            .delta
            .pixel_delta(px(EDITOR_LINE_HEIGHT_PX))
            .y
            .into();
        let line_delta = (-delta_px / EDITOR_LINE_HEIGHT_PX).round() as isize;
        if line_delta != 0 {
            let next = (self.top_line as isize + line_delta)
                .clamp(0, total_lines.saturating_sub(1) as isize) as usize;
            if next != self.top_line {
                self.top_line = next;
                cx.notify();
            }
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
}

impl EntityInputHandler for EditorView {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        adjusted_range: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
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

        let x = element_bounds.origin.x + px(GUTTER_WIDTH_PX + TEXT_LEFT_PAD_PX) + x_start;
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

fn display_language_name(lang_id: Option<&str>) -> String {
    match lang_id.unwrap_or("plain") {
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
        "c" => "C",
        "cpp" => "C++",
        "go" => "Go",
        "sql" => "SQL",
        "plain" | "" => "Plain Text",
        other => other,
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
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.sync_active_doc_state();
        let theme = self.ctx.theme();
        let active_doc_id = self.active_doc_id();

        let content = if let Some(doc_id) = active_doc_id
            && let Some(buf_lock) = self.ctx.docs.get(&doc_id)
            && let Some((
                doc_path,
                visible_lines_data,
                caret_line,
                caret_byte,
                marked_bytes,
                selected_bytes,
            )) = buf_lock.read().ok().map(|buf| {
                let total = buf.len_lines().max(1);
                let start_line = self.top_line.min(total.saturating_sub(1));
                let end_line = (start_line + 80).min(total);
                let spans = self
                    .ctx
                    .docs
                    .highlights_for_line_range(&doc_id, start_line..end_line);

                let mut lines_vec = Vec::with_capacity(end_line - start_line);
                for ln in start_line..end_line {
                    let text = buf.line_text(ln).unwrap_or_default();
                    let byte_start = buf.line_byte_range(ln).map(|r| r.start).unwrap_or(0);
                    lines_vec.push((ln, byte_start, text, spans.clone()));
                }
                let cb = self.ime.caret_byte();
                let (cl, _) = buf.byte_to_line_col(cb);
                (
                    buf.resource().path.clone(),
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
            let theme_copy = theme;
            let caret_color = if theme.appearance.is_dark() {
                rgb(0xAEAFAD)
            } else {
                rgb(0x000000)
            };

            let editor_canvas = canvas(
                move |bounds, _window, _cx| {
                    let h: f32 = bounds.size.height.into();
                    let vis = (h / EDITOR_LINE_HEIGHT_PX).ceil().max(1.0) as usize;
                    if let Ok(mut m) = metrics_arc.lock() {
                        m.canvas_bounds = bounds;
                        m.top_line = top_line;
                        m.visible_lines = vis;
                    }
                    bounds
                },
                move |bounds, _prepaint, window, cx| {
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
                    let text_origin_x = bounds.origin.x + px(GUTTER_WIDTH_PX + TEXT_LEFT_PAD_PX);

                    for (idx, (line_no, line_byte_start, text, spans)) in
                        visible_lines_data.iter().enumerate()
                    {
                        let y = bounds.origin.y + px((idx as f32) * EDITOR_LINE_HEIGHT_PX);
                        let y_f32: f32 = y.into();
                        if y_f32 > max_y {
                            break;
                        }

                        // Subtle VS Code active line highlight
                        if *line_no == caret_line {
                            let line_bg = Bounds::new(
                                point(bounds.origin.x + px(GUTTER_WIDTH_PX), y),
                                size(bounds.size.width - px(GUTTER_WIDTH_PX), line_h),
                            );
                            window.paint_quad(fill(line_bg, rgba_color(theme_copy.active_line_bg)));
                        }

                        // Right-aligned line number in 56px gutter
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

                        // Shape syntax-highlighted + IME-underlined line text once for exact metrics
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

                        // Selection highlight using real ShapedLine::x_for_index
                        let line_byte_end = line_byte_start + text.len();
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
                                Bounds::new(point(text_origin_x + sx_rel, y), size(sw, line_h)),
                                rgba_color(theme_copy.selection_bg),
                            ));
                        }

                        // Paint shaped syntax-highlighted line text
                        if let Some(ref s) = shaped {
                            let _ = s.paint(point(text_origin_x, y + px(2.0)), line_h, window, cx);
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
                },
            )
            .size_full();

            div()
                .flex_1()
                .size_full()
                .flex()
                .flex_col()
                .child(breadcrumbs)
                .child(
                    div()
                        .id("editor-canvas-container")
                        .flex_1()
                        .size_full()
                        .on_mouse_down(MouseButton::Left, cx.listener(Self::handle_mouse_down))
                        .on_scroll_wheel(cx.listener(Self::handle_scroll_wheel))
                        .child(editor_canvas),
                )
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
