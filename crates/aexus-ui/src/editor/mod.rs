//! Native VS Code code editor view (`EditorView`) decomposed into focused submodules.
//!
//! Architecture & performance guarantees (PERF-01 / PERF-02):
//! - Zero UI-thread `buf.text()` allocations: breadcrumbs read O(1) background
//!   `DocumentStore::symbols_for_document`, Git gutter clones O(1) `Rope` into a background
//!   diff task using `aexus_fs::git::git_head_file_content_async`, Find/Replace uses streaming
//!   `TextBuffer::{find_all_matches, find_next, find_prev}` with shared `NativeTextInput`.
//! - 120Hz bounded `LineShapeCache` + `VisualTabMap` supporting both unwrapped and soft-wrapped
//!   rendering, indent guides + active-scope guide, matching bracket boxes, occurrence highlights,
//!   clickable URLs, multi-cursor editing, CJK Pinyin IME, and zero-idle-CPU cursor blink.

mod breadcrumbs;
mod canvas;
mod canvas_paint;
mod editing;
mod editing_lines;
mod editing_ops;
mod editing_transform;
mod find_replace;
mod find_replace_ui;
mod gutter;
mod helpers;
mod helpers_nav;
mod image_preview;
mod ime;
mod input;
mod input_actions;
mod minimap;
mod mouse;
mod mouse_menu;
mod scrollbars;
mod shape_cache;
mod view_state;

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::ops::Range;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use aexus_contract::DocumentId;
use aexus_doc::DocChangeEvent;
use aexus_fs::git::GitHeadBaseline;
use gpui::prelude::FluentBuilder as _;
use gpui::{
    AsyncApp, Context, Entity, FocusHandle, Focusable, InteractiveElement, IntoElement,
    MouseButton, ParentElement, Pixels, Point, Render, Styled, Subscription, Task, Window, div, px,
};

use crate::components::{ContextMenuNav, NativeTextInput};
use crate::event_bridge::{spawn_notify_listener, spawn_ui_event_listener};
use crate::ime::{EditorImeState, SecondarySelection};
use crate::state::{FocusTarget, UiRefreshEvent, WorkbenchContext};
use crate::theme::{ThemePalette, sp, ui_font};

use self::gutter::GitGutterMark;
use self::helpers::EditorLinkTarget;
use self::ime::ImePreeditSession;
use self::shape_cache::{BASE_EDITOR_FONT_SIZE_PX, LineShapeCache, PaintMetrics};

/// Active scrollbar / minimap drag session.
#[derive(Clone, Copy, Debug)]
pub(super) enum ScrollbarDrag {
    Vertical { grab_offset_y: f32 },
    Horizontal { grab_offset_x: f32 },
    Minimap { grab_offset_y: f32 },
}

/// Active right-click context menu anchor position.
#[derive(Clone, Debug)]
pub(super) struct EditorContextMenu {
    pub(super) pos: Point<Pixels>,
}

/// Per-undo-step cursor & multi-cursor selection restoration record.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct CursorUndoEntry {
    pub(super) rev_before: u64,
    pub(super) rev_after: u64,
    pub(super) primary_sel_before: Range<usize>,
    pub(super) primary_reversed_before: bool,
    pub(super) extras_before: Vec<SecondarySelection>,
    pub(super) primary_sel_after: Range<usize>,
    pub(super) primary_reversed_after: bool,
    pub(super) extras_after: Vec<SecondarySelection>,
}

