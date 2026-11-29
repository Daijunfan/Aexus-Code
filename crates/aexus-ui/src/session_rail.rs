//! Right AI Session / Chat Panel (`SessionRailView`) — Structural Fix #5.
//!
//! Renders an authentic 35px VS Code Secondary Side Bar AI Chat with:
//! - Minimal 35px `CHAT` header + compact session dropdown + ONLY 2 icon buttons (`+`, `×`)
//! - Flat clean conversation feed (no outer card around assistant responses)
//! - Code blocks with `26px` header + `icon::COPY` SVG button
//! - Collapsible tool/thinking rows with `icon::CHEVRON_RIGHT` / `icon::CHEVRON_DOWN`
//! - Scroll-lock floating `"Jump to latest"` pill when scrolled up
//! - VS Code rounded composer card with top context chips, full 8-method CJK IME
//!   `EntityInputHandler`, single 30px inline footer (`Engine`, `Model`, `Effort`
//!   dropdown triggers + `icon::SEND`/`icon::STOP_CIRCLE` action button), and
//!   ultra-slim 3px CTX progress bar.

use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::Arc;
use std::time::Duration;

use aexus_contract::{
    EngineKind, EngineProbeStatus, HostId, ModelDescriptor, SessionEvent, SessionEventKind,
    SessionId, SessionState, SessionSummary, ThinkingEffort,
};
use aexus_design::EngineBrand;
use aexus_design::geometry::PANEL_HEADER_HEIGHT_PX;
use aexus_session::{
    CreateSessionParams, MarkdownBlock, MarkdownBlockKind, clamp_effort_for_model,
    default_models_for_engine, supported_efforts_for_model,
};
use gpui::prelude::*;
use gpui::{
    App, AsyncApp, Bounds, ClipboardItem, Context, ElementInputHandler, EntityInputHandler,
    FocusHandle, Focusable, FontWeight, KeyDownEvent, Pixels, Point, ScrollHandle, SharedString,
    TextRun, UTF16Selection, UnderlineStyle, Window, canvas, div, fill, point, px, rgb, rgba, size,
};

use crate::assets::{codicon, icon};
use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{hsla_color, mono_font, rgba_color, ui_font};

const COMPOSER_FONT_SIZE_PX: f32 = 13.0;
const COMPOSER_LINE_HEIGHT_PX: f32 = 18.0;
const SESSION_POLL_MS: u64 = 80;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChatMenu {
    Sessions,
    Engine,
    Model,
    Effort,
}

/// GPUI Right AI Secondary Side Bar Chat with 0-jump Markdown, scroll-lock, and CJK IME composer.
pub struct SessionRailView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    scroll_handle: ScrollHandle,

    // Cached async snapshots from SessionManager
    sessions: Vec<SessionSummary>,
    active_session_id: Option<SessionId>,
    detached_tabs: HashSet<SessionId>,
    probe_status: HashMap<EngineKind, EngineProbeStatus>,
    active_blocks: Vec<Arc<MarkdownBlock>>,
    active_events: Vec<SessionEvent>,
    expanded_tools: HashSet<String>,

    // Selected defaults when creating a new session
    selected_engine: EngineKind,
    selected_model: Option<String>,
    selected_effort: Option<ThinkingEffort>,

    // Active floating dropdown menu (only one open at a time)
    open_menu: Option<ChatMenu>,

    // Scroll-lock state
    scroll_locked: bool,
    last_block_count: usize,
    last_event_count: usize,

    // Composer text & IME state (UTF-8 byte offsets internally; converted to/from UTF-16 for IME)
    composer_text: String,
    selected_range: Range<usize>,
    selection_reversed: bool,
    marked_range: Option<Range<usize>>,
    composer_bounds: Option<Bounds<Pixels>>,
    status_notice: Option<String>,
}

