//! Reusable commercial-grade single-line VS Code `NativeTextInput` GPUI entity.
//!
//! Eliminates all 6 duplicated inline IME/text-input implementations across `aexus-ui`:
//! full `EntityInputHandler` CJK Pinyin IME (underlined marked text + `Esc` rollback),
//! horizontal viewport scroll-follow, click/drag caret & selection (`exact_byte_for_x`),
//! word nav, `⌘A/C/V/X`, `Enter`/`Esc` callbacks + `EventEmitter`, and VS Code input styling.

mod render;
mod state;

use std::ops::Range;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aexus_design::ThemeTokens;
use gpui::{
    App, AsyncApp, Bounds, ClipboardItem, Context, EntityInputHandler, EventEmitter, FocusHandle,
    Focusable, Font, Hsla, KeyDownEvent, Pixels, Point, SharedString, Subscription, Task, TextRun,
    UTF16Selection, UnderlineStyle, Window, point, px, size,
};

use crate::theme::{mono_font, ui_font, zoom_from_window};
use crate::ui_utils::clamp_char_boundary;

pub use state::{TextInputState, exact_byte_for_x};

const CARET_BLINK_INTERVAL_MS: u64 = 530;
const CARET_SOLID_GRACE_MS: u64 = 480;

/// Events emitted by [`NativeTextInput`] via `cx.subscribe(...)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TextInputEvent {
    Changed(String),
    Submitted(String),
    Cancelled,
    Focused,
    Blurred,
}

/// Visual & behavioral configuration for [`NativeTextInput`].
#[derive(Clone, Debug)]
pub struct TextInputOptions {
    pub id: SharedString,
    pub debug_selector: Option<String>,
    pub placeholder: SharedString,
    pub leading_icon: Option<&'static str>,
    pub monospace: bool,
    pub height_px: f32,
    pub font_size_px: f32,
    pub radius_px: f32,
    pub show_clear_button: bool,
    pub select_all_on_focus: bool,
    /// Let the containing overlay handle Escape after IME composition has ended.
    pub bubble_escape: bool,
}

impl Default for TextInputOptions {
    fn default() -> Self {
        Self {
            id: "native-text-input".into(),
            debug_selector: None,
            placeholder: SharedString::default(),
            leading_icon: None,
            monospace: false,
            height_px: 24.0,
            font_size_px: 12.0,
            radius_px: 4.0,
            show_clear_button: false,
            select_all_on_focus: false,
            bubble_escape: false,
        }
    }
}

impl TextInputOptions {
    pub fn new(id: impl Into<SharedString>) -> Self {
        Self {
            id: id.into(),
            ..Self::default()
        }
    }

    /// Preset for inline tree/tab rename (`20px` height, `2px` radius, selects all on focus).
    pub fn inline_rename(id: impl Into<SharedString>) -> Self {
        Self {
            id: id.into(),
            height_px: 20.0,
            font_size_px: 12.5,
            radius_px: 2.0,
            select_all_on_focus: true,
            ..Self::default()
        }
    }

    pub fn placeholder(mut self, text: impl Into<SharedString>) -> Self {
        self.placeholder = text.into();
        self
    }
    pub fn leading_icon(mut self, path: &'static str) -> Self {
        self.leading_icon = Some(path);
        self
    }
    pub fn monospace(mut self, mono: bool) -> Self {
        self.monospace = mono;
        self
    }
    pub fn height_px(mut self, h: f32) -> Self {
        self.height_px = h;
        self
    }
    pub fn radius_px(mut self, r: f32) -> Self {
        self.radius_px = r;
        self
    }
    pub fn show_clear_button(mut self, show: bool) -> Self {
        self.show_clear_button = show;
        self
    }
    pub fn bubble_escape(mut self, bubble: bool) -> Self {
        self.bubble_escape = bubble;
        self
    }
    pub fn debug_selector(mut self, selector: impl Into<String>) -> Self {
        self.debug_selector = Some(selector.into());
        self
    }
}

fn plain_run(len: usize, font: Font, color: Hsla, underline: Option<UnderlineStyle>) -> TextRun {
    TextRun {
        len,
        font,
        color,
        background_color: None,
        underline,
        strikethrough: None,
    }
}

