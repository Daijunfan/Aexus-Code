//! GPUI action handlers (with overlay `NativeTextInput` delegation) and caret X/byte metrics.

use aexus_doc::TextBuffer;
use gpui::{ClipboardItem, Context, Entity, Window, px};

use crate::actions::{
    CycleIndentation, DeleteLine, DuplicateLineDown, DuplicateLineUp, EditorCopy, EditorCut,
    EditorFind, EditorFindReplace, EditorPaste, EditorRedo, EditorSelectAll, EditorUndo, GoToLine,
    InsertLineAbove, InsertLineBelow, MoveLineDown, MoveLineUp, SaveActiveFile, SaveAs, SelectLine,
    SelectNextOccurrence, SortLinesAscending, ToggleLineComment, ToggleWordWrap,
    TransformToLowercase, TransformToUppercase, TrimTrailingWhitespace,
};
use crate::components::{NativeTextInput, exact_byte_for_x};
use crate::ime::VisualTabMap;
use crate::theme::hsla_color;
use crate::ui_utils::clamp_char_boundary;

use super::EditorView;
use super::shape_cache::{BASE_EDITOR_FONT_SIZE_PX, shape_plain_line};

impl EditorView {
    fn focused_overlay_input(
        &self,
        window: &Window,
        cx: &Context<Self>,
    ) -> Option<Entity<NativeTextInput>> {
        if self.find_open {
            if self.find_input.read(cx).is_focused(window) {
                return Some(self.find_input.clone());
            }
            if self.replace_open && self.replace_input.read(cx).is_focused(window) {
                return Some(self.replace_input.clone());
            }
        }
        if self.goto_open && self.goto_input.read(cx).is_focused(window) {
            return Some(self.goto_input.clone());
        }
        None
    }

    pub(super) fn sync_overlay_query_from_input(
        &mut self,
        input: &Entity<NativeTextInput>,
        cx: &Context<Self>,
    ) {
        let val = input.read(cx).text().to_owned();
        if input == &self.find_input {
            self.find_query = val;
            self.recompute_find_matches(true);
        } else if input == &self.replace_input {
            self.replace_query = val;
        } else if input == &self.goto_input {
            self.goto_query = val;
            self.preview_goto_line();
        }
    }

    // --- GPUI Action Handlers (`.key_context("Editor")`) ---

    pub(super) fn on_save_action(
        &mut self,
        _: &SaveActiveFile,
        _w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.save_active(cx);
    }

    pub(super) fn on_save_as_action(
        &mut self,
        _: &SaveAs,
        _w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.save_as_active(cx);
    }

    pub(super) fn on_undo_action(
        &mut self,
        _: &EditorUndo,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.is_overlay_input_focused(window, cx) {
            return;
        }
        self.perform_undo(cx);
    }

    pub(super) fn on_redo_action(
        &mut self,
        _: &EditorRedo,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.is_overlay_input_focused(window, cx) {
            return;
        }
        self.perform_redo(cx);
    }

    pub(super) fn on_cut_action(
        &mut self,
        _: &EditorCut,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(input) = self.focused_overlay_input(window, cx) {
            let cut_text = input.update(cx, |inp, cx| {
                let sel = inp.state().selected_text().to_owned();
                if sel.is_empty() {
                    let all = inp.text().to_owned();
                    inp.clear(cx);
                    all
                } else {
                    let s = inp.state().selection.start;
                    let e = inp.state().selection.end;
                    let mut next = inp.text().to_owned();
                    next.replace_range(s..e, "");
                    inp.set_text(next, cx);
                    sel
                }
            });
            if !cut_text.is_empty() {
                cx.write_to_clipboard(ClipboardItem::new_string(cut_text));
                self.sync_overlay_query_from_input(&input, cx);
                cx.notify();
            }
            return;
        }
        self.perform_cut(cx);
    }

