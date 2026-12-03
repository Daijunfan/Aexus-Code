//! Find / Replace and Go-to-Line state management & streaming Rope search (`aexus-doc`).

use std::ops::Range;
use std::sync::Arc;

use aexus_design::geometry::Radii;
use aexus_doc::FindOptions;
use gpui::{AppContext as _, Context, Entity, Subscription, Window};

use crate::components::{NativeTextInput, TextInputEvent, TextInputOptions};
use crate::state::{FocusTarget, UiRefreshEvent, WorkbenchContext};

use super::EditorView;
use super::helpers::parse_line_col_query;

pub(super) const MAX_FIND_MATCHES: usize = 20_000;

/// Creates the three shared `NativeTextInput` overlay entities and wires their event subscriptions.
pub(super) fn create_overlay_inputs(
    ctx: &Arc<WorkbenchContext>,
    window: &mut Window,
    cx: &mut Context<EditorView>,
) -> (
    Entity<NativeTextInput>,
    Entity<NativeTextInput>,
    Entity<NativeTextInput>,
    Vec<Subscription>,
) {
    let initial_theme = ctx.theme();
    let theme_fn_find = {
        let ctx = Arc::clone(ctx);
        Arc::new(move || ctx.theme())
    };
    let theme_fn_replace = {
        let ctx = Arc::clone(ctx);
        Arc::new(move || ctx.theme())
    };
    let theme_fn_goto = {
        let ctx = Arc::clone(ctx);
        Arc::new(move || ctx.theme())
    };

    let find_input = cx.new(|cx| {
        NativeTextInput::new(
            TextInputOptions::new("editor-find-input")
                .debug_selector("editor-find-input")
                .placeholder("Find")
                .height_px(24.0)
                .radius_px(Radii::XS),
            initial_theme,
            cx,
        )
        .with_theme_provider(theme_fn_find)
    });

    let replace_input = cx.new(|cx| {
        NativeTextInput::new(
            TextInputOptions::new("editor-replace-input")
                .debug_selector("editor-replace-input")
                .placeholder("Replace")
                .height_px(24.0)
                .radius_px(Radii::XS),
            initial_theme,
            cx,
        )
        .with_theme_provider(theme_fn_replace)
    });

    let goto_input = cx.new(|cx| {
        NativeTextInput::new(
            TextInputOptions::new("editor-goto-input")
                .debug_selector("editor-goto-input")
                .placeholder("e.g. 42 or 42:10")
                .height_px(26.0)
                .radius_px(Radii::XS),
            initial_theme,
            cx,
        )
        .with_theme_provider(theme_fn_goto)
    });

    let find_sub = cx.subscribe_in(
        &find_input,
        window,
        |this, _entity, ev: &TextInputEvent, window, cx| match ev {
            TextInputEvent::Changed(text) => {
                this.find_query = text.clone();
                this.recompute_find_matches(true);
                cx.notify();
            }
            TextInputEvent::Submitted(_) => {
                this.step_find_match(false, cx);
            }
            TextInputEvent::Cancelled => {
                this.close_find_bar(window, cx);
            }
            TextInputEvent::Focused | TextInputEvent::Blurred => {
                cx.notify();
            }
        },
    );

    let replace_sub = cx.subscribe_in(
        &replace_input,
        window,
        |this, _entity, ev: &TextInputEvent, window, cx| match ev {
            TextInputEvent::Changed(text) => {
                this.replace_query = text.clone();
                cx.notify();
            }
            TextInputEvent::Submitted(_) => {
                this.replace_single_match(cx);
            }
            TextInputEvent::Cancelled => {
                this.close_find_bar(window, cx);
            }
            TextInputEvent::Focused | TextInputEvent::Blurred => {
                cx.notify();
            }
        },
    );

    let goto_sub = cx.subscribe_in(
        &goto_input,
        window,
        |this, _entity, ev: &TextInputEvent, window, cx| match ev {
            TextInputEvent::Changed(text) => {
                this.goto_query = text.clone();
                this.preview_goto_line();
                cx.notify();
            }
            TextInputEvent::Submitted(_) => {
                this.commit_goto_line(window, cx);
            }
            TextInputEvent::Cancelled => {
                this.close_goto_line_bar(true, window, cx);
            }
            TextInputEvent::Focused | TextInputEvent::Blurred => {
                cx.notify();
            }
        },
    );

    (
        find_input,
        replace_input,
        goto_input,
        vec![find_sub, replace_sub, goto_sub],
    )
}

impl EditorView {
    pub(super) fn is_overlay_input_focused(&self, window: &Window, cx: &Context<Self>) -> bool {
        (self.find_open
            && (self.find_input.read(cx).is_focused(window)
                || (self.replace_open && self.replace_input.read(cx).is_focused(window))))
            || (self.goto_open && self.goto_input.read(cx).is_focused(window))
    }