impl SessionRailView {
    pub fn new(ctx: WorkbenchContext, cx: &mut Context<Self>) -> Self {
        let focus_handle = cx.focus_handle();
        let scroll_handle = ScrollHandle::new();

        // Trigger initial background engine probe + session refresh
        let init_ctx = ctx.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let probe_handle = init_ctx.tokio.spawn({
                let sessions = init_ctx.sessions.clone();
                async move { sessions.probe_cache().probe(None, false).await }
            });
            if let Ok(statuses) = probe_handle.await {
                let _ = this.update(cx, |view, cx| {
                    for st in statuses {
                        view.probe_status.insert(st.engine, st);
                    }
                    cx.notify();
                });
            }
        })
        .detach();

        // Periodic lightweight sync for streaming tokens & session state
        let poll_ctx = ctx.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let mut ui_rx = poll_ctx.ui_events.subscribe();
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(SESSION_POLL_MS))
                    .await;

                let mut force_refresh = false;
                while let Ok(ev) = ui_rx.try_recv() {
                    if matches!(
                        ev,
                        UiRefreshEvent::SessionChanged | UiRefreshEvent::ThemeChanged
                    ) {
                        force_refresh = true;
                    }
                }

                let active_id_opt = this
                    .read_with(cx, |view, _| view.active_session_id.clone())
                    .ok()
                    .flatten();

                let fetch_handle = poll_ctx.tokio.spawn({
                    let sessions = poll_ctx.sessions.clone();
                    async move {
                        let list = sessions.list(None, None).await;
                        let target_id = active_id_opt.or_else(|| list.first().map(|s| s.id.clone()));
                        let (blocks, events) = if let Some(ref sid) = target_id {
                            let b = sessions.markdown_blocks(sid).await.unwrap_or_default();
                            let e = sessions.history(sid, None, None).await.unwrap_or_default();
                            (b, e)
                        } else {
                            (Vec::new(), Vec::new())
                        };
                        (list, target_id, blocks, events)
                    }
                });

                let Ok((list, target_id, blocks, events)) = fetch_handle.await else {
                    break;
                };

                let keep_running = this
                    .update(cx, |view, cx| {
                        let changed = force_refresh
                            || view.sessions != list
                            || view.active_blocks.len() != blocks.len()
                            || view.active_events.len() != events.len()
                            || view.active_blocks.last() != blocks.last();

                        if changed {
                            view.sessions = list;
                            if view.active_session_id.is_none() {
                                view.active_session_id = target_id;
                            }
                            let grew = blocks.len() > view.last_block_count
                                || events.len() > view.last_event_count;
                            view.last_block_count = blocks.len();
                            view.last_event_count = events.len();
                            view.active_blocks = blocks;
                            view.active_events = events;

                            view.update_scroll_lock_from_handle();
                            if grew && !view.scroll_locked {
                                view.scroll_to_bottom();
                            }
                            cx.notify();
                        }
                    })
                    .is_ok();
                if !keep_running {
                    break;
                }
            }
        })
        .detach();

        let default_model = default_models_for_engine(EngineKind::Claude)
            .first()
            .map(|m| m.id.clone());
        let default_effort = default_model.as_deref().and_then(|m| {
            clamp_effort_for_model(EngineKind::Claude, m, Some(ThinkingEffort::Medium), None)
        });

        Self {
            ctx,
            focus_handle,
            scroll_handle,
            sessions: Vec::new(),
            active_session_id: None,
            detached_tabs: HashSet::new(),
            probe_status: HashMap::new(),
            active_blocks: Vec::new(),
            active_events: Vec::new(),
            expanded_tools: HashSet::new(),
            selected_engine: EngineKind::Claude,
            selected_model: default_model,
            selected_effort: default_effort,
            open_menu: None,
            scroll_locked: false,
            last_block_count: 0,
            last_event_count: 0,
            composer_text: String::new(),
            selected_range: 0..0,
            selection_reversed: false,
            marked_range: None,
            composer_bounds: None,
            status_notice: None,
        }
    }

    fn toggle_menu(&mut self, menu: ChatMenu, cx: &mut Context<Self>) {
        if self.open_menu == Some(menu) {
            self.open_menu = None;
        } else {
            self.open_menu = Some(menu);
        }
        cx.notify();
    }

    fn update_scroll_lock_from_handle(&mut self) {
        let max_y: f32 = self.scroll_handle.max_offset().height.into();
        let cur_y: f32 = self.scroll_handle.offset().y.into();
        if max_y <= 1.0 {
            self.scroll_locked = false;
        } else {
            let dist_from_bottom = (max_y + cur_y).max(0.0);
            self.scroll_locked = dist_from_bottom > 28.0;
        }
    }

    fn scroll_to_bottom(&mut self) {
        let max_h = self.scroll_handle.max_offset().height;
        self.scroll_handle.set_offset(point(px(0.0), -max_h));
        self.scroll_locked = false;
    }

    fn active_session(&self) -> Option<&SessionSummary> {
        self.active_session_id
            .as_ref()
            .and_then(|id| self.sessions.iter().find(|s| &s.id == id))
    }

    fn models_for_engine(&self, engine: EngineKind) -> Vec<ModelDescriptor> {
        if let Some(status) = self.probe_status.get(&engine)
            && !status.models.is_empty()
        {
            return status.models.clone();
        }
        default_models_for_engine(engine)
    }

    fn current_engine(&self) -> EngineKind {
        self.active_session()
            .map(|s| s.engine)
            .unwrap_or(self.selected_engine)
    }

    fn current_model(&self) -> String {
        if let Some(m) = self.active_session().and_then(|s| s.model.clone()) {
            return m;
        }
        if let Some(ref m) = self.selected_model {
            return m.clone();
        }
        self.models_for_engine(self.current_engine())
            .first()
            .map(|m| m.id.clone())
            .unwrap_or_else(|| "default".to_owned())
    }

    fn current_effort(&self) -> Option<ThinkingEffort> {
        let engine = self.current_engine();
        let model = self.current_model();
        let raw = self
            .active_session()
            .and_then(|s| s.effort)
            .or(self.selected_effort);
        clamp_effort_for_model(engine, &model, raw, None)
    }

    fn create_new_session(&mut self, engine: EngineKind, cx: &mut Context<Self>) {
        self.open_menu = None;
        self.selected_engine = engine;
        let models = self.models_for_engine(engine);
        let model = models.first().map(|m| m.id.clone());
        let effort = model.as_deref().and_then(|m| {
            clamp_effort_for_model(engine, m, Some(ThinkingEffort::Medium), None)
        });
        self.selected_model = model.clone();
        self.selected_effort = effort;

        let cwd = self
            .ctx
            .current_workspace()
            .map(|w| w.root.path)
            .unwrap_or_else(|| {
                dirs::home_dir()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_else(|| ".".to_owned())
            });
        let host = self
            .ctx
            .active_host
            .read()
            .ok()
            .map(|h| h.clone())
            .unwrap_or_else(HostId::local);

        let sessions = self.ctx.sessions.clone();
        let ui_events = self.ctx.ui_events.clone();
        let handle = self.ctx.tokio.spawn(async move {
            sessions
                .create(CreateSessionParams {
                    engine,
                    model,
                    effort,
                    host,
                    cwd,
                    title: None,
                })
                .await
        });

        cx.spawn(async move |this, cx: &mut AsyncApp| {
            if let Ok(summary) = handle.await {
                let _ = ui_events.send(UiRefreshEvent::SessionChanged);
                let _ = this.update(cx, |view, cx| {
                    view.detached_tabs.remove(&summary.id);
                    view.active_session_id = Some(summary.id.clone());
                    view.sessions.insert(0, summary);
                    view.active_blocks.clear();
                    view.active_events.clear();
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /// Close Secondary Side Bar: detaches UI cleanly (NEVER kills running turns!)
    /// and hides the right panel in active mode layout memory.
    fn close_secondary_sidebar(&mut self, cx: &mut Context<Self>) {
        self.open_menu = None;
        if let Some(id) = self.active_session_id.clone() {
            let sessions = self.ctx.sessions.clone();
            self.ctx.tokio.spawn(async move {
                let _ = sessions.detach_ui(&id).await;
            });
        }
        if let Ok(mut layout) = self.ctx.layout.write() {
            layout.active_memory_mut().right_open = false;
            layout.bump_epoch();
        }
        self.ctx.persist_layout();
        self.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
        cx.notify();
    }

    fn delete_session(&mut self, id: SessionId, cx: &mut Context<Self>) {
        self.detached_tabs.remove(&id);
        if self.active_session_id.as_ref() == Some(&id) {
            self.active_session_id = self
                .sessions
                .iter()
                .find(|s| s.id != id)
                .map(|s| s.id.clone());
        }
        let sessions = self.ctx.sessions.clone();
        let ui_events = self.ctx.ui_events.clone();
        self.ctx.tokio.spawn(async move {
            let _ = sessions.delete(&id).await;
            let _ = ui_events.send(UiRefreshEvent::SessionChanged);
        });
        cx.notify();
    }

    fn select_model(&mut self, next_model: String, cx: &mut Context<Self>) {
        self.open_menu = None;
        let engine = self.current_engine();
        let next_effort = clamp_effort_for_model(engine, &next_model, self.current_effort(), None);
        self.selected_model = Some(next_model.clone());
        self.selected_effort = next_effort;

        if let Some(sid) = self.active_session_id.clone() {
            let sessions = self.ctx.sessions.clone();
            let ui_events = self.ctx.ui_events.clone();
            self.ctx.tokio.spawn(async move {
                let _ = sessions.set_model(&sid, next_model, next_effort).await;
                let _ = ui_events.send(UiRefreshEvent::SessionChanged);
            });
        }
        cx.notify();
    }

    fn select_effort(&mut self, effort: ThinkingEffort, cx: &mut Context<Self>) {
        self.open_menu = None;
        let engine = self.current_engine();
        let model = self.current_model();
        let clamped = clamp_effort_for_model(engine, &model, Some(effort), None);
        self.selected_effort = clamped;

        if let Some(sid) = self.active_session_id.clone() {
            let sessions = self.ctx.sessions.clone();
            let ui_events = self.ctx.ui_events.clone();
            self.ctx.tokio.spawn(async move {
                let _ = sessions.set_model(&sid, model, clamped).await;
                let _ = ui_events.send(UiRefreshEvent::SessionChanged);
            });
        }
        cx.notify();
    }

    fn remove_chip(&mut self, chip_id: String, cx: &mut Context<Self>) {
        let Some(sid) = self.active_session_id.clone() else {
            return;
        };
        let sessions = self.ctx.sessions.clone();
        let ui_events = self.ctx.ui_events.clone();
        self.ctx.tokio.spawn(async move {
            let _ = sessions.remove_context_chip(&sid, &chip_id).await;
            let _ = ui_events.send(UiRefreshEvent::SessionChanged);
        });
        cx.notify();
    }

    fn submit_composer(&mut self, cx: &mut Context<Self>) {
        let text = self.composer_text.trim().to_owned();
        if text.is_empty() {
            return;
        }
        self.open_menu = None;
        self.composer_text.clear();
        self.selected_range = 0..0;
        self.marked_range = None;
        self.scroll_locked = false;

        let active_id = self.active_session_id.clone();
        let is_running = self
            .active_session()
            .is_some_and(|s| s.state == SessionState::Running);
        let engine = self.selected_engine;
        let model = self.selected_model.clone();
        let effort = self.selected_effort;
        let cwd = self
            .ctx
            .current_workspace()
            .map(|w| w.root.path)
            .unwrap_or_else(|| ".".to_owned());
        let host = self
            .ctx
            .active_host
            .read()
            .ok()
            .map(|h| h.clone())
            .unwrap_or_else(HostId::local);

        let sessions = self.ctx.sessions.clone();
        let ui_events = self.ctx.ui_events.clone();
        let handle = self.ctx.tokio.spawn(async move {
            let sid = match active_id {
                Some(id) => id,
                None => {
                    let created = sessions
                        .create(CreateSessionParams {
                            engine,
                            model,
                            effort,
                            host,
                            cwd,
                            title: None,
                        })
                        .await;
                    created.id
                }
            };
            let res = if is_running {
                sessions.steer(&sid, text).await
            } else {
                sessions.send(&sid, text, Vec::new()).await
            };
            let _ = ui_events.send(UiRefreshEvent::SessionChanged);
            (sid, res.err().map(|e| e.to_string()))
        });

        cx.spawn(async move |this, cx: &mut AsyncApp| {
            if let Ok((sid, maybe_err)) = handle.await {
                let _ = this.update(cx, |view, cx| {
                    view.active_session_id = Some(sid);
                    view.status_notice = maybe_err;
                    cx.notify();
                });
            }
        })
        .detach();
        cx.notify();
    }

    fn interrupt_active_turn(&mut self, cx: &mut Context<Self>) {
        let Some(sid) = self.active_session_id.clone() else {
            return;
        };
        let sessions = self.ctx.sessions.clone();
        let ui_events = self.ctx.ui_events.clone();
        self.ctx.tokio.spawn(async move {
            let _ = sessions.interrupt(&sid).await;
            let _ = ui_events.send(UiRefreshEvent::SessionChanged);
        });
        cx.notify();
    }

    // --- UTF-8 <-> UTF-16 helpers for EntityInputHandler (CJK IME) ---

    fn offset_to_utf16(&self, byte_offset: usize) -> usize {
        let clamped = byte_offset.min(self.composer_text.len());
        let mut utf16 = 0usize;
        for (idx, ch) in self.composer_text.char_indices() {
            if idx >= clamped {
                break;
            }
            utf16 += ch.len_utf16();
        }
        utf16
    }

    fn offset_from_utf16(&self, utf16_offset: usize) -> usize {
        let mut utf16 = 0usize;
        for (idx, ch) in self.composer_text.char_indices() {
            if utf16 >= utf16_offset {
                return idx;
            }
            utf16 += ch.len_utf16();
        }
        self.composer_text.len()
    }

    fn range_to_utf16(&self, range: &Range<usize>) -> Range<usize> {
        self.offset_to_utf16(range.start)..self.offset_to_utf16(range.end)
    }

    fn range_from_utf16(&self, range_utf16: &Range<usize>) -> Range<usize> {
        self.offset_from_utf16(range_utf16.start)..self.offset_from_utf16(range_utf16.end)
    }

    fn prev_char_boundary(&self, offset: usize) -> usize {
        let mut idx = offset.min(self.composer_text.len());
        while idx > 0 {
            idx -= 1;
            if self.composer_text.is_char_boundary(idx) {
                return idx;
            }
        }
        0
    }

    fn next_char_boundary(&self, offset: usize) -> usize {
        let len = self.composer_text.len();
        let mut idx = offset.min(len);
        while idx < len {
            idx += 1;
            if self.composer_text.is_char_boundary(idx) {
                return idx;
            }
        }
        len
    }

    fn handle_composer_key_down(
        &mut self,
        ev: &KeyDownEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mods = ev.keystroke.modifiers;
        let key = ev.keystroke.key.as_str();

        if key == "escape" && self.open_menu.is_some() {
            self.open_menu = None;
            cx.notify();
            return;
        }

        // While IME composition is active, let the OS IME handle Enter/Backspace/etc.
        if self.marked_range.is_some() {
            return;
        }

        if mods.platform && key == "a" {
            self.selected_range = 0..self.composer_text.len();
            self.selection_reversed = false;
            cx.notify();
            return;
        }
        if mods.platform && key == "v" {
            if let Some(item) = cx.read_from_clipboard()
                && let Some(text) = item.text()
            {
                let start = self.selected_range.start.min(self.composer_text.len());
                let end = self.selected_range.end.min(self.composer_text.len());
                self.composer_text.replace_range(start..end, &text);
                let cursor = start + text.len();
                self.selected_range = cursor..cursor;
                cx.notify();
            }
            return;
        }
        if mods.platform {
            return;
        }

        match key {
            "enter" => {
                if mods.shift {
                    let start = self.selected_range.start.min(self.composer_text.len());
                    let end = self.selected_range.end.min(self.composer_text.len());
                    self.composer_text.replace_range(start..end, "\n");
                    let next = start + 1;
                    self.selected_range = next..next;
                    cx.notify();
                } else {
                    self.submit_composer(cx);
                }
            }
            "backspace" => {
                if self.selected_range.start != self.selected_range.end {
                    let start = self.selected_range.start.min(self.composer_text.len());
                    let end = self.selected_range.end.min(self.composer_text.len());
                    self.composer_text.replace_range(start..end, "");
                    self.selected_range = start..start;
                    cx.notify();
                } else if self.selected_range.start > 0 {
                    let prev = self.prev_char_boundary(self.selected_range.start);
                    let cur = self.selected_range.start.min(self.composer_text.len());
                    self.composer_text.replace_range(prev..cur, "");
                    self.selected_range = prev..prev;
                    cx.notify();
                }
            }
            "left" => {
                let next = self.prev_char_boundary(self.selected_range.start);
                self.selected_range = next..next;
                cx.notify();
            }
            "right" => {
                let next = self.next_char_boundary(self.selected_range.end);
                self.selected_range = next..next;
                cx.notify();
            }
            "home" => {
                self.selected_range = 0..0;
                cx.notify();
            }
            "end" => {
                let end = self.composer_text.len();
                self.selected_range = end..end;
                cx.notify();
            }
            _ => {}
        }
    }

    fn render_header(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let hover_bg = rgba_color(t.command_center_hover_bg);
        let icon_color = hsla_color(t.text_primary);
        let active_title = self
            .active_session()
            .map(|s| s.title.clone())
            .unwrap_or_else(|| "New Chat".to_owned());
        let engine = self.current_engine();
        let menu_open = self.open_menu == Some(ChatMenu::Sessions);

        let left = div()
            .flex()
            .items_center()
            .gap(px(8.0))
            .min_w_0()
            .flex_1()
            .child(
                div()
                    .text_size(px(11.0))
                    .text_color(rgba_color(t.text_primary))
                    .flex_shrink_0()
                    .child("CHAT"),
            )
            .child(
                div()
                    .id("chat-session-dropdown-trigger")
                    .h(px(22.0))
                    .max_w(px(210.0))
                    .px(px(8.0))
                    .rounded(px(999.0))
                    .border_1()
                    .border_color(rgba_color(t.border_subtle))
                    .when(menu_open, |el| el.bg(hover_bg))
                    .hover(move |s| s.bg(hover_bg))
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.toggle_menu(ChatMenu::Sessions, cx);
                    }))
                    .child(
                        div()
                            .text_size(px(11.0))
                            .text_color(rgba_color(t.text_muted))
                            .truncate()
                            .child(active_title),
                    )
                    .child(codicon(
                        icon::CHEVRON_DOWN,
                        12.0,
                        hsla_color(t.text_muted),
                    )),
            );

        // Right: ONLY 2 crisp 22×22px monochrome SVG buttons (New Chat + Close Secondary Side Bar)
        let right = div()
            .flex()
            .items_center()
            .gap(px(2.0))
            .flex_shrink_0()
            .child(
                div()
                    .id("session-new-btn")
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.create_new_session(engine, cx);
                    }))
                    .child(codicon(icon::ADD, 16.0, icon_color)),
            )
            .child(
                div()
                    .id("session-close-sidebar-btn")
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.close_secondary_sidebar(cx);
                    }))
                    .child(codicon(icon::CLOSE, 16.0, icon_color)),
            );

        div()
            .id("chat-sidebar-header")
            .h(px(PANEL_HEADER_HEIGHT_PX))
            .w_full()
            .flex_shrink_0()
            .pl(px(14.0))
            .pr(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .bg(rgba_color(t.right_panel_bg))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .child(left)
            .child(right)
    }

    fn render_sessions_dropdown(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let popover_bg = if t.appearance.is_dark() {
            rgb(0x252526)
        } else {
            rgb(0xF8F8F8)
        };
        let hover_bg = rgba_color(t.list_hover_bg);

        let mut list = div()
            .id("chat-sessions-dropdown")
            .absolute()
            .top(px(PANEL_HEADER_HEIGHT_PX + 2.0))
            .left(px(12.0))
            .right(px(12.0))
            .max_h(px(260.0))
            .overflow_y_scroll()
            .p(px(4.0))
            .rounded(px(6.0))
            .bg(popover_bg)
            .border_1()
            .border_color(rgba_color(t.input_border))
            .shadow_md()
            .flex()
            .flex_col()
            .gap(px(2.0));

        if self.sessions.is_empty() {
            list = list.child(
                div()
                    .px(px(8.0))
                    .py(px(6.0))
                    .text_size(px(12.0))
                    .text_color(rgba_color(t.text_muted))
                    .child("No active sessions"),
            );
        } else {
            for s in &self.sessions {
                let is_active = self.active_session_id.as_ref() == Some(&s.id);
                let select_id = s.id.clone();
                let del_id = s.id.clone();
                let state_dot = match s.state {
                    SessionState::Running => rgba_color(t.border_focus),
                    SessionState::Error => rgba_color(t.danger),
                    SessionState::Idle => rgba_color(t.success),
                    SessionState::Detached => rgba_color(t.text_muted),
                };

                list = list.child(
                    div()
                        .id(SharedString::from(format!("sess-drop-{}", s.id)))
                        .h(px(26.0))
                        .flex_shrink_0()
                        .px(px(8.0))
                        .rounded(px(4.0))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(6.0))
                        .cursor_pointer()
                        .when(is_active, |el| {
                            el.bg(rgba_color(t.list_active_selection_bg))
                        })
                        .when(!is_active, |el| el.hover(move |s| s.bg(hover_bg)))
                        .on_click(cx.listener(move |this, _, _w, cx| {
                            this.detached_tabs.remove(&select_id);
                            this.active_session_id = Some(select_id.clone());
                            this.open_menu = None;
                            this.scroll_locked = false;
                            cx.notify();
                        }))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .min_w_0()
                                .flex_1()
                                .child(
                                    div()
                                        .w(px(6.0))
                                        .h(px(6.0))
                                        .rounded_full()
                                        .flex_shrink_0()
                                        .bg(state_dot),
                                )
                                .child(
                                    div()
                                        .text_size(px(12.0))
                                        .text_color(if is_active {
                                            rgba_color(t.list_active_selection_fg)
                                        } else {
                                            rgba_color(t.text_primary)
                                        })
                                        .truncate()
                                        .child(s.title.clone()),
                                ),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("sess-drop-del-{}", s.id)))
                                .w(px(20.0))
                                .h(px(20.0))
                                .rounded(px(3.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .flex_shrink_0()
                                .hover(|s| s.bg(rgba_color(t.command_center_hover_bg)))
                                .on_click(cx.listener(move |this, _, _w, cx| {
                                    this.delete_session(del_id.clone(), cx);
                                }))
                                .child(codicon(icon::TRASH, 12.0, hsla_color(t.text_muted))),
                        ),
                );
            }
        }

        list
    }

    fn render_markdown_feed(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let is_running = self
            .active_session()
            .is_some_and(|s| s.state == SessionState::Running);

        let user_card_bg = if is_dark {
            rgb(0x242424)
        } else {
            rgb(0xEFEFEF)
        };
        let user_card_border = if is_dark {
            rgba(0xFFFFFF14)
        } else {
            rgba(0x00000014)
        };
        let hover_bg = rgba_color(t.command_center_hover_bg);

        let mut feed = div()
            .id("session-markdown-feed")
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(&self.scroll_handle)
            .flex()
            .flex_col()
            .gap(px(12.0))
            .px(px(14.0))
            .py(px(10.0))
            .text_size(px(13.0))
            .text_color(rgba_color(t.text_primary));

        if self.active_events.is_empty() && self.active_blocks.is_empty() {
            feed = feed.child(
                div()
                    .flex_1()
                    .py(px(40.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(px(8.0))
                    .child(codicon(
                        icon::SPARK,
                        22.0,
                        hsla_color(t.text_muted.with_alpha(0.55)),
                    ))
                    .child(
                        div()
                            .text_size(px(12.0))
                            .text_color(rgba_color(t.text_muted))
                            .child("Ask anything about your workspace"),
                    ),
            );
        } else {
            for ev in &self.active_events {
                match &ev.kind {
                    SessionEventKind::UserMessage { text, chips } => {
                        let mut bubble = div()
                            .ml_auto()
                            .max_w(px(340.0))
                            .px(px(12.0))
                            .py(px(8.0))
                            .rounded(px(12.0))
                            .bg(user_card_bg)
                            .border_1()
                            .border_color(user_card_border)
                            .text_size(px(13.0))
                            .text_color(rgba_color(t.text_primary))
                            .child(text.clone());

                        if !chips.is_empty() {
                            let chip_summary = chips
                                .iter()
                                .map(|c| c.label.clone())
                                .collect::<Vec<_>>()
                                .join(" · ");
                            bubble = bubble.child(
                                div()
                                    .mt(px(4.0))
                                    .text_size(px(11.0))
                                    .text_color(rgba_color(t.text_muted))
                                    .child(chip_summary),
                            );
                        }
                        feed = feed.child(bubble);
                    }
                    SessionEventKind::ToolCall {
                        call_id,
                        name,
                        input,
                    } => {
                        let expanded = self.expanded_tools.contains(call_id);
                        let toggle_id = call_id.clone();
                        let mut row = div()
                            .id(SharedString::from(format!("tool-call-{call_id}")))
                            .w_full()
                            .pl(px(10.0))
                            .py(px(2.0))
                            .border_l_2()
                            .border_color(rgba_color(t.border_focus.with_alpha(0.40)))
                            .cursor_pointer()
                            .flex()
                            .flex_col()
                            .gap(px(4.0))
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                if !this.expanded_tools.remove(&toggle_id) {
                                    this.expanded_tools.insert(toggle_id.clone());
                                }
                                cx.notify();
                            }))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(5.0))
                                    .text_size(px(12.0))
                                    .text_color(rgba_color(t.text_muted))
                                    .child(codicon(
                                        if expanded {
                                            icon::CHEVRON_DOWN
                                        } else {
                                            icon::CHEVRON_RIGHT
                                        },
                                        12.0,
                                        hsla_color(t.text_muted),
                                    ))
                                    .child(format!("Tool: {name}")),
                            );

                        if expanded {
                            let pretty =
                                serde_json::to_string_pretty(input).unwrap_or_default();
                            row = row.child(
                                div()
                                    .p(px(8.0))
                                    .rounded(px(6.0))
                                    .bg(rgba_color(t.editor_bg))
                                    .border_1()
                                    .border_color(rgba_color(t.border_subtle))
                                    .font(mono_font())
                                    .text_size(px(11.5))
                                    .text_color(rgba_color(t.text_muted))
                                    .child(pretty),
                            );
                        }
                        feed = feed.child(row);
                    }
                    SessionEventKind::ToolResult {
                        call_id,
                        name,
                        output,
                        is_error,
                        ..
                    } => {
                        let key = format!("res-{call_id}");
                        let expanded = self.expanded_tools.contains(&key);
                        let toggle_key = key.clone();
                        let status_color = if *is_error { t.danger } else { t.success };
                        let mut row = div()
                            .id(SharedString::from(format!("tool-res-{call_id}")))
                            .w_full()
                            .pl(px(10.0))
                            .py(px(2.0))
                            .border_l_2()
                            .border_color(rgba_color(status_color.with_alpha(0.45)))
                            .cursor_pointer()
                            .flex()
                            .flex_col()
                            .gap(px(4.0))
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                if !this.expanded_tools.remove(&toggle_key) {
                                    this.expanded_tools.insert(toggle_key.clone());
                                }
                                cx.notify();
                            }))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(5.0))
                                    .text_size(px(12.0))
                                    .text_color(rgba_color(t.text_muted))
                                    .child(codicon(
                                        if expanded {
                                            icon::CHEVRON_DOWN
                                        } else {
                                            icon::CHEVRON_RIGHT
                                        },
                                        12.0,
                                        hsla_color(t.text_muted),
                                    ))
                                    .child(codicon(
                                        if *is_error { icon::CLOSE } else { icon::CHECK },
                                        12.0,
                                        hsla_color(status_color),
                                    ))
                                    .child(if *is_error {
                                        format!("{name} failed")
                                    } else {
                                        format!("{name} completed")
                                    }),
                            );

                        if expanded && !output.is_empty() {
                            row = row.child(
                                div()
                                    .p(px(8.0))
                                    .rounded(px(6.0))
                                    .bg(rgba_color(t.editor_bg))
                                    .border_1()
                                    .border_color(rgba_color(t.border_subtle))
                                    .font(mono_font())
                                    .text_size(px(11.5))
                                    .text_color(rgba_color(t.text_secondary))
                                    .child(output.clone()),
                            );
                        }
                        feed = feed.child(row);
                    }
                    SessionEventKind::Error { message } => {
                        feed = feed.child(
                            div()
                                .w_full()
                                .px(px(10.0))
                                .py(px(6.0))
                                .rounded(px(6.0))
                                .bg(rgba_color(t.danger.with_alpha(0.12)))
                                .border_1()
                                .border_color(rgba_color(t.danger.with_alpha(0.35)))
                                .text_size(px(12.0))
                                .text_color(rgba_color(t.danger))
                                .child(format!("Error: {message}")),
                        );
                    }
                    _ => {}
                }
            }

            // Flat assistant Markdown directly on #181818/#F8F8F8 (NO outer card border!)
            if !self.active_blocks.is_empty() {
                let mut assistant_wrap = div().w_full().flex().flex_col().gap(px(8.0));

                for block in &self.active_blocks {
                    match &block.kind {
                        MarkdownBlockKind::Heading { level, text } => {
                            let sz = match level {
                                1 => px(16.0),
                                2 => px(14.5),
                                _ => px(13.5),
                            };
                            assistant_wrap = assistant_wrap.child(
                                div()
                                    .text_size(sz)
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgba_color(t.text_strong))
                                    .child(text.clone()),
                            );
                        }
                        MarkdownBlockKind::Paragraph { text } => {
                            assistant_wrap = assistant_wrap.child(
                                div()
                                    .text_size(px(13.0))
                                    .text_color(rgba_color(t.text_primary))
                                    .child(text.clone()),
                            );
                        }
                        MarkdownBlockKind::CodeBlock { lang, code, .. } => {
                            let lang_label = lang
                                .as_deref()
                                .filter(|l| !l.is_empty())
                                .unwrap_or("text")
                                .to_owned();
                            let code_copy = code.clone();
                            let bid = block.block_id;
                            assistant_wrap = assistant_wrap.child(
                                div()
                                    .w_full()
                                    .rounded(px(8.0))
                                    .bg(rgba_color(t.editor_bg))
                                    .border_1()
                                    .border_color(rgba_color(t.border_subtle))
                                    .overflow_hidden()
                                    .flex()
                                    .flex_col()
                                    .child(
                                        div()
                                            .h(px(26.0))
                                            .px(px(10.0))
                                            .flex()
                                            .items_center()
                                            .justify_between()
                                            .border_b_1()
                                            .border_color(rgba_color(t.border_subtle))
                                            .child(
                                                div()
                                                    .text_size(px(11.0))
                                                    .text_color(rgba_color(t.text_muted))
                                                    .child(lang_label),
                                            )
                                            .child(
                                                div()
                                                    .id(SharedString::from(format!(
                                                        "copy-code-{bid}"
                                                    )))
                                                    .w(px(20.0))
                                                    .h(px(20.0))
                                                    .rounded(px(4.0))
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .cursor_pointer()
                                                    .hover(move |s| s.bg(hover_bg))
                                                    .on_click(cx.listener(
                                                        move |_this, _, _w, cx| {
                                                            cx.write_to_clipboard(
                                                                ClipboardItem::new_string(
                                                                    code_copy.clone(),
                                                                ),
                                                            );
                                                        },
                                                    ))
                                                    .child(codicon(
                                                        icon::COPY,
                                                        14.0,
                                                        hsla_color(t.text_muted),
                                                    )),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .p(px(10.0))
                                            .font(mono_font())
                                            .text_size(px(12.0))
                                            .text_color(rgba_color(t.text_primary))
                                            .child(code.clone()),
                                    ),
                            );
                        }
                        MarkdownBlockKind::List {
                            ordered,
                            start,
                            items,
                        } => {
                            let mut list_el = div().flex().flex_col().gap(px(4.0)).pl(px(10.0));
                            let base = start.unwrap_or(1);
                            for (i, item) in items.iter().enumerate() {
                                let bullet = if *ordered {
                                    format!("{}. ", base + i as u64)
                                } else {
                                    "• ".to_owned()
                                };
                                list_el = list_el.child(
                                    div()
                                        .text_size(px(13.0))
                                        .text_color(rgba_color(t.text_primary))
                                        .child(format!("{bullet}{item}")),
                                );
                            }
                            assistant_wrap = assistant_wrap.child(list_el);
                        }
                        MarkdownBlockKind::Quote { text } => {
                            assistant_wrap = assistant_wrap.child(
                                div()
                                    .pl(px(10.0))
                                    .border_l_2()
                                    .border_color(rgba_color(t.border_focus.with_alpha(0.55)))
                                    .text_size(px(12.5))
                                    .text_color(rgba_color(t.text_muted))
                                    .child(text.clone()),
                            );
                        }
                        MarkdownBlockKind::ThematicBreak => {
                            assistant_wrap = assistant_wrap.child(
                                div()
                                    .h(px(1.0))
                                    .w_full()
                                    .my(px(4.0))
                                    .bg(rgba_color(t.border_subtle)),
                            );
                        }
                    }
                }

                feed = feed.child(assistant_wrap);
            }
        }

        if is_running {
            feed = feed.child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .text_size(px(11.5))
                    .text_color(rgba_color(t.text_muted))
                    .child(codicon(icon::SPARK, 12.0, hsla_color(t.border_focus)))
                    .child("Generating…"),
            );
        }

        feed
    }

    fn render_composer_popover(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let menu = self.open_menu?;
        if menu == ChatMenu::Sessions {
            return None;
        }
        let t = self.ctx.theme();
        let popover_bg = if t.appearance.is_dark() {
            rgb(0x252526)
        } else {
            rgb(0xF8F8F8)
        };
        let hover_bg = rgba_color(t.list_hover_bg);

        let mut panel = div()
            .id("chat-composer-popover")
            .mx(px(12.0))
            .mb(px(4.0))
            .max_h(px(220.0))
            .overflow_y_scroll()
            .p(px(4.0))
            .rounded(px(6.0))
            .bg(popover_bg)
            .border_1()
            .border_color(rgba_color(t.input_border))
            .shadow_md()
            .flex()
            .flex_col()
            .gap(px(2.0));

        match menu {
            ChatMenu::Engine => {
                let active_engine = self.current_engine();
                for engine in EngineKind::ALL {
                    let brand = engine_to_brand(engine);
                    let desc = brand.descriptor();
                    let is_selected = engine == active_engine;
                    let installed = self
                        .probe_status
                        .get(&engine)
                        .map(|p| p.installed)
                        .unwrap_or(false);

                    panel = panel.child(
                        div()
                            .id(SharedString::from(format!("engine-opt-{}", engine.as_str())))
                            .h(px(24.0))
                            .flex_shrink_0()
                            .px(px(8.0))
                            .rounded(px(4.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(6.0))
                            .cursor_pointer()
                            .when(is_selected, |el| {
                                el.bg(rgba_color(t.list_active_selection_bg))
                            })
                            .when(!is_selected, |el| el.hover(move |s| s.bg(hover_bg)))
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                this.create_new_session(engine, cx);
                            }))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .child(
                                        div()
                                            .w(px(6.0))
                                            .h(px(6.0))
                                            .rounded_full()
                                            .bg(if installed {
                                                rgba_color(t.success)
                                            } else {
                                                rgba_color(t.text_muted.with_alpha(0.4))
                                            }),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(12.0))
                                            .text_color(if is_selected {
                                                rgba_color(t.list_active_selection_fg)
                                            } else {
                                                rgba_color(t.text_primary)
                                            })
                                            .child(desc.display_name),
                                    ),
                            )
                            .when(is_selected, |el| {
                                el.child(codicon(
                                    icon::CHECK,
                                    13.0,
                                    hsla_color(t.list_active_selection_fg),
                                ))
                            }),
                    );
                }
            }
            ChatMenu::Model => {
                let engine = self.current_engine();
                let current = self.current_model();
                for model_desc in self.models_for_engine(engine) {
                    let is_selected = model_desc.id == current;
                    let mid = model_desc.id.clone();
                    let label = if model_desc.display_name.is_empty() {
                        model_desc.id.clone()
                    } else {
                        model_desc.display_name.clone()
                    };

                    panel = panel.child(
                        div()
                            .id(SharedString::from(format!("model-opt-{}", model_desc.id)))
                            .h(px(24.0))
                            .flex_shrink_0()
                            .px(px(8.0))
                            .rounded(px(4.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(6.0))
                            .cursor_pointer()
                            .when(is_selected, |el| {
                                el.bg(rgba_color(t.list_active_selection_bg))
                            })
                            .when(!is_selected, |el| el.hover(move |s| s.bg(hover_bg)))
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                this.select_model(mid.clone(), cx);
                            }))
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .text_color(if is_selected {
                                        rgba_color(t.list_active_selection_fg)
                                    } else {
                                        rgba_color(t.text_primary)
                                    })
                                    .truncate()
                                    .child(label),
                            )
                            .when(is_selected, |el| {
                                el.child(codicon(
                                    icon::CHECK,
                                    13.0,
                                    hsla_color(t.list_active_selection_fg),
                                ))
                            }),
                    );
                }
            }
            ChatMenu::Effort => {
                let engine = self.current_engine();
                let model = self.current_model();
                let current = self.current_effort();
                // Strictly respects supported_efforts_for_model / clamp_effort_for_model
                // (e.g. gemini-4-carbon NEVER shows xhigh!)
                for eff in supported_efforts_for_model(engine, &model) {
                    let is_selected = current == Some(eff);
                    panel = panel.child(
                        div()
                            .id(SharedString::from(format!("effort-opt-{}", eff.as_str())))
                            .h(px(24.0))
                            .flex_shrink_0()
                            .px(px(8.0))
                            .rounded(px(4.0))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap(px(6.0))
                            .cursor_pointer()
                            .when(is_selected, |el| {
                                el.bg(rgba_color(t.list_active_selection_bg))
                            })
                            .when(!is_selected, |el| el.hover(move |s| s.bg(hover_bg)))
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                this.select_effort(eff, cx);
                            }))
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .text_color(if is_selected {
                                        rgba_color(t.list_active_selection_fg)
                                    } else {
                                        rgba_color(t.text_primary)
                                    })
                                    .child(eff.as_str()),
                            )
                            .when(is_selected, |el| {
                                el.child(codicon(
                                    icon::CHECK,
                                    13.0,
                                    hsla_color(t.list_active_selection_fg),
                                ))
                            }),
                    );
                }
            }
            ChatMenu::Sessions => unreachable!(),
        }

        Some(panel)
    }

    fn render_composer(&self, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let is_focused = self.focus_handle.is_focused(window);
        let is_running = self
            .active_session()
            .is_some_and(|s| s.state == SessionState::Running);
        let has_text = !self.composer_text.trim().is_empty();

        let active_engine = self.current_engine();
        let active_model = self.current_model();
        let active_effort = self.current_effort();
        let supported_efforts = supported_efforts_for_model(active_engine, &active_model);
        let engine_label = engine_to_brand(active_engine).descriptor().display_name;
        let model_label = short_model_label(&active_model);

        let card_bg = if is_dark { rgb(0x242424) } else { rgb(0xFFFFFF) };
        let card_border = if is_focused {
            rgba_color(t.border_focus)
        } else {
            rgba_color(t.input_border)
        };
        let hover_bg = rgba_color(t.command_center_hover_bg);

        let text_snapshot = self.composer_text.clone();
        let selected_range = self.selected_range.clone();
        let marked_range = self.marked_range.clone();
        let focus_handle = self.focus_handle.clone();
        let view_entity = cx.entity().clone();
        let text_color = hsla_color(t.text_primary);
        let placeholder_color = hsla_color(t.input_placeholder);
        let accent_color = hsla_color(t.border_focus);
        let selection_bg = hsla_color(t.selection_bg);

        let mut card = div()
            .w_full()
            .rounded(px(12.0))
            .bg(card_bg)
            .border_1()
            .border_color(card_border)
            .flex()
            .flex_col();

        // Context chips inside TOP of composer card (ONLY shown when chips are attached)
        if let Some(chips) = self
            .active_session()
            .map(|s| s.context_chips.clone())
            .filter(|c| !c.is_empty())
        {
            let mut chips_row = div()
                .w_full()
                .px(px(10.0))
                .pt(px(8.0))
                .flex()
                .flex_wrap()
                .items_center()
                .gap(px(4.0));

            for chip in chips {
                let cid = chip.id.clone();
                chips_row = chips_row.child(
                    div()
                        .id(SharedString::from(format!("ctx-chip-{}", chip.id)))
                        .h(px(20.0))
                        .px(px(7.0))
                        .rounded(px(999.0))
                        .bg(rgba_color(t.surface_2))
                        .border_1()
                        .border_color(rgba_color(t.border_subtle))
                        .flex()
                        .items_center()
                        .gap(px(4.0))
                        .text_size(px(11.0))
                        .text_color(rgba_color(t.text_primary))
                        .child(chip.label)
                        .child(
                            div()
                                .id(SharedString::from(format!("ctx-chip-rm-{cid}")))
                                .w(px(14.0))
                                .h(px(14.0))
                                .rounded(px(3.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _w, cx| {
                                    this.remove_chip(cid.clone(), cx);
                                }))
                                .child(codicon(icon::CLOSE, 12.0, hsla_color(t.text_muted))),
                        ),
                );
            }
            card = card.child(chips_row);
        }

        // Clean IME-enabled textarea
        card = card.child(
            div()
                .id("session-composer-input")
                .w_full()
                .min_h(px(44.0))
                .max_h(px(160.0))
                .px(px(12.0))
                .pt(px(10.0))
                .pb(px(6.0))
                .cursor_text()
                .on_click(cx.listener(|this, _, window, cx| {
                    this.open_menu = None;
                    window.focus(&this.focus_handle);
                    cx.notify();
                }))
                .child(
                    canvas(
                        move |bounds, _window, _cx| bounds,
                        move |bounds, _prepaint, window, cx| {
                            let is_focused = focus_handle.is_focused(window);
                            let font = ui_font();

                            // Register full CJK/Chinese IME input handler!
                            window.handle_input(
                                &focus_handle,
                                ElementInputHandler::new(bounds, view_entity.clone()),
                                cx,
                            );

                            if text_snapshot.is_empty() {
                                let placeholder = SharedString::from("Ask AI…");
                                let run = TextRun {
                                    len: placeholder.len(),
                                    font: font.clone(),
                                    color: placeholder_color,
                                    background_color: None,
                                    underline: None,
                                    strikethrough: None,
                                };
                                let shaped = window.text_system().shape_line(
                                    placeholder,
                                    px(COMPOSER_FONT_SIZE_PX),
                                    &[run],
                                    None,
                                );
                                let _ = shaped.paint(
                                    bounds.origin,
                                    px(COMPOSER_LINE_HEIGHT_PX),
                                    window,
                                    cx,
                                );
                                if is_focused {
                                    let caret = Bounds {
                                        origin: bounds.origin,
                                        size: size(px(1.5), px(COMPOSER_LINE_HEIGHT_PX)),
                                    };
                                    window.paint_quad(fill(caret, accent_color));
                                }
                            } else {
                                let mut byte_cursor = 0usize;
                                for (line_idx, line) in text_snapshot.split('\n').enumerate() {
                                    let line_start = byte_cursor;
                                    let line_end = line_start + line.len();
                                    let y = bounds.origin.y
                                        + px(line_idx as f32 * COMPOSER_LINE_HEIGHT_PX);

                                    let mut runs = Vec::new();
                                    if !line.is_empty() {
                                        if let Some(ref mk) = marked_range
                                            && mk.start < line_end
                                            && mk.end > line_start
                                        {
                                            let rel_s = mk.start.saturating_sub(line_start);
                                            let rel_e = (mk.end.min(line_end)) - line_start;
                                            if rel_s > 0 {
                                                runs.push(TextRun {
                                                    len: rel_s,
                                                    font: font.clone(),
                                                    color: text_color,
                                                    background_color: None,
                                                    underline: None,
                                                    strikethrough: None,
                                                });
                                            }
                                            if rel_e > rel_s {
                                                runs.push(TextRun {
                                                    len: rel_e - rel_s,
                                                    font: font.clone(),
                                                    color: text_color,
                                                    background_color: Some(selection_bg),
                                                    underline: Some(UnderlineStyle {
                                                        thickness: px(1.5),
                                                        color: Some(accent_color),
                                                        wavy: false,
                                                    }),
                                                    strikethrough: None,
                                                });
                                            }
                                            if rel_e < line.len() {
                                                runs.push(TextRun {
                                                    len: line.len() - rel_e,
                                                    font: font.clone(),
                                                    color: text_color,
                                                    background_color: None,
                                                    underline: None,
                                                    strikethrough: None,
                                                });
                                            }
                                        } else {
                                            runs.push(TextRun {
                                                len: line.len(),
                                                font: font.clone(),
                                                color: text_color,
                                                background_color: None,
                                                underline: None,
                                                strikethrough: None,
                                            });
                                        }

                                        let shaped = window.text_system().shape_line(
                                            SharedString::from(line.to_owned()),
                                            px(COMPOSER_FONT_SIZE_PX),
                                            &runs,
                                            None,
                                        );
                                        let _ = shaped.paint(
                                            point(bounds.origin.x, y),
                                            px(COMPOSER_LINE_HEIGHT_PX),
                                            window,
                                            cx,
                                        );

                                        if is_focused
                                            && selected_range.end >= line_start
                                            && selected_range.end <= line_end
                                        {
                                            let rel = selected_range.end - line_start;
                                            let caret_x =
                                                bounds.origin.x + shaped.x_for_index(rel);
                                            let caret = Bounds {
                                                origin: point(caret_x, y),
                                                size: size(px(1.5), px(COMPOSER_LINE_HEIGHT_PX)),
                                            };
                                            window.paint_quad(fill(caret, accent_color));
                                        }
                                    } else if is_focused
                                        && selected_range.end >= line_start
                                        && selected_range.end <= line_end
                                    {
                                        let caret = Bounds {
                                            origin: point(bounds.origin.x, y),
                                            size: size(px(1.5), px(COMPOSER_LINE_HEIGHT_PX)),
                                        };
                                        window.paint_quad(fill(caret, accent_color));
                                    }

                                    byte_cursor = line_end + 1;
                                }
                            }
                        },
                    )
                    .size_full(),
                ),
        );

        // Single compact 30px inline footer INSIDE the composer card
        let mut selectors = div()
            .flex()
            .items_center()
            .gap(px(4.0))
            .min_w_0()
            .flex_1()
            .overflow_hidden();

        // Engine pill trigger
        selectors = selectors.child(
            div()
                .id("composer-engine-trigger")
                .h(px(22.0))
                .px(px(7.0))
                .rounded(px(999.0))
                .flex()
                .items_center()
                .gap(px(3.0))
                .cursor_pointer()
                .when(self.open_menu == Some(ChatMenu::Engine), |el| {
                    el.bg(hover_bg)
                })
                .hover(move |s| s.bg(hover_bg))
                .text_size(px(11.0))
                .text_color(rgba_color(t.text_primary))
                .on_click(cx.listener(|this, _, _w, cx| {
                    this.toggle_menu(ChatMenu::Engine, cx);
                }))
                .child(engine_label)
                .child(codicon(
                    icon::CHEVRON_DOWN,
                    10.0,
                    hsla_color(t.text_muted),
                )),
        );

        // Model pill trigger
        selectors = selectors.child(
            div()
                .id("composer-model-trigger")
                .h(px(22.0))
                .max_w(px(130.0))
                .px(px(7.0))
                .rounded(px(999.0))
                .flex()
                .items_center()
                .gap(px(3.0))
                .cursor_pointer()
                .when(self.open_menu == Some(ChatMenu::Model), |el| {
                    el.bg(hover_bg)
                })
                .hover(move |s| s.bg(hover_bg))
                .text_size(px(11.0))
                .text_color(rgba_color(t.text_muted))
                .on_click(cx.listener(|this, _, _w, cx| {
                    this.toggle_menu(ChatMenu::Model, cx);
                }))
                .child(div().truncate().child(model_label))
                .child(codicon(
                    icon::CHEVRON_DOWN,
                    10.0,
                    hsla_color(t.text_muted),
                )),
        );

        // Effort pill trigger (only when model supports effort levels)
        if !supported_efforts.is_empty() {
            let effort_label = active_effort.map(|e| e.as_str()).unwrap_or("medium");
            selectors = selectors.child(
                div()
                    .id("composer-effort-trigger")
                    .h(px(22.0))
                    .px(px(7.0))
                    .rounded(px(999.0))
                    .flex()
                    .items_center()
                    .gap(px(3.0))
                    .cursor_pointer()
                    .when(self.open_menu == Some(ChatMenu::Effort), |el| {
                        el.bg(hover_bg)
                    })
                    .hover(move |s| s.bg(hover_bg))
                    .text_size(px(11.0))
                    .text_color(rgba_color(t.text_muted))
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.toggle_menu(ChatMenu::Effort, cx);
                    }))
                    .child(effort_label)
                    .child(codicon(
                        icon::CHEVRON_DOWN,
                        10.0,
                        hsla_color(t.text_muted),
                    )),
            );
        }

        // Right: Crisp 24×24px action icon button (Send or Stop)
        let action_btn = if is_running {
            div()
                .id("session-stop-btn")
                .w(px(24.0))
                .h(px(24.0))
                .rounded(px(6.0))
                .flex()
                .items_center()
                .justify_center()
                .flex_shrink_0()
                .cursor_pointer()
                .bg(rgba(0xF8514922))
                .on_click(cx.listener(|this, _, _w, cx| this.interrupt_active_turn(cx)))
                .child(codicon(icon::STOP_CIRCLE, 15.0, rgb(0xF85149)))
        } else {
            div()
                .id("session-send-btn")
                .w(px(24.0))
                .h(px(24.0))
                .rounded(px(6.0))
                .flex()
                .items_center()
                .justify_center()
                .flex_shrink_0()
                .cursor_pointer()
                .when(has_text, |el| el.bg(rgba_color(t.accent_primary_button)))
                .on_click(cx.listener(|this, _, _w, cx| this.submit_composer(cx)))
                .child(codicon(
                    icon::SEND,
                    14.0,
                    if has_text {
                        rgb(0xFFFFFF).into()
                    } else {
                        hsla_color(t.line_number_fg)
                    },
                ))
        };

        card = card.child(
            div()
                .h(px(30.0))
                .w_full()
                .px(px(8.0))
                .pb(px(6.0))
                .flex()
                .items_center()
                .justify_between()
                .gap(px(6.0))
                .child(selectors)
                .child(action_btn),
        );

        // Ultra-slim 3px CTX progress bar under the composer (label ONLY when used > 0)
        let (used, ctx_window) = self
            .active_session()
            .map(|s| (s.context_used_tokens, s.context_window_tokens.max(1)))
            .unwrap_or((0, 200_000));
        let ratio = (used as f64 / ctx_window as f64).clamp(0.0, 1.0);
        let pct = (ratio * 100.0).round() as u32;
        let fill_color = if pct >= 92 {
            t.danger
        } else if pct >= 80 {
            t.warn
        } else {
            t.border_focus
        };

        let mut ctx_row = div()
            .w_full()
            .mt(px(5.0))
            .flex()
            .items_center()
            .gap(px(8.0))
            .child(
                div()
                    .flex_1()
                    .h(px(3.0))
                    .rounded(px(2.0))
                    .bg(rgba_color(t.border_subtle))
                    .child(
                        div()
                            .h_full()
                            .w(gpui::relative(ratio as f32))
                            .rounded(px(2.0))
                            .bg(rgba_color(fill_color)),
                    ),
            );

        if used > 0 {
            ctx_row = ctx_row.child(
                div()
                    .text_size(px(10.0))
                    .text_color(rgba_color(t.text_muted))
                    .flex_shrink_0()
                    .child(format!("CTX {pct}%")),
            );
        }

        let mut outer = div()
            .w_full()
            .px(px(12.0))
            .pt(px(8.0))
            .pb(px(10.0))
            .flex()
            .flex_col()
            .child(card)
            .child(ctx_row);

        if let Some(ref notice) = self.status_notice {
            outer = outer.child(
                div()
                    .mt(px(4.0))
                    .text_size(px(11.0))
                    .text_color(rgba_color(t.danger))
                    .child(notice.clone()),
            );
        }

        outer
    }
}