    pub(super) fn on_copy_action(
        &mut self,
        _: &EditorCopy,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(input) = self.focused_overlay_input(window, cx) {
            let payload = {
                let inp = input.read(cx);
                let sel = inp.state().selected_text();
                if sel.is_empty() {
                    inp.text().to_owned()
                } else {
                    sel.to_owned()
                }
            };
            if !payload.is_empty() {
                cx.write_to_clipboard(ClipboardItem::new_string(payload));
            }
            return;
        }
        self.perform_copy(cx);
    }

    pub(super) fn on_paste_action(
        &mut self,
        _: &EditorPaste,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(input) = self.focused_overlay_input(window, cx) {
            if let Some(clip) = cx.read_from_clipboard().and_then(|c| c.text()) {
                let clean = clip.lines().next().unwrap_or("").to_owned();
                if !clean.is_empty() {
                    input.update(cx, |inp, cx| {
                        let sel = inp.state().selection.clone();
                        let mut next = inp.text().to_owned();
                        let s = clamp_char_boundary(&next, sel.start);
                        let e = clamp_char_boundary(&next, sel.end).max(s);
                        next.replace_range(s..e, &clean);
                        inp.set_text(next, cx);
                    });
                    self.sync_overlay_query_from_input(&input, cx);
                    cx.notify();
                }
            }
            return;
        }
        self.perform_paste(cx);
    }

    pub(super) fn on_select_all_action(
        &mut self,
        _: &EditorSelectAll,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(input) = self.focused_overlay_input(window, cx) {
            input.update(cx, |inp, cx| inp.select_all(cx));
            return;
        }
        self.perform_select_all(cx);
    }

    pub(super) fn on_find_action(
        &mut self,
        _: &EditorFind,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_find_bar(false, window, cx);
    }

    pub(super) fn on_find_replace_action(
        &mut self,
        _: &EditorFindReplace,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_find_bar(true, window, cx);
    }

    pub(super) fn on_go_to_line_action(
        &mut self,
        _: &GoToLine,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.open_goto_line_bar(window, cx);
    }

