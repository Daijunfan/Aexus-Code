//! Center Code Editor with real CJK IME (`EntityInputHandler`) and Tree-sitter highlighting.
//!
//! Features:
//! - 32px tab bar with open tabs from `DocumentStore`, dirty dot, close `×`, and quick view switcher.
//! - Virtualized canvas viewport painting line-number gutter, syntax-highlighted `TextRun`s
//!   via `aexus_doc::DocumentStore::highlights_for_line_range` + `SyntaxPalette`, active-line
//!   highlight, caret, selection, and underlined CJK IME composition preedit text.
//! - Full 8-method `gpui::EntityInputHandler` with exact UTF-16 <-> UTF-8 byte mapping and
//!   accurate `bounds_for_range` for the native macOS IME candidate box.
//! - Keyboard editing (Enter, Backspace, Delete, Tab, Arrows, ⌘S, ⌘Z/⇧⌘Z, ⌘C/⌘V) + mouse click
//!   caret positioning + bottom status strip.

use std::ops::Range;
use std::sync::{Arc, Mutex};

use aexus_contract::{CenterViewKind, DocumentId, SurfaceId};
use aexus_design::{
    Radii, STATUS_STRIP_HEIGHT_PX, SyntaxPalette, TAB_BAR_HEIGHT_PX, TypeScale,
};
use aexus_doc::{HighlightScope, HighlightSpan};
use aexus_surface::SURFACE_WELCOME_ID;
use gpui::prelude::*;
use gpui::{
    Bounds, ClipboardItem, Context, ElementInputHandler, EntityInputHandler, FocusHandle,
    Focusable, KeyDownEvent, MouseButton, MouseDownEvent, Pixels, Point, ScrollWheelEvent,
    SharedString, Size, TextRun, UTF16Selection, UnderlineStyle, Window, canvas, div, fill, point,
    px, size,
};

use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::ime::{EditorImeState, relative_utf16_to_byte};
use crate::theme::{hsla_color, mono_font, rgba_color, ui_font};

const EDITOR_FONT_SIZE_PX: f32 = 13.0;
const EDITOR_LINE_HEIGHT_PX: f32 = 20.0;
const GUTTER_WIDTH_PX: f32 = 54.0;
const TEXT_LEFT_PAD_PX: f32 = 10.0;
const CHAR_CELL_ESTIMATE_PX: f32 = 7.8;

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
    status_notice: Option<String>,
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
            status_notice: None,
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
        if self.ctx.docs.edit(&doc_id, byte_range.clone(), replacement).is_ok() {
            let new_caret = byte_range.start + replacement.len();
            self.ime.set_caret(new_caret);
            self.ime.marked_bytes = None;
            self.ensure_caret_visible();
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
        }
    }

    fn save_active(&mut self, cx: &mut Context<Self>) {
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let outcome = self.ctx.docs.save_local(&doc_id, false);
        if outcome.ok {
            self.status_notice = Some("Saved".to_owned());
        } else {
            self.status_notice = Some(
                outcome
                    .error
                    .unwrap_or_else(|| "Save failed".to_owned()),
            );
        }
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
                cx.notify();
            }
            "home" => {
                let Some(buf) = buf_lock.read().ok() else {
                    return;
                };
                let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
                let target = buf.line_col_to_byte(line, 0);
                self.ime.set_caret(target);
                cx.notify();
            }
            "end" => {
                let Some(buf) = buf_lock.read().ok() else {
                    return;
                };
                let (line, _) = buf.byte_to_line_col(self.ime.caret_byte());
                let target = buf.line_col_to_byte(line, usize::MAX);
                self.ime.set_caret(target);
                cx.notify();
            }
            _ => {}
        }
    }

    fn handle_mouse_down(
        &mut self,
        ev: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        window.focus(&self.focus_handle);
        self.sync_active_doc_state();
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.docs.get(&doc_id) else {
            return;
        };
        let metrics = self.metrics.lock().map(|m| m.clone()).unwrap_or_default();
        let rel_x: f32 = (ev.position.x - metrics.canvas_bounds.origin.x).into();
        let rel_y: f32 = (ev.position.y - metrics.canvas_bounds.origin.y).into();

        let line_offset = (rel_y.max(0.0) / EDITOR_LINE_HEIGHT_PX).floor() as usize;
        let line = metrics.top_line + line_offset;
        let text_x = (rel_x - GUTTER_WIDTH_PX - TEXT_LEFT_PAD_PX).max(0.0);
        let col = (text_x / CHAR_CELL_ESTIMATE_PX).round() as usize;

        let Some(target_byte) = buf_lock
            .read()
            .ok()
            .map(|buf| buf.line_col_to_byte(line, col))
        else {
            return;
        };
        self.ime.marked_bytes = None;
        self.ime.set_caret(target_byte);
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
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
        }
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        element_bounds: Bounds<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.docs.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        let start_byte = buf.utf16_to_byte(range_utf16.start);
        let (line, col) = buf.byte_to_line_col(start_byte);
        let vis_row = line.saturating_sub(self.top_line);
        let x = element_bounds.origin.x
            + px(GUTTER_WIDTH_PX + TEXT_LEFT_PAD_PX + (col as f32) * CHAR_CELL_ESTIMATE_PX);
        let y = element_bounds.origin.y + px((vis_row as f32) * EDITOR_LINE_HEIGHT_PX);
        Some(Bounds::new(
            point(x, y),
            size(px(CHAR_CELL_ESTIMATE_PX.max(8.0)), px(EDITOR_LINE_HEIGHT_PX)),
        ))
    }

    fn character_index_for_point(
        &mut self,
        point_px: Point<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        let doc_id = self.active_doc_id()?;
        let buf_lock = self.ctx.docs.get(&doc_id)?;
        let buf = buf_lock.read().ok()?;
        let metrics = self.metrics.lock().ok()?;
        let rel_x: f32 = (point_px.x - metrics.canvas_bounds.origin.x).into();
        let rel_y: f32 = (point_px.y - metrics.canvas_bounds.origin.y).into();
        let line = metrics.top_line + (rel_y.max(0.0) / EDITOR_LINE_HEIGHT_PX).floor() as usize;
        let col = ((rel_x - GUTTER_WIDTH_PX - TEXT_LEFT_PAD_PX).max(0.0) / CHAR_CELL_ESTIMATE_PX)
            .round() as usize;
        let byte_off = buf.line_col_to_byte(line, col);
        Some(buf.byte_to_utf16(byte_off))
    }
}