type ChangeCallback = Box<dyn Fn(&str, &mut Window, &mut App) + 'static>;
type CancelCallback = Box<dyn Fn(&mut Window, &mut App) + 'static>;

/// Commercial-grade reusable VS Code single-line text input GPUI entity.
pub struct NativeTextInput {
    focus_handle: FocusHandle,
    options: TextInputOptions,
    state: TextInputState,
    undo_history: Vec<TextInputState>,
    redo_history: Vec<TextInputState>,
    theme: ThemeTokens,
    theme_provider: Option<Arc<dyn Fn() -> ThemeTokens + Send + Sync>>,
    text_bounds: Arc<Mutex<Option<Bounds<Pixels>>>>,
    scroll_x: Arc<Mutex<f32>>,
    dragging_selection: bool,
    input_handler_active: Arc<AtomicBool>,
    caret_visible: bool,
    last_edit_at: Instant,
    blink_task: Option<Task<()>>,
    window_subs_bound: bool,
    _subs: Vec<Subscription>,
    on_change: Option<ChangeCallback>,
    on_submit: Option<ChangeCallback>,
    on_cancel: Option<CancelCallback>,
}

impl EventEmitter<TextInputEvent> for NativeTextInput {}

impl Focusable for NativeTextInput {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl NativeTextInput {
    pub fn new(options: TextInputOptions, theme: ThemeTokens, cx: &mut Context<Self>) -> Self {
        Self {
            focus_handle: cx.focus_handle(),
            options,
            state: TextInputState::default(),
            undo_history: Vec::new(),
            redo_history: Vec::new(),
            theme,
            theme_provider: None,
            text_bounds: Arc::new(Mutex::new(None)),
            scroll_x: Arc::new(Mutex::new(0.0)),
            dragging_selection: false,
            input_handler_active: Arc::new(AtomicBool::new(false)),
            caret_visible: true,
            last_edit_at: Instant::now(),
            blink_task: None,
            window_subs_bound: false,
            _subs: Vec::new(),
            on_change: None,
            on_submit: None,
            on_cancel: None,
        }
    }

    pub fn with_initial_text(mut self, text: impl Into<String>) -> Self {
        self.state = TextInputState::new(text);
        self
    }

    pub fn with_theme_provider(
        mut self,
        provider: Arc<dyn Fn() -> ThemeTokens + Send + Sync>,
    ) -> Self {
        self.theme_provider = Some(provider);
        self
    }

    pub fn on_change(mut self, f: impl Fn(&str, &mut Window, &mut App) + 'static) -> Self {
        self.on_change = Some(Box::new(f));
        self
    }

    pub fn on_submit(mut self, f: impl Fn(&str, &mut Window, &mut App) + 'static) -> Self {
        self.on_submit = Some(Box::new(f));
        self
    }

    pub fn on_cancel(mut self, f: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.on_cancel = Some(Box::new(f));
        self
    }

    pub fn text(&self) -> &str {
        &self.state.text
    }
    pub fn state(&self) -> &TextInputState {
        &self.state
    }
    pub fn set_text(&mut self, text: impl Into<String>, cx: &mut Context<Self>) {
        self.state.set_text(text);
        self.undo_history.clear();
        self.redo_history.clear();
        self.touch_caret();
        cx.notify();
    }
    pub fn clear(&mut self, cx: &mut Context<Self>) {
        self.state.clear();
        self.undo_history.clear();
        self.redo_history.clear();
        self.touch_caret();
        if let Ok(mut g) = self.scroll_x.lock() {
            *g = 0.0;
        }
        cx.notify();
    }
    pub fn select_all(&mut self, cx: &mut Context<Self>) {
        self.state.select_all();
        self.touch_caret();
        cx.notify();
    }
    /// Select a byte range without modifying text; invalid UTF-8 boundaries are clamped.
    pub fn select_range(&mut self, range: Range<usize>, cx: &mut Context<Self>) {
        let start = clamp_char_boundary(&self.state.text, range.start);
        let end = clamp_char_boundary(&self.state.text, range.end).max(start);
        self.state.clear_marked_only();
        // An explicit selection takes precedence over inline rename's default select-all.
        self.options.select_all_on_focus = false;
        self.state.set_caret(start, false);
        self.state.set_caret(end, true);
        self.touch_caret();
        cx.notify();
    }
    pub fn set_theme(&mut self, theme: ThemeTokens, cx: &mut Context<Self>) {
        self.theme = theme;
        cx.notify();
    }
    pub fn set_placeholder(&mut self, placeholder: impl Into<SharedString>, cx: &mut Context<Self>) {
        self.options.placeholder = placeholder.into();
        cx.notify();
    }
    pub fn focus(&self, window: &mut Window) {
        window.focus(&self.focus_handle);
    }
    pub fn is_focused(&self, window: &Window) -> bool {
        self.focus_handle.is_focused(window)
    }