/// Minimal state snapshot captured right before a buffer edit.
pub(super) struct EditCapture {
    pub(super) doc_id: DocumentId,
    pub(super) rev_before: u64,
    pub(super) undo_len_before: usize,
    pub(super) old_total_lines: usize,
    pub(super) edited_lines: Vec<usize>,
    pub(super) primary_sel_before: Range<usize>,
    pub(super) primary_reversed_before: bool,
    pub(super) extras_before: Vec<SecondarySelection>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum DragSelectionMode {
    #[default]
    Char,
    Word,
    Line,
}

#[derive(Clone, Debug)]
pub(super) struct SavedDocViewState {
    pub(super) top_line: usize,
    pub(super) scroll_sub_y_px: f32,
    pub(super) scroll_x_px: f32,
    pub(super) selected_bytes: Range<usize>,
    pub(super) selection_reversed: bool,
    pub(super) extra_selections: Vec<SecondarySelection>,
    pub(super) has_aborted_ime_redo: bool,
}

#[derive(Clone, Debug)]
pub(super) struct CachedBracketPair {
    pub(super) doc_id: DocumentId,
    pub(super) revision: u64,
    pub(super) caret_byte: usize,
    pub(super) pair: Option<(usize, usize)>,
}

/// Native VS Code code editor view rendered inside the center pane.
pub struct EditorView {
    ctx: Arc<WorkbenchContext>,
    focus_handle: FocusHandle,
    ime: EditorImeState,
    extra_selections: Vec<SecondarySelection>,
    extra_goal_cols_px: Vec<Option<f32>>,
    multicursor_history: Vec<(Range<usize>, bool, Vec<SecondarySelection>)>,
    cursor_undo_stack: VecDeque<CursorUndoEntry>,
    cursor_redo_stack: Vec<CursorUndoEntry>,
    ime_preedit: Option<ImePreeditSession>,
    has_aborted_ime_redo: bool,
    mc_typing_group: Option<(DocumentId, u64, usize, Instant)>,
    goal_col_px: Option<f32>,
    last_copied_full_line: Option<String>,
    top_line: usize,
    scroll_sub_y_px: f32,
    scroll_x_px: f32,
    doc_states: HashMap<DocumentId, SavedDocViewState>,
    doc_indents: HashMap<DocumentId, (u8, bool)>,
    dragging_selection: bool,
    drag_anchor_byte: Option<usize>,
    drag_mode: DragSelectionMode,
    drag_anchor_span: Option<Range<usize>>,
    dragging_gutter_line: Option<usize>,
    scrollbar_drag: Option<ScrollbarDrag>,
    hover_v_scrollbar: bool,
    hover_h_scrollbar: bool,
    hover_minimap: bool,
    hovered_link: Option<(DocumentId, Range<usize>, EditorLinkTarget)>,
    context_menu: Option<EditorContextMenu>,
    context_menu_nav: ContextMenuNav,
    last_focus_seq: u64,
    last_goto_seq: u64,
    last_doc_id: Option<DocumentId>,
    image_preview: Option<image_preview::ImagePreview>,
    last_published_status: Option<(DocumentId, usize, usize, usize, usize, String)>,
    git_baseline_key: Option<(DocumentId, String, u64)>,
    git_head_baseline: Option<Arc<GitHeadBaseline>>,
    git_save_epoch: u64,
    git_gutter_key: Option<(DocumentId, u64, u64)>,
    git_gutter_marks: Arc<BTreeMap<usize, GitGutterMark>>,
    last_observed_focused: bool,
    caret_blink_visible: bool,
    last_caret_activity: Instant,
    blink_task_running: bool,
    blink_task: Option<Task<()>>,
    window_subscriptions_bound: bool,
    _window_subscriptions: Vec<Subscription>,
    _overlay_subscriptions: Vec<Subscription>,
    metrics: Arc<Mutex<PaintMetrics>>,
    shape_cache: Arc<Mutex<LineShapeCache>>,
    find_input: Entity<NativeTextInput>,
    replace_input: Entity<NativeTextInput>,
    goto_input: Entity<NativeTextInput>,
    find_open: bool,
    replace_open: bool,
    find_query: String,
    replace_query: String,
    goto_query: String,
    find_case_sensitive: bool,
    find_whole_word: bool,
    find_regex: bool,
    find_regex_error: Option<String>,
    find_matches: Arc<[Range<usize>]>,
    find_current: Option<usize>,
    cached_bracket_pair: Option<CachedBracketPair>,
    goto_open: bool,
    goto_origin: Option<(usize, usize)>,
}

impl EditorView {
    /// Creates a new `EditorView` bound to the shared `WorkbenchContext`.
    pub fn new(ctx: Arc<WorkbenchContext>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus_handle = cx.focus_handle();
        let context_menu_nav = ContextMenuNav::new(cx);
        let (find_input, replace_input, goto_input, overlay_subs) =
            find_replace::create_overlay_inputs(&ctx, window, cx);

        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::EditorChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::ZoomChanged(_)
                        | UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::WorkspaceChanged
                )
            },
            |view, events, cx| {
                let layout_or_editor = events.iter().any(|ev| {
                    matches!(
                        ev,
                        UiRefreshEvent::EditorChanged | UiRefreshEvent::LayoutChanged
                    )
                });
                if layout_or_editor && !view.is_editor_center_active() {
                    view.stop_blink_timer();
                }
                cx.notify();
            },
        );

        spawn_notify_listener(
            ctx.doc_store.symbol_index().notify(),
            Some(Duration::from_millis(16)),
            cx,
            |_view, cx| {
                cx.notify();
            },
        );

        let mut doc_rx = ctx.doc_store.subscribe_changes();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            loop {
                let ev = match doc_rx.recv().await {
                    Ok(ev) => ev,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let _ = this.update(cx, |_, cx| cx.notify());
                        continue;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                };
                let mut batch = vec![ev];
                while let Ok(next) = doc_rx.try_recv() {
                    batch.push(next);
                }
                let ok = this
                    .update(cx, |view, cx| {
                        let active = view.active_doc_id();
                        let mut should_notify = false;
                        for ev in batch {
                            match ev {
                                DocChangeEvent::HighlightsUpdated { doc_id, .. } => {
                                    if active.as_ref() == Some(&doc_id) {
                                        should_notify = true;
                                    }
                                }
                                DocChangeEvent::Saved { doc_id, .. } => {
                                    view.git_save_epoch = view.git_save_epoch.wrapping_add(1);
                                    if active.as_ref() == Some(&doc_id) {
                                        view.git_gutter_key = None;
                                        should_notify = true;
                                    }
                                }
                                DocChangeEvent::Closed { doc_id, .. } => {
                                    view.doc_states.remove(&doc_id);
                                    view.doc_indents.remove(&doc_id);
                                    if view.last_doc_id.as_ref() == Some(&doc_id) {
                                        should_notify = true;
                                    }
                                }
                                _ => {
                                    should_notify = true;
                                }
                            }
                        }
                        if should_notify {
                            cx.notify();
                        }
                    })
                    .is_ok();
                if !ok {
                    break;
                }
            }
        })
        .detach();

        let last_focus_seq = ctx.focus_editor_seq();
        let last_goto_seq = ctx.go_to_line_seq();

        Self {
            ctx,
            focus_handle,
            ime: EditorImeState::default(),
            extra_selections: Vec::new(),
            extra_goal_cols_px: Vec::new(),
            multicursor_history: Vec::new(),
            cursor_undo_stack: VecDeque::new(),
            cursor_redo_stack: Vec::new(),
            ime_preedit: None,
            has_aborted_ime_redo: false,
            mc_typing_group: None,
            goal_col_px: None,
            last_copied_full_line: None,
            top_line: 0,
            scroll_sub_y_px: 0.0,
            scroll_x_px: 0.0,
            doc_states: HashMap::new(),
            doc_indents: HashMap::new(),
            dragging_selection: false,
            drag_anchor_byte: None,
            drag_mode: DragSelectionMode::Char,
            drag_anchor_span: None,
            dragging_gutter_line: None,
            scrollbar_drag: None,
            hover_v_scrollbar: false,
            hover_h_scrollbar: false,
            hover_minimap: false,
            hovered_link: None,
            context_menu: None,
            context_menu_nav,
            last_focus_seq,
            last_goto_seq,
            last_doc_id: None,
            image_preview: None,
            last_published_status: None,
            git_baseline_key: None,
            git_head_baseline: None,
            git_save_epoch: 0,
            git_gutter_key: None,
            git_gutter_marks: Arc::new(BTreeMap::new()),
            last_observed_focused: false,
            caret_blink_visible: true,
            last_caret_activity: Instant::now(),
            blink_task_running: false,
            blink_task: None,
            window_subscriptions_bound: false,
            _window_subscriptions: Vec::new(),
            _overlay_subscriptions: overlay_subs,
            metrics: Arc::new(Mutex::new(PaintMetrics::default())),
            shape_cache: Arc::new(Mutex::new(LineShapeCache::default())),
            find_input,
            replace_input,
            goto_input,
            find_open: false,
            replace_open: false,
            find_query: String::new(),
            replace_query: String::new(),
            goto_query: String::new(),
            find_case_sensitive: false,
            find_whole_word: false,
            find_regex: false,
            find_regex_error: None,
            find_matches: Arc::from([]),
            find_current: None,
            cached_bracket_pair: None,
            goto_open: false,
            goto_origin: None,
        }
    }

    // -------------------------------------------------------------------------
    // Locked Public API (required by `w3-chrome-shell` / `workbench`)
    // -------------------------------------------------------------------------

    /// Returns a clone of the editor's GPUI `FocusHandle`.
    pub fn focus_handle(&self) -> FocusHandle {
        self.focus_handle.clone()
    }

    /// Focuses the code editor canvas and updates logical focus state.
    pub fn focus_editor(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.ctx.set_focused_target(FocusTarget::Editor);
        window.focus(&self.focus_handle);
        self.touch_caret();
        self.ensure_blink_timer(window, cx);
        cx.notify();
    }

    /// Opens the inline Find (or Find & Replace) overlay and focuses its `NativeTextInput`.
    pub fn open_find(&mut self, replace: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.open_find_bar(replace, window, cx);
    }

    /// Opens the inline Go-to-Line (`Ctrl+G`) overlay and focuses its `NativeTextInput`.
    pub fn open_go_to_line(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.open_goto_line_bar(window, cx);
    }

    /// Synchronizes view scroll/selection/indent state with the active `DocumentStore` tab.
    pub fn sync_active_doc(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.sync_active_doc_state();
        self.consume_jump_to_line_request();
        self.publish_cursor_status();
        if self.focus_handle.is_focused(window) {
            self.ensure_blink_timer(window, cx);
        }
        cx.notify();
    }

    // -------------------------------------------------------------------------
    // Core View State, Scroll & Focus Helpers
    // -------------------------------------------------------------------------
}

