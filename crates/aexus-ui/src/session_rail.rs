//! Right AI Session / Inspector Panel (`SessionRailView`) — Structural Fix #5.
//!
//! Features:
//! - Session tab bar with `detach_ui` close (NEVER kills a running turn!) + delete action
//! - 8-engine selector pills (`EngineBrand` accent colors + `probe_cache()` availability dots)
//! - Model & Thinking Effort selectors strictly obeying `clamp_effort_for_model`
//! - 0-jump streaming Markdown feed (`Vec<Arc<MarkdownBlock>>`) with scroll-lock & `"↓ Jump to latest"` pill
//! - Single-turn CTX occupancy meter (amber >= 80%, red >= 92%, never cumulative)
//! - Removable Context Chips bar (attaching chips NEVER auto-sends)
//! - Composer input with full 8-method `EntityInputHandler` for smooth CJK / Chinese Pinyin IME

use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::Arc;
use std::time::Duration;

use aexus_contract::{
    EngineKind, EngineProbeStatus, HostId, ModelDescriptor, SessionEvent, SessionEventKind,
    SessionId, SessionState, SessionSummary, ThinkingEffort,
};
use aexus_design::EngineBrand;
use aexus_session::{
    CreateSessionParams, MarkdownBlock, MarkdownBlockKind, clamp_effort_for_model,
    default_models_for_engine, supported_efforts_for_model,
};
use gpui::prelude::*;
use gpui::{
    App, AsyncApp, Bounds, ClipboardItem, Context, ElementInputHandler, EntityInputHandler,
    FocusHandle, Focusable, KeyDownEvent, Pixels, Point, ScrollHandle, SharedString, TextRun,
    UTF16Selection, UnderlineStyle, Window, canvas, div, fill, point, px, size,
};

use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{hsla_color, mono_font, rgba_color, ui_font};

const COMPOSER_FONT_SIZE_PX: f32 = 13.0;
const COMPOSER_LINE_HEIGHT_PX: f32 = 18.0;
const SESSION_POLL_MS: u64 = 80;