    fn active_theme(&self) -> ThemeTokens {
        self.theme_provider
            .as_ref()
            .map(|p| (p)())
            .unwrap_or(self.theme)
    }

    fn touch_caret(&mut self) {
        self.caret_visible = true;
        self.last_edit_at = Instant::now();
    }

    fn ensure_blink_timer(&mut self, cx: &mut Context<Self>) {
        if self.blink_task.is_some() {
            return;
        }
        self.blink_task = Some(cx.spawn(async move |this, cx: &mut AsyncApp| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(CARET_BLINK_INTERVAL_MS))
                    .await;
                let keep = this
                    .update(cx, |view, cx| {
                        if view.last_edit_at.elapsed()
                            >= Duration::from_millis(CARET_SOLID_GRACE_MS)
                        {
                            view.caret_visible = !view.caret_visible;
                            cx.notify();
                        }
                    })
                    .is_ok();
                if !keep {
                    break;
                }
            }
        }));
    }

    fn stop_blink_timer(&mut self) {
        self.blink_task = None;
        self.caret_visible = true;
    }

    fn fire_changed(&self, window: &mut Window, cx: &mut Context<Self>) {
        cx.emit(TextInputEvent::Changed(self.state.text.clone()));
        if let Some(ref cb) = self.on_change {
            (cb)(&self.state.text, window, cx);
        }
    }

    fn committed_snapshot(&self) -> TextInputState {
        let mut snapshot = self.state.clone();
        snapshot.rollback_ime_preedit();
        snapshot
    }

    fn remember_edit(&mut self, before: TextInputState) {
        if before.text == self.state.text {
            return;
        }
        const MAX_HISTORY: usize = 128;
        if self.undo_history.len() == MAX_HISTORY {
            self.undo_history.remove(0);
        }
        self.undo_history.push(before);
        self.redo_history.clear();
    }

    fn edit_text(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        edit: impl FnOnce(&mut TextInputState) -> bool,
    ) {
        let before = self.committed_snapshot();
        if edit(&mut self.state) {
            self.remember_edit(before);
            self.touch_caret();
            self.fire_changed(window, cx);
            cx.notify();
        }
    }

    fn commit_marked_text(&mut self) {
        if self.state.marked.is_some() {
            let before = self.committed_snapshot();
            self.state.clear_marked_only();
            self.remember_edit(before);
        }
    }

    fn copy_selection(&self, cx: &mut Context<Self>) {
        let selected = self.state.selected_text();
        if !selected.is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(selected.to_owned()));
        }
    }

    fn cut_selection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let selected = self.state.selected_text().to_owned();
        if !selected.is_empty() {
            cx.write_to_clipboard(ClipboardItem::new_string(selected));
            self.edit_text(window, cx, |state| state.backspace(false, false));
        }
    }

    fn paste_selection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(clip) = cx.read_from_clipboard().and_then(|item| item.text()) {
            self.edit_text(window, cx, |state| state.insert_str(&clip));
        }
    }

    fn undo_or_redo(&mut self, redo: bool, window: &mut Window, cx: &mut Context<Self>) {
        let next = if redo { self.redo_history.pop() } else { self.undo_history.pop() };
        let Some(next) = next else { return };
        let previous = std::mem::replace(&mut self.state, next);
        if redo {
            self.undo_history.push(previous);
        } else {
            self.redo_history.push(previous);
        }
        self.touch_caret();
        self.fire_changed(window, cx);
        cx.notify();
    }

    fn byte_offset_for_mouse_x(&self, mouse_x: Pixels, window: &mut Window) -> usize {
        if self.state.text.is_empty() {
            return 0;
        }
        let Some(bounds) = self.text_bounds.lock().ok().and_then(|g| *g) else {
            return self.state.text.len();
        };
        let scroll_x = self.scroll_x.lock().ok().map(|g| *g).unwrap_or(0.0);
        let rel_x = px((f32::from(mouse_x) - f32::from(bounds.origin.x) + scroll_x).max(0.0));
        let z = zoom_from_window(window).max(0.5);
        let font = if self.options.monospace {
            mono_font()
        } else {
            ui_font()
        };
        let shaped = window.text_system().shape_line(
            SharedString::from(self.state.text.clone()),
            px(self.options.font_size_px * z),
            &[plain_run(self.state.text.len(), font, Hsla::default(), None)],
            None,
        );
        exact_byte_for_x(&shaped, &self.state.text, rel_x)
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.touch_caret();
        let mods = ev.keystroke.modifiers;
        let key = ev.keystroke.key.as_str();
        let primary = if cfg!(target_os = "macos") {
            mods.platform && !mods.control
        } else {
            mods.control && !mods.platform
        };

        if self.state.marked.is_some() {
            // Composition navigation must not activate an enclosing palette/dialog.
            // Ordinary text stays with the platform input handler.
            if key == "escape" {
                cx.stop_propagation();
                if self.state.rollback_ime_preedit() {
                    self.fire_changed(window, cx);
                    cx.notify();
                }
            } else if matches!(
                key,
                "enter" | "up" | "down" | "left" | "right" | "pageup" | "pagedown"
                    | "home" | "end" | "backspace" | "delete"
            ) || (mods.control && matches!(key, "n" | "p"))
            {
                cx.stop_propagation();
            }
            return;
        }

        if primary && !mods.alt {
            match key {
                "a" if !mods.shift => {
                    cx.stop_propagation();
                    self.state.select_all();
                    cx.notify();
                    return;
                }
                "c" if !mods.shift => {
                    cx.stop_propagation();
                    self.copy_selection(cx);
                    return;
                }
                "x" if !mods.shift => {
                    cx.stop_propagation();
                    self.cut_selection(window, cx);
                    return;
                }
                "v" if !mods.shift => {
                    cx.stop_propagation();
                    self.paste_selection(window, cx);
                    return;
                }
                "z" => {
                    cx.stop_propagation();
                    self.undo_or_redo(mods.shift, window, cx);
                    return;
                }
                "y" if !cfg!(target_os = "macos") && !mods.shift => {
                    cx.stop_propagation();
                    self.undo_or_redo(true, window, cx);
                    return;
                }
                "left" if cfg!(target_os = "macos") => {
                    cx.stop_propagation();
                    self.state.set_caret(0, mods.shift);
                    cx.notify();
                    return;
                }
                "right" if cfg!(target_os = "macos") => {
                    cx.stop_propagation();
                    let n = self.state.text.len();
                    self.state.set_caret(n, mods.shift);
                    cx.notify();
                    return;
                }
                "backspace" if cfg!(target_os = "macos") => {
                    cx.stop_propagation();
                    self.edit_text(window, cx, |state| state.backspace(true, false));
                    return;
                }
                // On non-macOS, Ctrl+arrows/backspace/delete are word operations.
                "left" | "right" | "backspace" | "delete" | "home" | "end"
                    if !cfg!(target_os = "macos") => {}
                _ => return,
            }
        }

        let by_word = if cfg!(target_os = "macos") {
            mods.alt
        } else {
            mods.control
        };
        match key {
            "enter" => {
                if mods.control || mods.platform {
                    return;
                }
                cx.stop_propagation();
                let val = self.state.text.clone();
                cx.emit(TextInputEvent::Submitted(val.clone()));
                if let Some(ref cb) = self.on_submit {
                    (cb)(&val, window, cx);
                }
            }
            "escape" => {
                if self.options.bubble_escape {
                    return;
                }
                cx.stop_propagation();
                cx.emit(TextInputEvent::Cancelled);
                if let Some(ref cb) = self.on_cancel {
                    (cb)(window, cx);
                }
            }
            "left" => {
                cx.stop_propagation();
                self.state.move_left(by_word, mods.shift);
                cx.notify();
            }
            "right" => {
                cx.stop_propagation();
                self.state.move_right(by_word, mods.shift);
                cx.notify();
            }
            "home" => {
                cx.stop_propagation();
                self.state.set_caret(0, mods.shift);
                cx.notify();
            }
            "end" => {
                cx.stop_propagation();
                let n = self.state.text.len();
                self.state.set_caret(n, mods.shift);
                cx.notify();
            }
            "backspace" => {
                cx.stop_propagation();
                self.edit_text(window, cx, |state| state.backspace(false, by_word));
            }
            "delete" => {
                cx.stop_propagation();
                self.edit_text(window, cx, |state| state.delete_forward(by_word));
            }
            _ => {
                if !self.input_handler_active.load(Ordering::Relaxed)
                    && !mods.control
                    && !mods.platform
                    && let Some(ref ch) = ev.keystroke.key_char
                    && !ch.is_empty()
                {
                    cx.stop_propagation();
                    self.edit_text(window, cx, |state| state.insert_str(ch));
                }
            }
        }
    }
}