impl Focusable for EditorView {
    fn focus_handle(&self, _cx: &gpui::App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl Render for EditorView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.bind_window_subscriptions_once(window, cx);
        self.sync_active_doc_state();
        if let Some((id, resource, format)) = self.active_image_document() {
            return self.render_image_preview(id, resource, format, window, cx);
        }
        self.image_preview = None;
        self.consume_jump_to_line_request();

        let focus_seq = self.ctx.focus_editor_seq();
        if focus_seq != self.last_focus_seq {
            self.last_focus_seq = focus_seq;
            if self.is_editor_center_active() && !self.is_overlay_input_focused(window, cx) {
                window.focus(&self.focus_handle);
                self.touch_caret();
                self.ensure_blink_timer(window, cx);
            }
        }
        let goto_seq = self.ctx.go_to_line_seq();
        if goto_seq != self.last_goto_seq {
            self.last_goto_seq = goto_seq;
            if self.active_doc_id().is_some() {
                self.open_goto_line_bar(window, cx);
            }
        }

        self.publish_cursor_status();

        let palette = ThemePalette::from_tokens(self.ctx.theme());
        let zoom = self.zoom_factor();
        let font_size_f32 = (BASE_EDITOR_FONT_SIZE_PX * zoom).clamp(7.0, 42.0);

        let is_focused = window.is_window_active()
            && self.focus_handle.is_focused(window)
            && !self.is_overlay_input_focused(window, cx);
        if is_focused != self.last_observed_focused {
            self.last_observed_focused = is_focused;
            if is_focused {
                self.ctx.set_focused_target(FocusTarget::Editor);
                self.touch_caret();
                self.ensure_blink_timer(window, cx);
            } else {
                self.stop_blink_timer();
            }
        }

        let Some(doc_id) = self.active_doc_id() else {
            self.ctx.bounds_registry.remove_bounds("editor-canvas");
            self.ctx.bounds_registry.remove_bounds("editor-breadcrumbs");
            self.ctx
                .bounds_registry
                .remove_bounds("editor-find-overlay");
            return div()
                .id("editor-empty")
                .size_full()
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(sp(6.0))
                .bg(palette.editor_bg())
                .font(ui_font())
                .text_color(palette.text_muted())
                .text_size(sp(13.0))
                .child("No file open")
                .child(
                    div()
                        .text_size(sp(11.0))
                        .child("Press ⌘P to open a file or ⌘N for a new untitled file"),
                )
                .into_any_element();
        };

        if !self.find_open && !self.goto_open {
            self.ctx
                .bounds_registry
                .remove_bounds("editor-find-overlay");
        }

        let snapshot = self.prepare_canvas_snapshot(&doc_id, palette.is_dark, font_size_f32, cx);
        let (doc_path, cursor_line_1based, total_lines) = snapshot
            .as_ref()
            .map(|s| (s.doc_path.clone(), s.primary_line_1based, s.total_lines))
            .unwrap_or_else(|| (String::new(), 1, 1));

        let breadcrumbs = self.render_breadcrumbs(&doc_id, &doc_path, cursor_line_1based, zoom, cx);
        let canvas_el = match snapshot {
            Some(snap) => self
                .build_editor_canvas(
                    snap,
                    palette,
                    zoom,
                    is_focused,
                    self.caret_blink_visible,
                    cx,
                )
                .into_any_element(),
            None => div().size_full().bg(palette.editor_bg()).into_any_element(),
        };
        let find_overlay = self
            .find_open
            .then(|| self.render_find_overlay(zoom, cx).into_any_element());
        let goto_overlay = self.goto_open.then(|| {
            self.render_goto_line_overlay(total_lines, zoom, cx)
                .into_any_element()
        });
        let context_menu_overlay = self
            .context_menu
            .clone()
            .map(|menu| self.render_editor_context_menu(&menu, window, cx));

        div()
            .id("editor-root")
            .key_context("Editor")
            .track_focus(&self.focus_handle)
            .size_full()
            .flex()
            .flex_col()
            .overflow_hidden()
            .bg(palette.editor_bg())
            .on_action(cx.listener(Self::on_save_action))
            .on_action(cx.listener(Self::on_save_as_action))
            .on_action(cx.listener(Self::on_undo_action))
            .on_action(cx.listener(Self::on_redo_action))
            .on_action(cx.listener(Self::on_cut_action))
            .on_action(cx.listener(Self::on_copy_action))
            .on_action(cx.listener(Self::on_paste_action))
            .on_action(cx.listener(Self::on_select_all_action))
            .on_action(cx.listener(Self::on_find_action))
            .on_action(cx.listener(Self::on_find_replace_action))
            .on_action(cx.listener(Self::on_go_to_line_action))
            .on_action(cx.listener(Self::on_toggle_comment_action))
            .on_action(cx.listener(Self::on_toggle_word_wrap_action))
            .on_action(cx.listener(Self::on_cycle_indentation_action))
            .on_action(cx.listener(Self::on_trim_trailing_whitespace_action))
            .on_action(cx.listener(Self::on_sort_lines_ascending_action))
            .on_action(cx.listener(Self::on_transform_to_uppercase_action))
            .on_action(cx.listener(Self::on_transform_to_lowercase_action))
            .on_action(cx.listener(Self::on_select_line_action))
            .on_action(cx.listener(Self::on_select_next_occurrence_action))
            .on_action(cx.listener(Self::on_move_line_up_action))
            .on_action(cx.listener(Self::on_move_line_down_action))
            .on_action(cx.listener(Self::on_duplicate_line_up_action))
            .on_action(cx.listener(Self::on_duplicate_line_down_action))
            .on_action(cx.listener(Self::on_delete_line_action))
            .on_action(cx.listener(Self::on_insert_line_below_action))
            .on_action(cx.listener(Self::on_insert_line_above_action))
            .on_key_down(cx.listener(Self::handle_key_down))
            .child(breadcrumbs)
            .child(
                div()
                    .id("editor-canvas-host")
                    .relative()
                    .flex_1()
                    .min_h(px(0.0))
                    .overflow_hidden()
                    .on_mouse_down(MouseButton::Left, cx.listener(Self::handle_mouse_down))
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(Self::handle_right_mouse_down),
                    )
                    .on_mouse_move(cx.listener(Self::handle_mouse_move))
                    .on_mouse_up(MouseButton::Left, cx.listener(Self::handle_mouse_up))
                    .on_mouse_up_out(MouseButton::Left, cx.listener(Self::handle_mouse_up))
                    .on_scroll_wheel(cx.listener(Self::handle_scroll_wheel))
                    .child(canvas_el)
                    .when_some(find_overlay, |el, ov| el.child(ov))
                    .when_some(goto_overlay, |el, ov| el.child(ov))
                    .when_some(context_menu_overlay, |el, ov| el.child(ov)),
            )
            .into_any_element()
    }
}