    pub(super) fn find_options(&self) -> FindOptions {
        FindOptions {
            case_sensitive: self.find_case_sensitive,
            whole_word: self.find_whole_word,
            regex: self.find_regex,
            max_matches: Some(MAX_FIND_MATCHES),
        }
    }

    pub(super) fn open_find_bar(
        &mut self,
        with_replace: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let _ = self.rollback_code_ime_preedit();
        self.goto_open = false;
        self.goto_origin = None;
        self.context_menu = None;
        self.find_open = true;
        if with_replace {
            self.replace_open = true;
        }

        // Pre-populate query from single-line active selection (native VS Code behavior).
        let mut prefill: Option<String> = None;
        if !self.ime.selected_bytes.is_empty()
            && let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            let sel = buf.slice_bytes(self.ime.selected_bytes.clone());
            if !sel.is_empty() && !sel.contains('\n') && sel.len() <= 200 {
                prefill = Some(sel);
            }
        }
        if let Some(sel) = prefill {
            self.find_query = sel.clone();
            self.find_input.update(cx, |inp, cx| {
                inp.set_text(sel, cx);
                inp.select_all(cx);
            });
        } else {
            self.find_input.update(cx, |inp, cx| {
                if !inp.text().is_empty() {
                    inp.select_all(cx);
                }
            });
        }