impl Focusable for SessionRailView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl EntityInputHandler for SessionRailView {
    fn text_for_range(
        &mut self,
        range_utf16: Range<usize>,
        adjusted_range: &mut Option<Range<usize>>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<String> {
        let range = self.range_from_utf16(&range_utf16);
        adjusted_range.replace(self.range_to_utf16(&range));
        Some(self.composer_text[range].to_owned())
    }

    fn selected_text_range(
        &mut self,
        _ignore_disabled_input: bool,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.range_to_utf16(&self.selected_range),
            reversed: self.selection_reversed,
        })
    }

    fn marked_text_range(
        &self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Range<usize>> {
        self.marked_range
            .as_ref()
            .map(|r| self.range_to_utf16(r))
    }

    fn unmark_text(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.marked_range = None;
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range_utf16
            .as_ref()
            .map(|r| self.range_from_utf16(r))
            .or_else(|| self.marked_range.clone())
            .unwrap_or_else(|| self.selected_range.clone());

        let start = range.start.min(self.composer_text.len());
        let end = range.end.min(self.composer_text.len());
        self.composer_text.replace_range(start..end, new_text);
        let cursor = start + new_text.len();
        self.selected_range = cursor..cursor;
        self.selection_reversed = false;
        self.marked_range = None;
        cx.notify();
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range_utf16: Option<Range<usize>>,
        new_text: &str,
        new_selected_range_utf16: Option<Range<usize>>,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range_utf16
            .as_ref()
            .map(|r| self.range_from_utf16(r))
            .or_else(|| self.marked_range.clone())
            .unwrap_or_else(|| self.selected_range.clone());

        let start = range.start.min(self.composer_text.len());
        let end = range.end.min(self.composer_text.len());
        self.composer_text.replace_range(start..end, new_text);

        if new_text.is_empty() {
            self.marked_range = None;
        } else {
            self.marked_range = Some(start..(start + new_text.len()));
        }

        self.selected_range = new_selected_range_utf16
            .as_ref()
            .map(|rel| {
                let base_u16 = self.offset_to_utf16(start);
                self.range_from_utf16(&((base_u16 + rel.start)..(base_u16 + rel.end)))
            })
            .unwrap_or_else(|| {
                let cursor = start + new_text.len();
                cursor..cursor
            });
        self.selection_reversed = false;
        cx.notify();
    }

    fn bounds_for_range(
        &mut self,
        range_utf16: Range<usize>,
        element_bounds: Bounds<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        self.composer_bounds = Some(element_bounds);
        let byte_start = self.offset_from_utf16(range_utf16.start);
        let prefix = &self.composer_text[..byte_start.min(self.composer_text.len())];
        let line_idx = prefix.matches('\n').count();
        let col_chars = prefix
            .rsplit('\n')
            .next()
            .map(|l| l.chars().count())
            .unwrap_or(0);
        let x = element_bounds.origin.x + px((col_chars as f32 * 7.5).min(240.0));
        let y = element_bounds.origin.y + px(line_idx as f32 * COMPOSER_LINE_HEIGHT_PX);
        Some(Bounds {
            origin: point(x, y),
            size: size(px(8.0), px(COMPOSER_LINE_HEIGHT_PX)),
        })
    }

    fn character_index_for_point(
        &mut self,
        point_px: Point<Pixels>,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        let bounds = self.composer_bounds?;
        let rel_x: f32 = (point_px.x - bounds.origin.x).into();
        let char_idx =
            ((rel_x / 7.5).max(0.0).floor() as usize).min(self.composer_text.chars().count());
        let byte_offset = self
            .composer_text
            .char_indices()
            .nth(char_idx)
            .map(|(i, _)| i)
            .unwrap_or(self.composer_text.len());
        Some(self.offset_to_utf16(byte_offset))
    }
}