    pub(super) fn on_toggle_comment_action(
        &mut self,
        _: &ToggleLineComment,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.toggle_line_comment(cx);
        }
    }

    pub(super) fn on_toggle_word_wrap_action(
        &mut self,
        _: &ToggleWordWrap,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let wrapped = self.ctx.toggle_word_wrap();
        if wrapped {
            self.scroll_x_px = 0.0;
        }
        cx.notify();
    }

    pub(super) fn on_cycle_indentation_action(
        &mut self,
        _: &CycleIndentation,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.ctx.cycle_editor_indentation();
        cx.notify();
    }

    pub(super) fn on_select_next_occurrence_action(
        &mut self,
        _: &SelectNextOccurrence,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.is_overlay_input_focused(window, cx) {
            window.focus(&self.focus_handle);
        }
        self.select_next_occurrence(cx);
    }

    pub(super) fn on_select_line_action(
        &mut self,
        _: &SelectLine,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.select_line(cx);
        }
    }

    pub(super) fn on_move_line_up_action(
        &mut self,
        _: &MoveLineUp,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.move_lines(true, cx);
        }
    }

    pub(super) fn on_move_line_down_action(
        &mut self,
        _: &MoveLineDown,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.move_lines(false, cx);
        }
    }

    pub(super) fn on_duplicate_line_up_action(
        &mut self,
        _: &DuplicateLineUp,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.duplicate_lines(false, cx);
        }
    }

    pub(super) fn on_duplicate_line_down_action(
        &mut self,
        _: &DuplicateLineDown,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.duplicate_lines(true, cx);
        }
    }

    pub(super) fn on_delete_line_action(
        &mut self,
        _: &DeleteLine,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.delete_lines(cx);
        }
    }

    pub(super) fn on_insert_line_below_action(
        &mut self,
        _: &InsertLineBelow,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.is_overlay_input_focused(window, cx) {
            if self.goto_open {
                self.commit_goto_line(window, cx);
            } else if self.replace_open {
                self.replace_all_matches(cx);
            } else {
                self.step_find_match(false, cx);
            }
            return;
        }
        self.insert_blank_line(false, cx);
    }

    pub(super) fn on_insert_line_above_action(
        &mut self,
        _: &InsertLineAbove,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.insert_blank_line(true, cx);
        }
    }

    pub(super) fn on_trim_trailing_whitespace_action(
        &mut self,
        _: &TrimTrailingWhitespace,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.trim_trailing_whitespace(cx);
        }
    }

    pub(super) fn on_sort_lines_ascending_action(
        &mut self,
        _: &SortLinesAscending,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.sort_lines_ascending(cx);
        }
    }

    pub(super) fn on_transform_to_uppercase_action(
        &mut self,
        _: &TransformToUppercase,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.transform_case(true, cx);
        }
    }

    pub(super) fn on_transform_to_lowercase_action(
        &mut self,
        _: &TransformToLowercase,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_overlay_input_focused(window, cx) {
            self.transform_case(false, cx);
        }
    }

    // --- Line X-Coordinate Mapping ---

    pub(super) fn compute_caret_x_px(
        &self,
        buf: &TextBuffer,
        byte_offset: usize,
        window: &Window,
    ) -> f32 {
        let (line, _) = buf.byte_to_line_col(byte_offset);
        let line_start = buf.line_byte_range(line).map(|r| r.start).unwrap_or(0);
        let raw_rel = byte_offset.saturating_sub(line_start);
        let font_size = BASE_EDITOR_FONT_SIZE_PX * self.zoom_factor();

        if let Ok(cache) = self.shape_cache.lock()
            && cache.matches_doc_rev_and_font(buf.id(), buf.revision().0, font_size)
            && let Some(cached) = cache.lines.get(&line)
        {
            let vis_rel = cached.tab_map.raw_to_visual(raw_rel);
            return cached.shaped.x_for_index(vis_rel).into();
        }

        let line_text = buf.line_text(line).unwrap_or_default();
        if line_text.is_empty() {
            return 0.0;
        }
        let (vis_text, tab_map) = VisualTabMap::expand_line(&line_text);
        let vis_rel = tab_map.raw_to_visual(raw_rel);
        let shaped = shape_plain_line(
            vis_text.as_ref(),
            font_size,
            window,
            hsla_color(self.ctx.theme().text_primary),
        );
        shaped.x_for_index(vis_rel).into()
    }

    pub(super) fn byte_for_line_and_x_px(
        &self,
        buf: &TextBuffer,
        line: usize,
        target_x_px: f32,
        window: &Window,
    ) -> usize {
        let clamped_line = line.min(buf.len_lines().saturating_sub(1));
        let line_start = buf
            .line_byte_range(clamped_line)
            .map(|r| r.start)
            .unwrap_or(0);
        let line_text = buf.line_text(clamped_line).unwrap_or_default();
        if line_text.is_empty() {
            return line_start;
        }
        let font_size = BASE_EDITOR_FONT_SIZE_PX * self.zoom_factor();

        if let Ok(cache) = self.shape_cache.lock()
            && cache.matches_doc_rev_and_font(buf.id(), buf.revision().0, font_size)
            && let Some(cached) = cache.lines.get(&clamped_line)
        {
            let vis_byte =
                exact_byte_for_x(&cached.shaped, cached.vis_text.as_ref(), px(target_x_px));
            let raw_rel = clamp_char_boundary(&line_text, cached.tab_map.visual_to_raw(vis_byte));
            return (line_start + raw_rel).min(buf.len_bytes());
        }

        let (vis_text, tab_map) = VisualTabMap::expand_line(&line_text);
        let shaped = shape_plain_line(
            vis_text.as_ref(),
            font_size,
            window,
            hsla_color(self.ctx.theme().text_primary),
        );
        let vis_byte = exact_byte_for_x(&shaped, vis_text.as_ref(), px(target_x_px));
        let raw_rel = clamp_char_boundary(&line_text, tab_map.visual_to_raw(vis_byte));
        (line_start + raw_rel).min(buf.len_bytes())
    }

    // --- Direct Keyboard Navigation & Editing ---
}