impl EntityInputHandler for NativeTextInput {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        adjusted: &mut Option<Range<usize>>,
        _w: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        let rb = self.state.utf16_to_bytes(&range_utf16);
        *adjusted = Some(self.state.byte_to_utf16(rb.start)..self.state.byte_to_utf16(rb.end));
        Some(self.state.text[rb].to_owned())
    }

    fn selected_text_range(
        &mut self,
        _ignore: bool,
        _w: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.state.byte_to_utf16(self.state.selection.start)
                ..self.state.byte_to_utf16(self.state.selection.end),
            reversed: self.state.selection_reversed,
        })
    }

    fn marked_text_range(
        &self,
        _w: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        self.state.marked.as_ref().map(|m| {
            self.state.byte_to_utf16(m.start)..self.state.byte_to_utf16(m.end)
        })
    }

    fn unmark_text(&mut self, _w: &mut Window, cx: &mut Context<Self>) {
        self.commit_marked_text();
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.touch_caret();
        let before = self.committed_snapshot();
        self.state.apply_replace_text(range_utf16, new_text);
        self.remember_edit(before);
        self.fire_changed(window, cx);
        cx.notify();
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.touch_caret();
        self.state
            .apply_replace_and_mark(range_utf16, new_text, new_selected);
        self.fire_changed(window, cx);
        cx.notify();
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        element_bounds: Bounds<Pixels>,
        window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let box_bounds = self
            .text_bounds
            .lock()
            .ok()
            .and_then(|g| *g)
            .unwrap_or(element_bounds);
        let scroll_x = self.scroll_x.lock().ok().map(|g| *g).unwrap_or(0.0);
        let s_byte = clamp_char_boundary(
            &self.state.text,
            self.state.utf16_to_bytes(&range_utf16).start,
        );
        let x_off = if self.state.text.is_empty() || s_byte == 0 {
            0.0
        } else {
            let z = zoom_from_window(window).max(0.5);
            let font = if self.options.monospace {
                mono_font()
            } else {
                ui_font()
            };
            let shaped = window.text_system().shape_line(
                SharedString::from(self.state.text.clone()),
                px(self.options.font_size_px * z),
                &[plain_run(self.state.text.len(), font, Hsla::white(), None)],
                None,
            );
            f32::from(shaped.x_for_index(s_byte))
        };
        let rel_x = (x_off - scroll_x).clamp(0.0, f32::from(box_bounds.size.width).max(1.0));
        Some(Bounds::new(
            point(box_bounds.origin.x + px(rel_x), box_bounds.origin.y),
            size(px(2.0), box_bounds.size.height),
        ))
    }

    fn character_index_for_point(
        &mut self,
        pt: Point<Pixels>,
        window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        Some(self.state.byte_to_utf16(self.byte_offset_for_mouse_x(pt.x, window)))
    }
}