fn scope_color(scope: HighlightScope, palette: &SyntaxPalette, fallback: aexus_design::ColorRgba) -> gpui::Hsla {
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
        HighlightScope::Heading | HighlightScope::Strong => palette.keyword,
        HighlightScope::Emphasis | HighlightScope::Link => palette.type_name,
        HighlightScope::Code => palette.string,
    };
    let _ = fallback;
    hsla_color(c)
}

fn build_line_runs(
    line_text: &str,
    line_byte_start: usize,
    spans: &[HighlightSpan],
    marked_range: Option<Range<usize>>,
    palette: &SyntaxPalette,
    default_fg: aexus_design::ColorRgba,
    underline_color: aexus_design::ColorRgba,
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
            .map(|sp| scope_color(sp.scope, palette, default_fg))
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

impl Render for EditorView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.sync_active_doc_state();
        let theme = self.ctx.theme();
        let tabs = self.ctx.docs.list_tabs();
        let active_doc_id = self.active_doc_id();

        // Top 32px Tab Bar + Quick Center View Switcher
        let mut tab_bar = div()
            .id("editor-tab-bar")
            .w_full()
            .h(px(TAB_BAR_HEIGHT_PX))
            .flex()
            .items_center()
            .justify_between()
            .bg(rgba_color(theme.surface_1))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle));

        let mut tabs_strip = div()
            .id("editor-tabs-strip")
            .flex_1()
            .h_full()
            .flex()
            .items_center()
            .overflow_hidden();

        for (idx, tab) in tabs.iter().enumerate() {
            let doc_id_select = tab.document_id.clone();
            let doc_id_close = tab.document_id.clone();
            let active = tab.active;
            tabs_strip = tabs_strip.child(
                div()
                    .id(SharedString::from(format!("editor-tab-{idx}")))
                    .cursor_pointer()
                    .h_full()
                    .px(px(10.0))
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .bg(if active {
                        rgba_color(theme.editor_bg)
                    } else {
                        rgba_color(theme.surface_1)
                    })
                    .border_r_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _window, cx| {
                            let _ = this.ctx.docs.set_active(&doc_id_select);
                            this.ctx.set_center_view(CenterViewKind::Editor);
                            this.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                            cx.notify();
                        }),
                    )
                    .child(
                        div()
                            .text_size(px(TypeScale::TEXT_XS))
                            .text_color(if active {
                                rgba_color(theme.text_strong)
                            } else {
                                rgba_color(theme.text_muted)
                            })
                            .child(SharedString::from(tab.title.clone())),
                    )
                    .when(tab.dirty, |el| {
                        el.child(
                            div()
                                .w(px(6.0))
                                .h(px(6.0))
                                .rounded(px(Radii::PILL))
                                .bg(rgba_color(theme.accent)),
                        )
                    })
                    .child(
                        div()
                            .id(SharedString::from(format!("editor-tab-close-{idx}")))
                            .cursor_pointer()
                            .px(px(3.0))
                            .rounded(px(Radii::XS))
                            .hover(|s| s.bg(rgba_color(theme.hover_bg)))
                            .text_size(px(TypeScale::TEXT_XS))
                            .text_color(rgba_color(theme.text_muted))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _ev, _window, cx| {
                                    cx.stop_propagation();
                                    let _ = this.ctx.docs.close(&doc_id_close);
                                    this.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                                    cx.notify();
                                }),
                            )
                            .child("×"),
                    ),
            );
        }

        // Quick view pills on right side of tab bar
        let view_pills = div()
            .flex()
            .items_center()
            .gap(px(4.0))
            .px(px(8.0))
            .child(self.quick_view_pill("qv-diff", "Multibuffer Diff", CenterViewKind::Multibuffer, cx))
            .child(self.quick_view_pill("qv-cloud", "Cloud Hosts", CenterViewKind::CloudHosts, cx))
            .child(self.quick_view_pill(
                "qv-surface",
                "Surface",
                CenterViewKind::Surface {
                    surface_id: SurfaceId::new(SURFACE_WELCOME_ID),
                },
                cx,
            ));

        tab_bar = tab_bar.child(tabs_strip).child(view_pills);

        // Prepare canvas snapshot for active document
        let (body, status_text) = if let Some(doc_id) = active_doc_id
            && let Some(buf_lock) = self.ctx.docs.get(&doc_id)
            && let Some((
                visible_lines_data,
                total_lines,
                caret_line,
                caret_col,
                revision,
                dirty,
                lang_label,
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
                let (cl, cc) = buf.byte_to_line_col(self.ime.caret_byte());
                (
                    lines_vec,
                    total,
                    cl,
                    cc,
                    buf.revision(),
                    buf.is_dirty(),
                    buf.language_id().unwrap_or("plain").to_owned(),
                    self.ime.marked_bytes.clone(),
                    self.ime.selected_bytes.clone(),
                )
            })
        {

            let focus_handle = self.focus_handle.clone();
            let view_entity = cx.entity();
            let metrics_arc = self.metrics.clone();
            let top_line = self.top_line;
            let theme_copy = theme;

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

                    // Paint editor background & gutter background
                    window.paint_quad(fill(bounds, rgba_color(theme_copy.editor_bg)));
                    let gutter_bounds = Bounds::new(
                        bounds.origin,
                        Size::new(px(GUTTER_WIDTH_PX), bounds.size.height),
                    );
                    window.paint_quad(fill(gutter_bounds, rgba_color(theme_copy.surface_1)));

                    let font_size = px(EDITOR_FONT_SIZE_PX);
                    let line_h = px(EDITOR_LINE_HEIGHT_PX);
                    let max_y: f32 = (bounds.origin.y + bounds.size.height).into();

                    for (idx, (line_no, line_byte_start, text, spans)) in
                        visible_lines_data.iter().enumerate()
                    {
                        let y = bounds.origin.y + px((idx as f32) * EDITOR_LINE_HEIGHT_PX);
                        let y_f32: f32 = y.into();
                        if y_f32 > max_y {
                            break;
                        }

                        // Active line highlight
                        if *line_no == caret_line {
                            let line_bg = Bounds::new(
                                point(bounds.origin.x + px(GUTTER_WIDTH_PX), y),
                                size(bounds.size.width - px(GUTTER_WIDTH_PX), line_h),
                            );
                            window.paint_quad(fill(line_bg, rgba_color(theme_copy.hover_bg)));
                        }

                        // Line number in gutter
                        let ln_str = SharedString::from(format!("{:>4}", line_no + 1));
                        let ln_color = if *line_no == caret_line {
                            hsla_color(theme_copy.line_number_active)
                        } else {
                            hsla_color(theme_copy.line_number)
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
                        let _ = shaped_ln.paint(
                            point(bounds.origin.x + px(8.0), y + px(2.0)),
                            line_h,
                            window,
                            cx,
                        );

                        // Selection highlight on this line
                        let line_byte_end = line_byte_start + text.len();
                        if !selected_bytes.is_empty()
                            && selected_bytes.end > *line_byte_start
                            && selected_bytes.start < line_byte_end
                        {
                            let sel_s = selected_bytes.start.saturating_sub(*line_byte_start);
                            let sel_e = (selected_bytes.end - line_byte_start).min(text.len());
                            let col_s = text[..sel_s.min(text.len())].chars().count();
                            let col_e = text[..sel_e.min(text.len())].chars().count();
                            let sx = bounds.origin.x
                                + px(GUTTER_WIDTH_PX
                                    + TEXT_LEFT_PAD_PX
                                    + (col_s as f32) * CHAR_CELL_ESTIMATE_PX);
                            let sw = px(((col_e.saturating_sub(col_s)).max(1) as f32)
                                * CHAR_CELL_ESTIMATE_PX);
                            window.paint_quad(fill(
                                Bounds::new(point(sx, y), size(sw, line_h)),
                                rgba_color(theme_copy.selection_bg),
                            ));
                        }

                        // Syntax-highlighted + IME-underlined line text
                        if !text.is_empty() {
                            let runs = build_line_runs(
                                text,
                                *line_byte_start,
                                spans,
                                marked_bytes.clone(),
                                &theme_copy.syntax,
                                theme_copy.text_primary,
                                theme_copy.accent,
                            );
                            let shaped = window.text_system().shape_line(
                                SharedString::from(text.clone()),
                                font_size,
                                &runs,
                                None,
                            );
                            let _ = shaped.paint(
                                point(
                                    bounds.origin.x + px(GUTTER_WIDTH_PX + TEXT_LEFT_PAD_PX),
                                    y + px(2.0),
                                ),
                                line_h,
                                window,
                                cx,
                            );
                        }

                        // Caret bar
                        if *line_no == caret_line {
                            let cx_px = bounds.origin.x
                                + px(GUTTER_WIDTH_PX
                                    + TEXT_LEFT_PAD_PX
                                    + (caret_col as f32) * CHAR_CELL_ESTIMATE_PX);
                            window.paint_quad(fill(
                                Bounds::new(point(cx_px, y + px(1.0)), size(px(2.0), line_h - px(2.0))),
                                rgba_color(theme_copy.accent),
                            ));
                        }
                    }
                },
            )
            .size_full();

            let status = format!(
                "{lang_label}  ·  Ln {}, Col {}  ·  {total_lines} lines  ·  UTF-8  ·  rev {revision}  ·  {}{}",
                caret_line + 1,
                caret_col + 1,
                if dirty { "Modified" } else { "Saved" },
                self.status_notice
                    .as_deref()
                    .map(|n| format!("  ·  {n}"))
                    .unwrap_or_default()
            );

            (
                div()
                    .id("editor-canvas-container")
                    .flex_1()
                    .size_full()
                    .on_mouse_down(MouseButton::Left, cx.listener(Self::handle_mouse_down))
                    .on_scroll_wheel(cx.listener(Self::handle_scroll_wheel))
                    .child(editor_canvas)
                    .into_any_element(),
                status,
            )
        } else {
            (
                div()
                    .flex_1()
                    .size_full()
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(px(8.0))
                    .bg(rgba_color(theme.editor_bg))
                    .child(
                        div()
                            .text_size(px(TypeScale::TEXT_LG))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_strong))
                            .child("Aexus Code"),
                    )
                    .child(
                        div()
                            .text_size(px(TypeScale::TEXT_SM))
                            .text_color(rgba_color(theme.text_muted))
                            .child("Select a file from the left Explorer or press ⌥⌘J / ⌘P to open."),
                    )
                    .into_any_element(),
                "No open document  ·  UTF-8".to_owned(),
            )
        };

        // Bottom status strip
        let status_strip = div()
            .w_full()
            .h(px(STATUS_STRIP_HEIGHT_PX))
            .px(px(10.0))
            .flex()
            .items_center()
            .justify_between()
            .bg(rgba_color(theme.status_strip_bg))
            .border_t_1()
            .border_color(rgba_color(theme.border_subtle))
            .text_size(px(TypeScale::TEXT_2XS))
            .text_color(rgba_color(theme.text_muted))
            .child(SharedString::from(status_text))
            .child("IME Ready · ⌘S Save · ⌘Z Undo");

        div()
            .id("aexus-editor-view")
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .font(ui_font())
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(theme.editor_bg))
            .child(tab_bar)
            .child(body)
            .child(status_strip)
    }
}

impl EditorView {
    fn quick_view_pill(
        &self,
        id: &'static str,
        label: &'static str,
        target: CenterViewKind,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let theme = self.ctx.theme();
        div()
            .id(id)
            .cursor_pointer()
            .px(px(7.0))
            .py(px(2.0))
            .rounded(px(Radii::SM))
            .bg(rgba_color(theme.surface_sunken))
            .hover(|s| s.bg(rgba_color(theme.surface_2)))
            .border_1()
            .border_color(rgba_color(theme.border_hairline))
            .text_size(px(TypeScale::TEXT_2XS))
            .text_color(rgba_color(theme.text_secondary))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, _window, cx| {
                    if let CenterViewKind::Surface { ref surface_id } = target
                        && let Ok(mut host) = this.ctx.surfaces.lock()
                    {
                        let _ = host.mount(surface_id);
                    }
                    this.ctx.set_center_view(target.clone());
                    cx.notify();
                }),
            )
            .child(label)
    }
}