impl Render for SessionRailView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();

        let mut root = div()
            .id("session-rail-root")
            .relative()
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_composer_key_down))
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(t.right_panel_bg))
            .font(ui_font())
            .child(self.render_header(cx));

        // Feed wrapper with floating "Jump to latest" pill when scroll-locked
        let mut feed_wrap = div()
            .relative()
            .flex_1()
            .w_full()
            .min_h_0()
            .flex()
            .flex_col()
            .overflow_hidden()
            .child(self.render_markdown_feed(cx));

        if self.scroll_locked {
            feed_wrap = feed_wrap.child(
                div()
                    .id("session-jump-latest")
                    .absolute()
                    .bottom(px(10.0))
                    .right(px(14.0))
                    .px(px(10.0))
                    .py(px(4.0))
                    .rounded(px(999.0))
                    .cursor_pointer()
                    .bg(rgba_color(t.surface_3))
                    .border_1()
                    .border_color(rgba_color(t.input_border))
                    .shadow_sm()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .text_size(px(11.0))
                    .text_color(rgba_color(t.text_primary))
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.scroll_to_bottom();
                        cx.notify();
                    }))
                    .child(codicon(
                        icon::CHEVRON_DOWN,
                        12.0,
                        hsla_color(t.text_primary),
                    ))
                    .child("Jump to latest"),
            );
        }

        root = root.child(feed_wrap);

        // Floating Engine / Model / Effort menu anchored cleanly above the composer card
        if let Some(popover) = self.render_composer_popover(cx) {
            root = root.child(popover);
        }

        root = root.child(self.render_composer(window, cx));

        if self.open_menu == Some(ChatMenu::Sessions) {
            root = root.child(self.render_sessions_dropdown(cx));
        }

        root
    }
}

fn engine_to_brand(engine: EngineKind) -> EngineBrand {
    match engine {
        EngineKind::Claude => EngineBrand::Claude,
        EngineKind::Codex => EngineBrand::Codex,
        EngineKind::Kilo => EngineBrand::Kilo,
        EngineKind::Opencode => EngineBrand::OpenCode,
        EngineKind::Dsh => EngineBrand::Dsh,
        EngineKind::Antigravity => EngineBrand::Antigravity,
        EngineKind::Cline => EngineBrand::Cline,
        EngineKind::Pi => EngineBrand::Pi,
    }
}

fn short_model_label(model_id: &str) -> String {
    model_id
        .rsplit('/')
        .next()
        .unwrap_or(model_id)
        .to_owned()
}