/// GPUI Right AI Session Rail with 0-jump Markdown, scroll-lock, and CJK IME composer.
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

                            // Update scroll lock based on user's current scroll position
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

    fn update_scroll_lock_from_handle(&mut self) {
        let max_y: f32 = self.scroll_handle.max_offset().height.into();
        let cur_y: f32 = self.scroll_handle.offset().y.into();
        if max_y <= 1.0 {
            self.scroll_locked = false;
        } else {
            // In GPUI, offset.y is negative as you scroll down toward -max_y.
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

    fn detach_session_tab(&mut self, id: SessionId, cx: &mut Context<Self>) {
        self.detached_tabs.insert(id.clone());
        if self.active_session_id.as_ref() == Some(&id) {
            self.active_session_id = self
                .sessions
                .iter()
                .find(|s| s.id != id && !self.detached_tabs.contains(&s.id))
                .map(|s| s.id.clone());
        }
        let sessions = self.ctx.sessions.clone();
        let ui_events = self.ctx.ui_events.clone();
        self.ctx.tokio.spawn(async move {
            let _ = sessions.detach_ui(&id).await;
            let _ = ui_events.send(UiRefreshEvent::SessionChanged);
        });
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

    fn cycle_model(&mut self, cx: &mut Context<Self>) {
        let engine = self.current_engine();
        let models = self.models_for_engine(engine);
        if models.is_empty() {
            return;
        }
        let cur = self.current_model();
        let cur_idx = models.iter().position(|m| m.id == cur).unwrap_or(0);
        let next = &models[(cur_idx + 1) % models.len()];
        let next_model = next.id.clone();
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

    fn cycle_effort(&mut self, cx: &mut Context<Self>) {
        let engine = self.current_engine();
        let model = self.current_model();
        let supported = supported_efforts_for_model(engine, &model);
        if supported.is_empty() {
            self.selected_effort = None;
            cx.notify();
            return;
        }
        let cur = self.current_effort();
        let next_idx = cur
            .and_then(|c| supported.iter().position(|e| *e == c))
            .map(|i| (i + 1) % supported.len())
            .unwrap_or(0);
        let next_effort =
            clamp_effort_for_model(engine, &model, Some(supported[next_idx]), None);
        self.selected_effort = next_effort;

        if let Some(sid) = self.active_session_id.clone() {
            let sessions = self.ctx.sessions.clone();
            let ui_events = self.ctx.ui_events.clone();
            self.ctx.tokio.spawn(async move {
                let _ = sessions.set_model(&sid, model, next_effort).await;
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

    fn render_session_tabs(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let visible: Vec<&SessionSummary> = self
            .sessions
            .iter()
            .filter(|s| !self.detached_tabs.contains(&s.id))
            .collect();

        let mut bar = div()
            .id("session-tab-bar")
            .h(px(30.0))
            .w_full()
            .flex()
            .items_center()
            .gap(px(4.0))
            .px(px(8.0))
            .bg(rgba_color(t.surface_1))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .overflow_x_hidden()
            .text_xs();

        for s in visible {
            let is_active = self.active_session_id.as_ref() == Some(&s.id);
            let select_id = s.id.clone();
            let detach_id = s.id.clone();
            let del_id = s.id.clone();
            let state_dot = match s.state {
                SessionState::Running => rgba_color(t.accent),
                SessionState::Error => rgba_color(t.danger),
                SessionState::Idle => rgba_color(t.success),
                SessionState::Detached => rgba_color(t.text_muted),
            };

            bar = bar.child(
                div()
                    .id(SharedString::from(format!("sess-tab-{}", s.id)))
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .px(px(6.0))
                    .py(px(2.0))
                    .rounded(px(4.0))
                    .cursor_pointer()
                    .bg(if is_active {
                        rgba_color(t.surface_2)
                    } else {
                        rgba_color(t.surface_sunken)
                    })
                    .border_1()
                    .border_color(if is_active {
                        rgba_color(t.accent)
                    } else {
                        rgba_color(t.border_hairline)
                    })
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.active_session_id = Some(select_id.clone());
                        this.scroll_locked = false;
                        cx.notify();
                    }))
                    .child(div().w(px(6.0)).h(px(6.0)).rounded_full().bg(state_dot))
                    .child(
                        div()
                            .text_color(if is_active {
                                rgba_color(t.text_strong)
                            } else {
                                rgba_color(t.text_secondary)
                            })
                            .child(s.title.clone()),
                    )
                    // Close tab = detach_ui (NEVER kills running turn!)
                    .child(
                        div()
                            .id(SharedString::from(format!("sess-detach-{}", s.id)))
                            .px(px(2.0))
                            .text_color(rgba_color(t.text_muted))
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                this.detach_session_tab(detach_id.clone(), cx);
                            }))
                            .child("×"),
                    )
                    // Explicit delete
                    .child(
                        div()
                            .id(SharedString::from(format!("sess-del-{}", s.id)))
                            .px(px(2.0))
                            .text_color(rgba_color(t.danger.with_alpha(0.75)))
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                this.delete_session(del_id.clone(), cx);
                            }))
                            .child("⌫"),
                    ),
            );
        }

        let engine = self.current_engine();
        bar = bar.child(
            div()
                .id("session-new-btn")
                .ml_auto()
                .px(px(7.0))
                .py(px(2.0))
                .rounded(px(4.0))
                .cursor_pointer()
                .bg(rgba_color(t.accent_primary_button))
                .text_color(rgba_color(t.text_strong))
                .on_click(cx.listener(move |this, _, _w, cx| {
                    this.create_new_session(engine, cx);
                }))
                .child("+ New"),
        );

        bar
    }

    fn render_engine_and_model_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let active_engine = self.current_engine();
        let model = self.current_model();
        let effort = self.current_effort();
        let supported_efforts = supported_efforts_for_model(active_engine, &model);

        let mut container = div()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(4.0))
            .px(px(8.0))
            .py(px(6.0))
            .bg(rgba_color(t.surface_1))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle));

        // Row 1: 8-engine pills with EngineBrand colors + probe_cache() dot
        let mut pills = div().flex().flex_wrap().items_center().gap(px(4.0)).text_xs();
        for engine in EngineKind::ALL {
            let brand = engine_to_brand(engine);
            let desc = brand.descriptor();
            let brand_color = desc.color(t.appearance);
            let badge_bg = desc.badge_bg(t.appearance);
            let is_selected = engine == active_engine;
            let installed = self
                .probe_status
                .get(&engine)
                .map(|p| p.installed)
                .unwrap_or(false);

            pills = pills.child(
                div()
                    .id(SharedString::from(format!("engine-pill-{}", engine.as_str())))
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .px(px(6.0))
                    .py(px(2.0))
                    .rounded(px(999.0))
                    .cursor_pointer()
                    .bg(if is_selected {
                        rgba_color(badge_bg)
                    } else {
                        rgba_color(t.surface_sunken)
                    })
                    .border_1()
                    .border_color(if is_selected {
                        rgba_color(brand_color)
                    } else {
                        rgba_color(t.border_hairline)
                    })
                    .text_color(if is_selected {
                        rgba_color(brand_color)
                    } else {
                        rgba_color(t.text_secondary)
                    })
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.create_new_session(engine, cx);
                    }))
                    .child(
                        div()
                            .w(px(5.0))
                            .h(px(5.0))
                            .rounded_full()
                            .bg(if installed {
                                rgba_color(t.success)
                            } else {
                                rgba_color(t.text_muted.with_alpha(0.45))
                            }),
                    )
                    .child(desc.display_name),
            );
        }

        // Row 2: Model selector + Clamped Thinking Effort selector
        let mut controls = div()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(6.0))
            .text_xs();

        controls = controls.child(
            div()
                .id("session-model-cycle")
                .px(px(7.0))
                .py(px(2.0))
                .rounded(px(4.0))
                .cursor_pointer()
                .bg(rgba_color(t.surface_2))
                .border_1()
                .border_color(rgba_color(t.border_hairline))
                .text_color(rgba_color(t.text_primary))
                .on_click(cx.listener(|this, _, _w, cx| this.cycle_model(cx)))
                .child(format!("Model: {model} ▾")),
        );

        if !supported_efforts.is_empty() {
            let effort_label = effort.map(|e| e.as_str()).unwrap_or("default");
            controls = controls.child(
                div()
                    .id("session-effort-cycle")
                    .px(px(7.0))
                    .py(px(2.0))
                    .rounded(px(4.0))
                    .cursor_pointer()
                    .bg(rgba_color(t.surface_2))
                    .border_1()
                    .border_color(rgba_color(t.border_hairline))
                    .text_color(rgba_color(t.accent))
                    .on_click(cx.listener(|this, _, _w, cx| this.cycle_effort(cx)))
                    .child(format!("Effort: {effort_label}")),
            );
        }

        container = container.child(pills).child(controls);
        container
    }

    fn render_markdown_feed(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let is_running = self
            .active_session()
            .is_some_and(|s| s.state == SessionState::Running);

        let mut feed = div()
            .id("session-markdown-feed")
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(&self.scroll_handle)
            .flex()
            .flex_col()
            .gap(px(8.0))
            .p(px(10.0))
            .text_sm()
            .text_color(rgba_color(t.text_primary));

        if self.active_events.is_empty() && self.active_blocks.is_empty() {
            feed = feed.child(
                div()
                    .py(px(24.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(4.0))
                    .text_color(rgba_color(t.text_muted))
                    .child("Start a conversation with any of the 8 AI engines")
                    .child("Enter sends / steers · Shift+Enter newline · CJK IME supported"),
            );
        } else {
            // Render user messages, tool cards, and errors from ordered event log
            for ev in &self.active_events {
                match &ev.kind {
                    SessionEventKind::UserMessage { text, chips } => {
                        let mut bubble = div()
                            .ml_auto()
                            .max_w(px(360.0))
                            .px(px(12.0))
                            .py(px(7.0))
                            .rounded(px(10.0))
                            .bg(rgba_color(t.surface_2))
                            .border_1()
                            .border_color(rgba_color(t.border_hairline))
                            .text_color(rgba_color(t.text_strong))
                            .child(text.clone());

                        if !chips.is_empty() {
                            let chip_summary = chips
                                .iter()
                                .map(|c| format!("[{}]", c.label))
                                .collect::<Vec<_>>()
                                .join(" ");
                            bubble = bubble.child(
                                div()
                                    .mt(px(4.0))
                                    .text_xs()
                                    .text_color(rgba_color(t.accent))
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
                        let mut card = div()
                            .id(SharedString::from(format!("tool-call-{call_id}")))
                            .w_full()
                            .px(px(8.0))
                            .py(px(5.0))
                            .rounded(px(6.0))
                            .bg(rgba_color(t.surface_1))
                            .border_1()
                            .border_color(rgba_color(t.border_hairline))
                            .cursor_pointer()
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
                                    .justify_between()
                                    .text_xs()
                                    .child(
                                        div()
                                            .text_color(rgba_color(t.info))
                                            .child(format!("⚙ Tool: {name}")),
                                    )
                                    .child(
                                        div()
                                            .text_color(rgba_color(t.text_muted))
                                            .child(if expanded { "▾" } else { "▸" }),
                                    ),
                            );

                        if expanded {
                            let pretty =
                                serde_json::to_string_pretty(input).unwrap_or_default();
                            card = card.child(
                                div()
                                    .mt(px(4.0))
                                    .p(px(6.0))
                                    .rounded(px(4.0))
                                    .bg(rgba_color(t.surface_sunken))
                                    .font(mono_font())
                                    .text_xs()
                                    .text_color(rgba_color(t.text_secondary))
                                    .child(pretty),
                            );
                        }
                        feed = feed.child(card);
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
                        let badge_color = if *is_error { t.danger } else { t.success };
                        let mut card = div()
                            .id(SharedString::from(format!("tool-res-{call_id}")))
                            .w_full()
                            .px(px(8.0))
                            .py(px(4.0))
                            .rounded(px(6.0))
                            .bg(rgba_color(t.surface_sunken))
                            .border_1()
                            .border_color(rgba_color(badge_color.with_alpha(0.35)))
                            .cursor_pointer()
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
                                    .justify_between()
                                    .text_xs()
                                    .child(div().text_color(rgba_color(badge_color)).child(
                                        if *is_error {
                                            format!("✗ {name} failed")
                                        } else {
                                            format!("✓ {name} completed")
                                        },
                                    ))
                                    .child(
                                        div()
                                            .text_color(rgba_color(t.text_muted))
                                            .child(if expanded { "▾" } else { "▸" }),
                                    ),
                            );

                        if expanded && !output.is_empty() {
                            card = card.child(
                                div()
                                    .mt(px(4.0))
                                    .p(px(6.0))
                                    .rounded(px(4.0))
                                    .bg(rgba_color(t.surface_0))
                                    .font(mono_font())
                                    .text_xs()
                                    .text_color(rgba_color(t.text_secondary))
                                    .child(output.clone()),
                            );
                        }
                        feed = feed.child(card);
                    }
                    SessionEventKind::Error { message } => {
                        feed = feed.child(
                            div()
                                .w_full()
                                .px(px(8.0))
                                .py(px(6.0))
                                .rounded(px(6.0))
                                .bg(rgba_color(t.danger.with_alpha(0.14)))
                                .border_1()
                                .border_color(rgba_color(t.danger.with_alpha(0.45)))
                                .text_xs()
                                .text_color(rgba_color(t.danger))
                                .child(format!("Error: {message}")),
                        );
                    }
                    _ => {}
                }
            }

            // Render immutable 0-jump Markdown blocks for the active/latest assistant response
            if !self.active_blocks.is_empty() {
                let full_response: String = self
                    .active_blocks
                    .iter()
                    .map(|b| b.raw_source.as_str())
                    .collect::<Vec<_>>()
                    .join("\n\n");

                let mut assistant_wrap = div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .p(px(8.0))
                    .rounded(px(8.0))
                    .bg(rgba_color(t.surface_0))
                    .border_1()
                    .border_color(rgba_color(t.border_subtle));

                assistant_wrap = assistant_wrap.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .text_xs()
                        .child(
                            div()
                                .text_color(rgba_color(t.accent))
                                .child(self.current_engine().display_name()),
                        )
                        .child(
                            div()
                                .id("copy-full-response")
                                .px(px(6.0))
                                .py(px(1.0))
                                .rounded(px(4.0))
                                .cursor_pointer()
                                .bg(rgba_color(t.surface_2))
                                .text_color(rgba_color(t.text_muted))
                                .on_click(cx.listener(move |_this, _, _w, cx| {
                                    cx.write_to_clipboard(ClipboardItem::new_string(
                                        full_response.clone(),
                                    ));
                                }))
                                .child("Copy Response"),
                        ),
                );

                for block in &self.active_blocks {
                    match &block.kind {
                        MarkdownBlockKind::Heading { level, text } => {
                            let sz = match level {
                                1 => px(17.0),
                                2 => px(15.0),
                                _ => px(13.5),
                            };
                            assistant_wrap = assistant_wrap.child(
                                div()
                                    .text_size(sz)
                                    .text_color(rgba_color(t.text_strong))
                                    .child(text.clone()),
                            );
                        }
                        MarkdownBlockKind::Paragraph { text } => {
                            assistant_wrap = assistant_wrap.child(
                                div()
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
                                    .rounded(px(6.0))
                                    .bg(rgba_color(t.surface_sunken))
                                    .border_1()
                                    .border_color(rgba_color(t.border_hairline))
                                    .flex()
                                    .flex_col()
                                    .child(
                                        div()
                                            .px(px(8.0))
                                            .py(px(3.0))
                                            .flex()
                                            .items_center()
                                            .justify_between()
                                            .bg(rgba_color(t.surface_1))
                                            .border_b_1()
                                            .border_color(rgba_color(t.border_subtle))
                                            .text_xs()
                                            .child(
                                                div()
                                                    .text_color(rgba_color(t.text_muted))
                                                    .child(lang_label),
                                            )
                                            .child(
                                                div()
                                                    .id(SharedString::from(format!(
                                                        "copy-code-{bid}"
                                                    )))
                                                    .px(px(6.0))
                                                    .py(px(1.0))
                                                    .rounded(px(4.0))
                                                    .cursor_pointer()
                                                    .bg(rgba_color(t.surface_2))
                                                    .text_color(rgba_color(t.text_secondary))
                                                    .on_click(cx.listener(
                                                        move |_this, _, _w, cx| {
                                                            cx.write_to_clipboard(
                                                                ClipboardItem::new_string(
                                                                    code_copy.clone(),
                                                                ),
                                                            );
                                                        },
                                                    ))
                                                    .child("Copy"),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .p(px(8.0))
                                            .font(mono_font())
                                            .text_xs()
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
                            let mut list_el = div().flex().flex_col().gap(px(3.0)).pl(px(8.0));
                            let base = start.unwrap_or(1);
                            for (i, item) in items.iter().enumerate() {
                                let bullet = if *ordered {
                                    format!("{}. ", base + i as u64)
                                } else {
                                    "• ".to_owned()
                                };
                                list_el = list_el.child(
                                    div()
                                        .text_color(rgba_color(t.text_primary))
                                        .child(format!("{bullet}{item}")),
                                );
                            }
                            assistant_wrap = assistant_wrap.child(list_el);
                        }
                        MarkdownBlockKind::Quote { text } => {
                            assistant_wrap = assistant_wrap.child(
                                div()
                                    .pl(px(8.0))
                                    .border_l_2()
                                    .border_color(rgba_color(t.accent))
                                    .text_color(rgba_color(t.text_secondary))
                                    .child(text.clone()),
                            );
                        }
                        MarkdownBlockKind::ThematicBreak => {
                            assistant_wrap = assistant_wrap.child(
                                div()
                                    .h(px(1.0))
                                    .w_full()
                                    .my(px(4.0))
                                    .bg(rgba_color(t.border_hairline)),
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
                    .text_xs()
                    .text_color(rgba_color(t.accent))
                    .child(
                        div()
                            .w(px(6.0))
                            .h(px(6.0))
                            .rounded_full()
                            .bg(rgba_color(t.accent)),
                    )
                    .child("Streaming response…"),
            );
        }

        feed
    }

    fn render_ctx_meter(&self) -> impl IntoElement {
        let t = self.ctx.theme();
        let (used, window) = self
            .active_session()
            .map(|s| (s.context_used_tokens, s.context_window_tokens.max(1)))
            .unwrap_or((0, 200_000));

        let ratio = (used as f64 / window as f64).clamp(0.0, 1.0);
        let pct = (ratio * 100.0).round() as u32;
        let fill_color = if pct >= 92 {
            t.danger
        } else if pct >= 80 {
            t.warn
        } else {
            t.accent
        };

        div()
            .w_full()
            .px(px(8.0))
            .py(px(4.0))
            .bg(rgba_color(t.surface_1))
            .border_t_1()
            .border_color(rgba_color(t.border_subtle))
            .flex()
            .flex_col()
            .gap(px(3.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .text_xs()
                    .child(
                        div()
                            .text_color(rgba_color(t.text_muted))
                            .child("Single-Turn CTX"),
                    )
                    .child(div().text_color(rgba_color(fill_color)).child(format!(
                        "{} / {} ({pct}%)",
                        format_compact_tokens(used),
                        format_compact_tokens(window)
                    ))),
            )
            .child(
                div()
                    .h(px(4.0))
                    .w_full()
                    .rounded(px(2.0))
                    .bg(rgba_color(t.surface_sunken))
                    .child(
                        div()
                            .h_full()
                            .w(gpui::relative(ratio as f32))
                            .rounded(px(2.0))
                            .bg(rgba_color(fill_color)),
                    ),
            )
    }

    fn render_context_chips(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let chips = self.active_session()?.context_chips.clone();
        if chips.is_empty() {
            return None;
        }
        let t = self.ctx.theme();
        let mut bar = div()
            .w_full()
            .px(px(8.0))
            .py(px(4.0))
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(4.0))
            .bg(rgba_color(t.surface_1))
            .text_xs();

        for chip in chips {
            let cid = chip.id.clone();
            bar = bar.child(
                div()
                    .id(SharedString::from(format!("ctx-chip-{}", chip.id)))
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .px(px(6.0))
                    .py(px(2.0))
                    .rounded(px(999.0))
                    .bg(rgba_color(t.cloud_pill_bg))
                    .border_1()
                    .border_color(rgba_color(t.cloud_pill_border))
                    .text_color(rgba_color(t.cloud_pill_fg))
                    .child(chip.label)
                    .child(
                        div()
                            .id(SharedString::from(format!("ctx-chip-rm-{}", cid)))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                this.remove_chip(cid.clone(), cx);
                            }))
                            .child("×"),
                    ),
            );
        }
        Some(bar)
    }

    fn render_composer(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let is_running = self
            .active_session()
            .is_some_and(|s| s.state == SessionState::Running);

        let text_snapshot = self.composer_text.clone();
        let selected_range = self.selected_range.clone();
        let marked_range = self.marked_range.clone();
        let focus_handle = self.focus_handle.clone();
        let view_entity = cx.entity().clone();
        let text_color = hsla_color(t.text_primary);
        let placeholder_color = hsla_color(t.input_placeholder);
        let accent_color = hsla_color(t.accent);
        let selection_bg = hsla_color(t.selection_bg);

        let mut box_el = div()
            .w_full()
            .p(px(8.0))
            .bg(rgba_color(t.surface_1))
            .border_t_1()
            .border_color(rgba_color(t.border_subtle))
            .flex()
            .flex_col()
            .gap(px(6.0));

        // Interactive IME canvas input box
        box_el = box_el.child(
            div()
                .id("session-composer-input")
                .w_full()
                .min_h(px(58.0))
                .max_h(px(120.0))
                .px(px(8.0))
                .py(px(6.0))
                .rounded(px(6.0))
                .bg(rgba_color(t.input_bg))
                .border_1()
                .border_color(rgba_color(t.input_border))
                .cursor_text()
                .on_click(cx.listener(|this, _, window, cx| {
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
                                let placeholder = SharedString::from(
                                    "Ask AI or type Chinese/English prompt (Enter to send)…",
                                );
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
                                // Paint multi-line composer text with marked-text underline & caret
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

        // Composer action footer: status notice + Stop / Send (or Steer)
        let mut footer = div()
            .flex()
            .items_center()
            .justify_between()
            .gap(px(6.0))
            .text_xs();

        footer = footer.child(
            div()
                .text_color(rgba_color(t.text_muted))
                .child(
                    self.status_notice
                        .clone()
                        .unwrap_or_else(|| "Enter: Send · Shift+Enter: Newline".to_owned()),
                ),
        );

        let mut btns = div().flex().items_center().gap(px(6.0));
        if is_running {
            btns = btns.child(
                div()
                    .id("session-stop-btn")
                    .px(px(8.0))
                    .py(px(3.0))
                    .rounded(px(4.0))
                    .cursor_pointer()
                    .bg(rgba_color(t.danger))
                    .text_color(rgba_color(t.text_strong))
                    .on_click(cx.listener(|this, _, _w, cx| this.interrupt_active_turn(cx)))
                    .child("Stop"),
            );
        }

        btns = btns.child(
            div()
                .id("session-send-btn")
                .px(px(10.0))
                .py(px(3.0))
                .rounded(px(4.0))
                .cursor_pointer()
                .bg(rgba_color(t.accent_primary_button))
                .text_color(rgba_color(t.text_strong))
                .on_click(cx.listener(|this, _, _w, cx| this.submit_composer(cx)))
                .child(if is_running { "Steer" } else { "Send" }),
        );

        box_el.child(footer.child(btns))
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
        let char_idx = ((rel_x / 7.5).max(0.0).floor() as usize).min(self.composer_text.chars().count());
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
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();

        let mut root = div()
            .id("session-rail-root")
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_composer_key_down))
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(t.right_panel_bg))
            .font(ui_font())
            .child(self.render_session_tabs(cx))
            .child(self.render_engine_and_model_bar(cx));

        // Feed wrapper with floating "↓ Jump to latest" pill when scroll-locked
        let mut feed_wrap = div()
            .relative()
            .flex_1()
            .w_full()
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
                    .bg(rgba_color(t.glass_bg))
                    .border_1()
                    .border_color(rgba_color(t.accent))
                    .text_xs()
                    .text_color(rgba_color(t.accent))
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.scroll_to_bottom();
                        cx.notify();
                    }))
                    .child("↓ Jump to latest"),
            );
        }

        root = root.child(feed_wrap).child(self.render_ctx_meter());

        if let Some(chips_bar) = self.render_context_chips(cx) {
            root = root.child(chips_bar);
        }

        root.child(self.render_composer(cx))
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

fn format_compact_tokens(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}K", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}