        self.recompute_find_matches(false);
        // C-15: Always focus `find_input` first (both ⌘F and ⌥⌘F), matching native VS Code;
        // any pre-filled query is already selected so immediate typing replaces it cleanly,
        // and Tab / Shift+Tab moves cleanly between Find and Replace.
        self.find_input.read(cx).focus(window);
        cx.notify();
    }

    pub(super) fn close_find_bar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.find_open = false;
        self.find_matches = Arc::from([]);
        self.find_current = None;
        self.find_regex_error = None;
        self.ctx
            .bounds_registry
            .remove_bounds("editor-find-overlay");
        self.ctx.set_focused_target(FocusTarget::Editor);
        self.touch_caret();
        window.focus(&self.focus_handle);
        self.ensure_blink_timer(window, cx);
        cx.notify();
    }

    pub(super) fn open_goto_line_bar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        self.context_menu = None;
        self.goto_origin = Some((self.ime.caret_byte(), self.top_line));
        self.goto_open = true;
        self.goto_query.clear();
        self.goto_input.update(cx, |inp, cx| {
            inp.clear(cx);
            inp.focus(window);
        });
        cx.notify();
    }

    pub(super) fn close_goto_line_bar(
        &mut self,
        restore_origin: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.goto_open = false;
        if restore_origin && let Some((orig_caret, orig_top)) = self.goto_origin.take() {
            self.ime.set_caret(orig_caret);
            self.top_line = orig_top;
            self.publish_cursor_status();
        } else {
            self.goto_origin = None;
        }
        self.touch_caret();
        window.focus(&self.focus_handle);
        cx.notify();
    }

    pub(super) fn preview_goto_line(&mut self) {
        if let Some((line_1, col_1)) = parse_line_col_query(&self.goto_query) {
            self.jump_to_line_col_1based(line_1, col_1);
        }
    }

    pub(super) fn commit_goto_line(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some((line_1, col_1)) = parse_line_col_query(&self.goto_query) {
            self.jump_to_line_col_1based(line_1, col_1);
            self.goto_origin = None;
            self.close_goto_line_bar(false, window, cx);
        } else {
            self.close_goto_line_bar(true, window, cx);
        }
    }

    /// Recomputes find matches using streaming zero-full-copy `TextBuffer::find_all_matches`.
    pub(super) fn recompute_find_matches(&mut self, jump_to_nearest: bool) {
        self.find_matches = Arc::from([]);
        self.find_current = None;
        self.find_regex_error = None;
        if self.find_query.is_empty() {
            return;
        }
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        let Ok(buf) = buf_lock.read() else {
            return;
        };

        let opts = self.find_options();
        let computed = match buf.find_all_matches(&self.find_query, &opts) {
            Ok(matches) => matches,
            Err(err) => {
                self.find_regex_error = Some(err.to_string());
                return;
            }
        };
        self.find_matches = Arc::from(computed);
        if self.find_matches.is_empty() {
            return;
        }

        let anchor = self.ime.selected_bytes.start;
        let idx = self
            .find_matches
            .iter()
            .position(|r| r.start >= anchor)
            .unwrap_or(0);
        self.find_current = Some(idx);

        if jump_to_nearest {
            let m = self.find_matches[idx].clone();
            let (line, _) = buf.byte_to_line_col(m.start);
            let total = buf.len_lines().max(1);
            drop(buf);
            self.extra_selections.clear();
            self.extra_goal_cols_px.clear();
            self.ime.selected_bytes = m;
            self.ime.selection_reversed = false;
            self.center_line_in_viewport(line, total);
            self.publish_cursor_status();
        }
    }

    pub(super) fn step_find_match(&mut self, backwards: bool, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        if self.find_query.is_empty()
            && !self.ime.selected_bytes.is_empty()
            && let Some(doc_id) = self.active_doc_id()
            && let Some(buf_lock) = self.ctx.doc_store.get(&doc_id)
            && let Ok(buf) = buf_lock.read()
        {
            let sel = buf.slice_bytes(self.ime.selected_bytes.clone());
            if !sel.is_empty() && !sel.contains('\n') && sel.len() <= 200 {
                self.find_query = sel.clone();
                self.find_input.update(cx, |inp, cx| inp.set_text(sel, cx));
            }
        }
        if self.find_query.is_empty() {
            return;
        }
        if self.find_matches.is_empty() {
            self.recompute_find_matches(true);
            cx.notify();
            return;
        }

        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };

        let target: Option<Range<usize>> = if self.find_matches.len() >= MAX_FIND_MATCHES {
            // Streaming direct Rope next/prev when match count exceeds the in-memory cap.
            let opts = self.find_options();
            buf_lock.read().ok().and_then(|buf| {
                if backwards {
                    buf.find_prev(&self.find_query, self.ime.selected_bytes.start, &opts, true)
                        .ok()
                        .flatten()
                } else {
                    let from = self.ime.selected_bytes.end.min(buf.len_bytes());
                    buf.find_next(&self.find_query, from, &opts, true)
                        .ok()
                        .flatten()
                }
            })
        } else {
            let len = self.find_matches.len();
            let next_idx = match self.find_current {
                Some(cur) if backwards => (cur + len - 1) % len,
                Some(cur) => (cur + 1) % len,
                None => 0,
            };
            self.find_current = Some(next_idx);
            self.find_matches.get(next_idx).cloned()
        };

        if let Some(target) = target
            && let Ok(buf) = buf_lock.read()
        {
            let (line, _) = buf.byte_to_line_col(target.start);
            let total = buf.len_lines().max(1);
            drop(buf);
            self.ime.marked_bytes = None;
            self.extra_selections.clear();
            self.extra_goal_cols_px.clear();
            self.ime.selected_bytes = target;
            self.ime.selection_reversed = false;
            self.center_line_in_viewport(line, total);
            self.publish_cursor_status();
        }
        cx.notify();
    }

    pub(super) fn replace_single_match(&mut self, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        if self.find_matches.is_empty() {
            self.recompute_find_matches(true);
            cx.notify();
            return;
        }
        let Some(cur_idx) = self.find_current else {
            return;
        };
        let Some(target) = self.find_matches.get(cur_idx).cloned() else {
            return;
        };
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        self.seal_mc_typing_group();
        let edited_lines = self
            .ctx
            .doc_store
            .get(&doc_id)
            .and_then(|lk| {
                lk.read()
                    .ok()
                    .map(|b| vec![b.byte_to_line_col(target.start).0])
            })
            .unwrap_or_default();
        let cap = self.capture_before_edit(&doc_id, edited_lines);
        let rep = self.replace_query.clone();
        if self
            .ctx
            .doc_store
            .edit_atomic(&doc_id, target.clone(), &rep)
            .is_ok()
        {
            self.auto_pin_if_preview(&doc_id);
            self.ime.set_caret(target.start + rep.len());
            self.commit_edit_capture(cap);
            self.recompute_find_matches(true);
            self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
            cx.notify();
        }
    }

    pub(super) fn replace_all_matches(&mut self, cx: &mut Context<Self>) {
        let _ = self.rollback_code_ime_preedit();
        if self.find_matches.is_empty() {
            self.recompute_find_matches(false);
        }
        if self.find_matches.is_empty() {
            return;
        }
        let Some(doc_id) = self.active_doc_id() else {
            return;
        };
        let Some(buf_lock) = self.ctx.doc_store.get(&doc_id) else {
            return;
        };
        self.seal_mc_typing_group();
        let matches = self.find_matches.clone();
        let rep = self.replace_query.clone();
        let cap = self.capture_before_edit(&doc_id, Vec::new());

        let batch: Vec<(Range<usize>, &str)> = matches
            .iter()
            .rev()
            .map(|m| (m.clone(), rep.as_str()))
            .collect();
        let _ = self.ctx.doc_store.edit_batch(&doc_id, &batch);

        if let Ok(buf) = buf_lock.read() {
            self.ime.clamp_to_buffer(&buf);
        }
        self.auto_pin_if_preview(&doc_id);
        self.extra_selections.clear();
        self.extra_goal_cols_px.clear();
        self.commit_edit_capture(cap);
        self.recompute_find_matches(false);
        self.publish_cursor_status();
        self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
        cx.notify();
    }
}
