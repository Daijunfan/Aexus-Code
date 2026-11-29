//! Right 8-Engine Agent Sidebar & Center Session Tab View (`SessionRailView`).
//!
//! Supports two constructors sharing one unified implementation:
//! - [`SessionRailView::new`]: Right Secondary Side Bar with exact `legacy-electron-v1.1.0`
//!   2-mode UX:
//!   - **Mode A (Session Discovery & History List)**: Active Project Pill with full-color OS icon
//!     + Refresh, Search + `+ New Session` primary button, horizontal 8-Engine Filter Pills with
//!       verbatim `14×14` full-color Engine Brand SVGs + live counts, and Time-Bucketed discovered
//!       sessions (`Pinned` -> `Today` -> `This Week` -> `Earlier`) with Pop-out to Center Tab,
//!       Pin/Unpin, and Delete actions.
//!   - **Mode B (Embedded Conversation View)**: `← Sessions` back button + full-color Engine SVG +
//!     Pop-out to Center Tab + chronological multi-turn Markdown/Tool/Thinking feed + reactive
//!     streaming + immediate scroll-lock + drag-and-drop file attachment + rounded CJK IME composer.
//! - [`SessionRailView::new_center`]: Full-size Center Editor Tab Session View (always Mode B for
//!   `ctx.active_center_session`, clean wider max-width layout, slim info strip without back button).

use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::Arc;

use aexus_contract::{
    ContextChip, ContextChipKind, EngineKind, EngineProbeStatus, HostId, ModelDescriptor,
    SessionEvent, SessionEventKind, SessionId, SessionState, SessionSummary, ThinkingEffort,
};
use aexus_design::geometry::PANEL_HEADER_HEIGHT_PX;
use aexus_design::{EngineBrand, OsIconKind};
use aexus_session::{
    CreateSessionParams, IncrementalMarkdownProjector, MarkdownBlock, MarkdownBlockKind,
    clamp_effort_for_model, default_models_for_engine, supported_efforts_for_model,
};
use gpui::prelude::*;
use gpui::{
    App, AsyncApp, Bounds, ClipboardItem, Context, ElementInputHandler, EntityInputHandler,
    FocusHandle, Focusable, FontWeight, KeyDownEvent, Pixels, Point, ScrollHandle,
    ScrollWheelEvent, SharedString, TextRun, UTF16Selection, UnderlineStyle, Window, canvas, div,
    fill, point, px, rgb, rgba, size,
};
use uuid::Uuid;

use crate::assets::{codicon, color_svg_icon, engine_icon_path, icon, os_icon_path};
use crate::context::{DraggedWorkspaceFile, UiRefreshEvent, WorkbenchContext};
use crate::theme::{hsla_color, mono_font, rgba_color, ui_font};

const COMPOSER_FONT_SIZE_PX: f32 = 13.0;
const COMPOSER_LINE_HEIGHT_PX: f32 = 18.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SidebarMode {
    Discovery,
    Conversation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChatMenu {
    Engine,
    Model,
    Effort,
}

/// Chronological feed item projected from `SessionEvent`s (fixing multi-turn ordering).
#[derive(Debug, Clone)]
enum FeedItem {
    User {
        text: String,
        chips: Vec<ContextChip>,
    },
    Thinking {
        key: String,
        text: String,
    },
    AssistantMarkdown {
        turn_key: u64,
        blocks: Vec<Arc<MarkdownBlock>>,
    },
    ToolCall {
        call_id: String,
        name: String,
        input: serde_json::Value,
    },
    ToolResult {
        call_id: String,
        name: String,
        output: String,
        is_error: bool,
    },
    Error {
        message: String,
    },
}

/// GPUI Right 8-Engine Agent Sidebar & Center Session Tab View.
pub struct SessionRailView {
    ctx: WorkbenchContext,
    is_center: bool,
    sidebar_mode: SidebarMode,
    focus_handle: FocusHandle,
    scroll_handle: ScrollHandle,
    list_scroll_handle: ScrollHandle,

    // Cached async snapshots from SessionManager
    sessions: Vec<SessionSummary>,
    active_session_id: Option<SessionId>,
    probe_status: HashMap<EngineKind, EngineProbeStatus>,
    active_events: Vec<SessionEvent>,
    projected_feed: Vec<FeedItem>,
    expanded_tools: HashSet<String>,
    loading_history: bool,
    refreshing_discovery: bool,
    stream_epoch: u64,

    // Mode A Discovery filters
    engine_filter: Option<EngineKind>,
    search_query: String,
    show_all_projects: bool,

    // Selected defaults when creating a new session
    selected_engine: EngineKind,
    selected_model: Option<String>,
    selected_effort: Option<ThinkingEffort>,

    // Active floating dropdown menu (only one open at a time)
    open_menu: Option<ChatMenu>,

    // Scroll-lock state
    scroll_locked: bool,

    // Composer text & IME state (UTF-8 byte offsets internally; converted to/from UTF-16 for IME)
    composer_text: String,
    selected_range: Range<usize>,
    selection_reversed: bool,
    marked_range: Option<Range<usize>>,
    composer_bounds: Option<Bounds<Pixels>>,
    status_notice: Option<String>,
}

impl SessionRailView {
    /// Right 8-Engine Agent Sidebar: starts in Mode A Session Discovery List and switches smoothly
    /// to Mode B Embedded Conversation when clicking any session or `+ New Session`.
    pub fn new(ctx: WorkbenchContext, cx: &mut Context<Self>) -> Self {
        Self::new_internal(ctx, false, cx)
    }

    /// Full-size Center Editor Tab Session View: always shows Mode B Conversation for
    /// `ctx.active_center_session` with a clean wider max-width layout and no back button.
    pub fn new_center(ctx: WorkbenchContext, cx: &mut Context<Self>) -> Self {
        Self::new_internal(ctx, true, cx)
    }

    fn new_internal(ctx: WorkbenchContext, is_center: bool, cx: &mut Context<Self>) -> Self {
        let focus_handle = cx.focus_handle();
        let scroll_handle = ScrollHandle::new();
        let list_scroll_handle = ScrollHandle::new();

        let initial_center_id = if is_center {
            ctx.active_center_session
                .read()
                .ok()
                .and_then(|g| g.clone())
        } else {
            None
        };

        // Trigger initial background engine probe + session list fetch
        let init_ctx = ctx.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let init_handle = init_ctx.tokio.spawn({
                let sessions = init_ctx.sessions.clone();
                async move {
                    let list = sessions.list(None, None).await;
                    let statuses = sessions.probe_cache().probe(None, false).await;
                    (list, statuses)
                }
            });
            if let Ok((list, statuses)) = init_handle.await {
                let _ = this.update(cx, |view, cx| {
                    view.sessions = list;
                    for st in statuses {
                        view.probe_status.insert(st.engine, st);
                    }
                    cx.notify();
                });
            }
        })
        .detach();

        // Reactive UI event listener (ZERO 80ms idle polling!)
        let sub_ctx = ctx.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let mut ui_rx = sub_ctx.ui_events.subscribe();
            loop {
                let ev = match ui_rx.recv().await {
                    Ok(ev) => ev,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        UiRefreshEvent::SessionChanged
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                };

                let mut need_list = matches!(
                    ev,
                    UiRefreshEvent::SessionChanged | UiRefreshEvent::WorkspaceChanged
                );
                let mut need_notify = matches!(
                    ev,
                    UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::SessionChanged
                );

                // Drain any immediately queued events to coalesce bursts
                while let Ok(next_ev) = ui_rx.try_recv() {
                    if matches!(
                        next_ev,
                        UiRefreshEvent::SessionChanged | UiRefreshEvent::WorkspaceChanged
                    ) {
                        need_list = true;
                    }
                    if matches!(
                        next_ev,
                        UiRefreshEvent::ThemeChanged
                            | UiRefreshEvent::WorkspaceChanged
                            | UiRefreshEvent::LayoutChanged
                            | UiRefreshEvent::SessionChanged
                    ) {
                        need_notify = true;
                    }
                }

                let fresh_list = if need_list {
                    let sessions = sub_ctx.sessions.clone();
                    sub_ctx
                        .tokio
                        .spawn(async move { sessions.list(None, None).await })
                        .await
                        .ok()
                } else {
                    None
                };

                let keep_running = this
                    .update(cx, |view, cx| {
                        if let Some(list) = fresh_list {
                            view.sessions = list;
                        }
                        if view.is_center {
                            let target = view
                                .ctx
                                .active_center_session
                                .read()
                                .ok()
                                .and_then(|g| g.clone());
                            if target != view.active_session_id {
                                if let Some(sid) = target {
                                    view.activate_session(sid, cx);
                                } else {
                                    view.active_session_id = None;
                                    view.active_events.clear();
                                    view.projected_feed.clear();
                                    view.stream_epoch = view.stream_epoch.wrapping_add(1);
                                }
                            }
                        }
                        if need_notify || need_list {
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

        let mut view = Self {
            ctx,
            is_center,
            sidebar_mode: if is_center {
                SidebarMode::Conversation
            } else {
                SidebarMode::Discovery
            },
            focus_handle,
            scroll_handle,
            list_scroll_handle,
            sessions: Vec::new(),
            active_session_id: initial_center_id.clone(),
            probe_status: HashMap::new(),
            active_events: Vec::new(),
            projected_feed: Vec::new(),
            expanded_tools: HashSet::new(),
            loading_history: false,
            refreshing_discovery: false,
            stream_epoch: 0,
            engine_filter: None,
            search_query: String::new(),
            show_all_projects: false,
            selected_engine: EngineKind::Claude,
            selected_model: default_model,
            selected_effort: default_effort,
            open_menu: None,
            scroll_locked: false,
            composer_text: String::new(),
            selected_range: 0..0,
            selection_reversed: false,
            marked_range: None,
            composer_bounds: None,
            status_notice: None,
        };

        if let Some(sid) = initial_center_id {
            view.activate_session(sid, cx);
        }

        view
    }

    /// Switches to `session_id` immediately (clearing stale blocks/events with zero flash),
    /// loads historical transcript via `ensure_history_loaded`, and subscribes reactively to
    /// `sessions.stream(&session_id, None)` for live streaming tokens.
    fn activate_session(&mut self, session_id: SessionId, cx: &mut Context<Self>) {
        self.active_session_id = Some(session_id.clone());
        if !self.is_center {
            self.sidebar_mode = SidebarMode::Conversation;
        }
        self.open_menu = None;
        self.active_events.clear();
        self.projected_feed.clear();
        self.scroll_locked = false;
        self.loading_history = true;
        self.status_notice = None;
        self.stream_epoch = self.stream_epoch.wrapping_add(1);
        let my_epoch = self.stream_epoch;

        let sessions = self.ctx.sessions.clone();
        let tokio = self.ctx.tokio.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let sid_for_load = session_id.clone();
            let load_handle = tokio.spawn({
                let sessions = sessions.clone();
                async move {
                    let _ = sessions.ensure_history_loaded(&sid_for_load).await;
                    let stream_res = sessions.stream(&sid_for_load, None).await;
                    let list = sessions.list(None, None).await;
                    (list, stream_res)
                }
            });

            let Ok((list, stream_res)) = load_handle.await else {
                return;
            };

            let (initial_events, mut rx) = match stream_res {
                Ok(pair) => pair,
                Err(_) => {
                    let _ = this.update(cx, |view, cx| {
                        if view.stream_epoch == my_epoch {
                            view.sessions = list;
                            view.loading_history = false;
                            cx.notify();
                        }
                    });
                    return;
                }
            };

            let keep_going = this
                .update(cx, |view, cx| {
                    if view.stream_epoch != my_epoch {
                        return false;
                    }
                    view.sessions = list;
                    view.active_events = initial_events;
                    view.loading_history = false;
                    view.rebuild_projected_feed();
                    view.scroll_to_bottom();
                    cx.notify();
                    true
                })
                .unwrap_or(false);

            if !keep_going {
                return;
            }

            // Reactive live stream loop for this session
            loop {
                match rx.recv().await {
                    Ok(ev) => {
                        let mut batch = vec![ev];
                        while let Ok(more) = rx.try_recv() {
                            batch.push(more);
                        }
                        let still_active = this
                            .update(cx, |view, cx| {
                                if view.stream_epoch != my_epoch {
                                    return false;
                                }
                                let mut appended = false;
                                let last_seq =
                                    view.active_events.last().map(|e| e.seq).unwrap_or(0);
                                for item in batch {
                                    if item.seq > last_seq {
                                        view.active_events.push(item);
                                        appended = true;
                                    }
                                }
                                if appended {
                                    view.rebuild_projected_feed();
                                    if !view.scroll_locked {
                                        view.scroll_to_bottom();
                                    }
                                    cx.notify();
                                }
                                true
                            })
                            .unwrap_or(false);
                        if !still_active {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let sid_ref = session_id.clone();
                        let replay = tokio
                            .spawn({
                                let sessions = sessions.clone();
                                async move { sessions.history(&sid_ref, None, None).await }
                            })
                            .await
                            .ok()
                            .and_then(|r| r.ok());
                        if let Some(full) = replay {
                            let still_active = this
                                .update(cx, |view, cx| {
                                    if view.stream_epoch != my_epoch {
                                        return false;
                                    }
                                    view.active_events = full;
                                    view.rebuild_projected_feed();
                                    if !view.scroll_locked {
                                        view.scroll_to_bottom();
                                    }
                                    cx.notify();
                                    true
                                })
                                .unwrap_or(false);
                            if !still_active {
                                break;
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        })
        .detach();

        cx.notify();
    }

    fn rebuild_projected_feed(&mut self) {
        let is_running = self
            .active_session()
            .is_some_and(|s| s.state == SessionState::Running);
        self.projected_feed = project_chronological_feed(&self.active_events, is_running);
    }

    fn refresh_local_discovery(&mut self, cx: &mut Context<Self>) {
        if self.refreshing_discovery {
            return;
        }
        self.refreshing_discovery = true;
        let sessions = self.ctx.sessions.clone();
        let ui_events = self.ctx.ui_events.clone();
        let handle = self.ctx.tokio.spawn(async move {
            let _ = sessions.discover_local_sessions(None).await;
            let list = sessions.list(None, None).await;
            let _ = ui_events.send(UiRefreshEvent::SessionChanged);
            list
        });

        cx.spawn(async move |this, cx: &mut AsyncApp| {
            if let Ok(list) = handle.await {
                let _ = this.update(cx, |view, cx| {
                    view.sessions = list;
                    view.refreshing_discovery = false;
                    cx.notify();
                });
            }
        })
        .detach();
        cx.notify();
    }

    fn pop_out_to_center_tab(&mut self, session_id: SessionId, cx: &mut Context<Self>) {
        let sessions = self.ctx.sessions.clone();
        let sid = session_id.clone();
        self.ctx.tokio.spawn(async move {
            let _ = sessions.ensure_history_loaded(&sid).await;
        });
        self.ctx.open_session_in_center(session_id);
        cx.notify();
    }

    fn toggle_pin_session(&mut self, session_id: SessionId, next_pinned: bool, cx: &mut Context<Self>) {
        if let Some(s) = self.sessions.iter_mut().find(|s| s.id == session_id) {
            s.pinned = next_pinned;
        }
        let sessions = self.ctx.sessions.clone();
        let ui_events = self.ctx.ui_events.clone();
        self.ctx.tokio.spawn(async move {
            let _ = sessions.pin(&session_id, next_pinned).await;
            let _ = ui_events.send(UiRefreshEvent::SessionChanged);
        });
        cx.notify();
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
                    let sid = summary.id.clone();
                    view.sessions.insert(0, summary);
                    if view.is_center {
                        view.ctx.open_session_in_center(sid.clone());
                    }
                    view.activate_session(sid, cx);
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
        self.sessions.retain(|s| s.id != id);
        if self.active_session_id.as_ref() == Some(&id) {
            self.active_session_id = None;
            self.active_events.clear();
            self.projected_feed.clear();
            self.stream_epoch = self.stream_epoch.wrapping_add(1);
            if !self.is_center {
                self.sidebar_mode = SidebarMode::Discovery;
            }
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

    fn attach_dropped_file(&mut self, drag: &DraggedWorkspaceFile, cx: &mut Context<Self>) {
        if let Some(sid) = self.active_session_id.clone() {
            let chip = ContextChip {
                id: format!("chip-{}", Uuid::new_v4()),
                label: drag.label.clone(),
                kind: ContextChipKind::File,
                payload: drag.full_path.clone(),
            };
            let sessions = self.ctx.sessions.clone();
            let ui_events = self.ctx.ui_events.clone();
            self.ctx.tokio.spawn(async move {
                let _ = sessions.attach_context_chip(&sid, chip).await;
                let _ = ui_events.send(UiRefreshEvent::SessionChanged);
            });
        } else {
            self.ctx
                .attach_path_to_active_session(drag.full_path.clone(), drag.label.clone());
        }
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
        let created_new = active_id.is_none();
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
                    view.status_notice = maybe_err;
                    if created_new || view.active_session_id.as_ref() != Some(&sid) {
                        view.activate_session(sid, cx);
                    } else {
                        cx.notify();
                    }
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

    fn handle_root_key_down(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.is_center && self.sidebar_mode == SidebarMode::Discovery {
            self.handle_search_key_down(ev, cx);
        } else {
            self.handle_composer_key_down(ev, window, cx);
        }
    }

    fn handle_search_key_down(&mut self, ev: &KeyDownEvent, cx: &mut Context<Self>) {
        let mods = ev.keystroke.modifiers;
        let key = ev.keystroke.key.as_str();

        if mods.platform {
            if key == "v"
                && let Some(item) = cx.read_from_clipboard()
                && let Some(text) = item.text()
            {
                self.search_query.push_str(text.trim());
                cx.notify();
            }
            return;
        }

        match key {
            "backspace" => {
                self.search_query.pop();
                cx.notify();
            }
            "escape" => {
                if !self.search_query.is_empty() {
                    self.search_query.clear();
                    cx.notify();
                }
            }
            _ => {
                if let Some(ref ch) = ev.keystroke.key_char
                    && !ch.is_empty()
                    && !mods.control
                    && !mods.alt
                {
                    self.search_query.push_str(ch);
                    cx.notify();
                }
            }
        }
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
        if mods.platform && key == "c" {
            let start = self.selected_range.start.min(self.composer_text.len());
            let end = self.selected_range.end.min(self.composer_text.len());
            if start < end {
                cx.write_to_clipboard(ClipboardItem::new_string(
                    self.composer_text[start..end].to_owned(),
                ));
            }
            return;
        }
        if mods.platform && key == "x" {
            let start = self.selected_range.start.min(self.composer_text.len());
            let end = self.selected_range.end.min(self.composer_text.len());
            if start < end {
                cx.write_to_clipboard(ClipboardItem::new_string(
                    self.composer_text[start..end].to_owned(),
                ));
                self.composer_text.replace_range(start..end, "");
                self.selected_range = start..start;
                cx.notify();
            }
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

    // -------------------------------------------------------------------------
    // MODE A: Session Discovery & History List (Exact legacy-electron-v1.1.0)
    // -------------------------------------------------------------------------

    fn active_workspace_os_kind(&self) -> OsIconKind {
        let active_host = self
            .ctx
            .active_host
            .read()
            .ok()
            .map(|h| h.clone())
            .unwrap_or_else(HostId::local);
        if !active_host.is_local()
            && let Some(spec) = self.ctx.remote.get_host(&active_host)
        {
            return OsIconKind::resolve(spec.os.as_str(), Some(&spec.name));
        }
        if cfg!(target_os = "macos") {
            OsIconKind::MacOs
        } else if cfg!(target_os = "windows") {
            OsIconKind::Windows
        } else {
            OsIconKind::Ubuntu
        }
    }

    fn scoped_sessions(&self) -> (Vec<&SessionSummary>, bool) {
        let ws_path = self.ctx.current_workspace().map(|w| w.root.path);
        if self.show_all_projects || ws_path.is_none() {
            return (self.sessions.iter().collect(), true);
        }
        let target_cwd = ws_path.unwrap_or_default();
        let matched: Vec<&SessionSummary> = self
            .sessions
            .iter()
            .filter(|s| paths_match_workspace(&s.cwd, &target_cwd))
            .collect();
        if matched.is_empty() {
            // Auto-show all discovered sessions if current workspace has 0 sessions so the user
            // ALWAYS sees their real local CLI sessions cleanly!
            (self.sessions.iter().collect(), true)
        } else {
            (matched, false)
        }
    }

    fn render_discovery_view(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let hover_bg = rgba_color(t.command_center_hover_bg);
        let os_kind = self.active_workspace_os_kind();

        let (ws_name, ws_path_display) = self
            .ctx
            .current_workspace()
            .map(|w| (w.name, shorten_home_path(&w.root.path)))
            .unwrap_or_else(|| ("All Workspaces".to_owned(), "~".to_owned()));

        let (base_sessions, showing_all_effective) = self.scoped_sessions();
        let query = self.search_query.trim().to_ascii_lowercase();

        // Engine counts across base_sessions
        let mut counts_by_engine: HashMap<EngineKind, usize> = HashMap::new();
        for s in &base_sessions {
            *counts_by_engine.entry(s.engine).or_insert(0) += 1;
        }
        let total_count = base_sessions.len();

        let filtered: Vec<&SessionSummary> = base_sessions
            .into_iter()
            .filter(|s| self.engine_filter.is_none_or(|e| s.engine == e))
            .filter(|s| {
                if query.is_empty() {
                    return true;
                }
                s.title.to_ascii_lowercase().contains(&query)
                    || s.engine.as_str().contains(&query)
                    || s.engine.display_name().to_ascii_lowercase().contains(&query)
            })
            .collect();

        // 1. Active Project Pill Header (padding: 8px 10px 6px)
        let project_pill_bg = if is_dark {
            rgba(0xFFFFFF0A)
        } else {
            rgba(0x00000008)
        };
        let header = div()
            .id("sessions-discovery-header")
            .w_full()
            .flex_shrink_0()
            .px(px(10.0))
            .pt(px(8.0))
            .pb(px(6.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(6.0))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .px(px(8.0))
                    .py(px(5.0))
                    .rounded(px(8.0))
                    .bg(project_pill_bg)
                    .border_1()
                    .border_color(rgba_color(t.border_subtle))
                    .flex()
                    .items_center()
                    .gap(px(8.0))
                    .child(color_svg_icon(os_icon_path(os_kind, is_dark), 16.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgba_color(t.text_strong))
                                    .truncate()
                                    .child(ws_name),
                            )
                            .child(
                                div()
                                    .font(mono_font())
                                    .text_size(px(10.0))
                                    .text_color(rgba_color(t.text_muted))
                                    .truncate()
                                    .child(ws_path_display),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(2.0))
                    .flex_shrink_0()
                    .child(
                        div()
                            .id("sessions-discovery-refresh")
                            .w(px(24.0))
                            .h(px(24.0))
                            .rounded(px(5.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_bg))
                            .on_click(cx.listener(|this, _, _w, cx| {
                                this.refresh_local_discovery(cx);
                            }))
                            .child(codicon(
                                icon::REFRESH,
                                14.0,
                                if self.refreshing_discovery {
                                    hsla_color(t.border_focus)
                                } else {
                                    hsla_color(t.text_primary)
                                },
                            )),
                    )
                    .child(
                        div()
                            .id("sessions-discovery-close")
                            .w(px(24.0))
                            .h(px(24.0))
                            .rounded(px(5.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(move |s| s.bg(hover_bg))
                            .on_click(cx.listener(|this, _, _w, cx| {
                                this.close_secondary_sidebar(cx);
                            }))
                            .child(codicon(icon::CLOSE, 15.0, hsla_color(t.text_primary))),
                    ),
            );

        // 2. Search + Action Row (26px search input + "+ New Session" primary #0078D4 button)
        let new_engine = self.engine_filter.unwrap_or(self.selected_engine);
        let search_row = div()
            .w_full()
            .flex_shrink_0()
            .px(px(10.0))
            .pb(px(6.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .child(
                div()
                    .id("sessions-search-input")
                    .flex_1()
                    .min_w_0()
                    .h(px(26.0))
                    .px(px(8.0))
                    .rounded(px(6.0))
                    .bg(rgba_color(t.input_bg))
                    .border_1()
                    .border_color(rgba_color(t.input_border))
                    .flex()
                    .items_center()
                    .gap(px(5.0))
                    .cursor_text()
                    .on_click(cx.listener(|this, _, window, cx| {
                        window.focus(&this.focus_handle);
                        cx.notify();
                    }))
                    .child(codicon(icon::SEARCH, 12.0, hsla_color(t.text_muted)))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(px(11.5))
                            .text_color(if self.search_query.is_empty() {
                                rgba_color(t.input_placeholder)
                            } else {
                                rgba_color(t.text_primary)
                            })
                            .truncate()
                            .child(if self.search_query.is_empty() {
                                "Filter sessions…".to_owned()
                            } else {
                                self.search_query.clone()
                            }),
                    ),
            )
            .child(
                div()
                    .id("sessions-new-primary-btn")
                    .h(px(26.0))
                    .px(px(9.0))
                    .rounded(px(6.0))
                    .flex_shrink_0()
                    .bg(rgba_color(t.accent_primary_button))
                    .hover(|s| s.bg(rgba_color(t.accent_primary_button_hover)))
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .cursor_pointer()
                    .text_size(px(11.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgb(0xFFFFFF))
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.create_new_session(new_engine, cx);
                    }))
                    .child(codicon(icon::ADD, 13.0, rgb(0xFFFFFF)))
                    .child("New Session"),
            );

        // 3. Horizontal 8-Engine Filter Pills Bar (.aexus-ide-engine-filters)
        let active_pill_bg = if is_dark {
            rgba(0x38BDF824)
        } else {
            rgba(0x0284C71A)
        };
        let active_pill_border = if is_dark {
            rgba(0x38BDF885)
        } else {
            rgba(0x0284C757)
        };
        let active_pill_fg = if is_dark {
            rgba_color(t.text_strong)
        } else {
            rgb(0x0369A1)
        };

        let all_active = self.engine_filter.is_none();
        let mut pills_row = div()
            .id("sessions-engine-filter-bar")
            .w_full()
            .flex_shrink_0()
            .px(px(10.0))
            .pb(px(6.0))
            .flex()
            .items_center()
            .gap(px(4.0))
            .overflow_x_scroll()
            .child(
                div()
                    .id("engine-pill-all")
                    .h(px(22.0))
                    .px(px(8.0))
                    .rounded(px(999.0))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .cursor_pointer()
                    .border_1()
                    .border_color(if all_active {
                        active_pill_border
                    } else {
                        rgba_color(t.border_subtle)
                    })
                    .when(all_active, |el| el.bg(active_pill_bg))
                    .when(!all_active, |el| el.hover(move |s| s.bg(hover_bg)))
                    .text_size(px(10.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(if all_active {
                        active_pill_fg
                    } else {
                        rgba_color(t.text_muted)
                    })
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.engine_filter = None;
                        cx.notify();
                    }))
                    .child("All")
                    .child(
                        div()
                            .font(mono_font())
                            .text_size(px(9.5))
                            .text_color(rgba_color(t.text_muted))
                            .child(format!("{total_count}")),
                    ),
            );

        for engine in EngineKind::ALL {
            let is_active = self.engine_filter == Some(engine);
            let count = counts_by_engine.get(&engine).copied().unwrap_or(0);
            pills_row = pills_row.child(
                div()
                    .id(SharedString::from(format!("engine-pill-{}", engine.as_str())))
                    .h(px(22.0))
                    .px(px(7.0))
                    .rounded(px(999.0))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .cursor_pointer()
                    .border_1()
                    .border_color(if is_active {
                        active_pill_border
                    } else {
                        rgba_color(t.border_subtle)
                    })
                    .when(is_active, |el| el.bg(active_pill_bg))
                    .when(!is_active, |el| el.hover(move |s| s.bg(hover_bg)))
                    .text_size(px(10.5))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(if is_active {
                        active_pill_fg
                    } else {
                        rgba_color(t.text_muted)
                    })
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.engine_filter = if this.engine_filter == Some(engine) {
                            None
                        } else {
                            Some(engine)
                        };
                        cx.notify();
                    }))
                    .child(color_svg_icon(engine_icon_path(engine, is_dark), 14.0))
                    .child(engine_short_name(engine))
                    .child(
                        div()
                            .font(mono_font())
                            .text_size(px(9.5))
                            .text_color(rgba_color(t.text_muted))
                            .child(format!("{count}")),
                    ),
            );
        }

        // Scope indicator strip (toggle All Projects vs Current Workspace)
        let scope_strip = div()
            .w_full()
            .flex_shrink_0()
            .px(px(10.0))
            .pb(px(4.0))
            .flex()
            .items_center()
            .justify_between()
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .child(
                div()
                    .text_size(px(10.0))
                    .text_color(rgba_color(t.text_muted))
                    .child(if showing_all_effective {
                        format!("{} sessions (all projects)", filtered.len())
                    } else {
                        format!("{} sessions in project", filtered.len())
                    }),
            )
            .child(
                div()
                    .id("sessions-scope-toggle")
                    .px(px(6.0))
                    .py(px(1.0))
                    .rounded(px(4.0))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .text_size(px(10.0))
                    .text_color(rgba_color(t.accent))
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.show_all_projects = !this.show_all_projects;
                        cx.notify();
                    }))
                    .child(if self.show_all_projects {
                        "This Project"
                    } else {
                        "All Projects"
                    }),
            );

        // 4. Time-Bucketed Discovered Session List (Pinned -> Today -> This Week -> Earlier)
        let now_ms = chrono::Utc::now().timestamp_millis();
        let mut pinned_bucket = Vec::new();
        let mut today_bucket = Vec::new();
        let mut week_bucket = Vec::new();
        let mut earlier_bucket = Vec::new();

        for s in filtered {
            if s.pinned {
                pinned_bucket.push(s);
            } else {
                let age_secs = ((now_ms - s.updated_at_ms).max(0)) / 1000;
                if age_secs < 24 * 3600 {
                    today_bucket.push(s);
                } else if age_secs < 7 * 24 * 3600 {
                    week_bucket.push(s);
                } else {
                    earlier_bucket.push(s);
                }
            }
        }

        let mut list_scroll = div()
            .id("sessions-discovery-list")
            .flex_1()
            .w_full()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&self.list_scroll_handle)
            .px(px(8.0))
            .py(px(6.0))
            .flex()
            .flex_col()
            .gap(px(2.0));

        let buckets: [(&str, Vec<&SessionSummary>); 4] = [
            ("PINNED", pinned_bucket),
            ("TODAY", today_bucket),
            ("THIS WEEK", week_bucket),
            ("EARLIER", earlier_bucket),
        ];

        let mut rendered_any = false;
        for (bucket_label, items) in buckets {
            if items.is_empty() {
                continue;
            }
            rendered_any = true;
            list_scroll = list_scroll.child(
                div()
                    .h(px(22.0))
                    .px(px(6.0))
                    .mt(px(4.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(px(10.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgba_color(t.text_muted))
                            .child(bucket_label),
                    )
                    .child(
                        div()
                            .font(mono_font())
                            .text_size(px(9.5))
                            .text_color(rgba_color(t.text_muted))
                            .child(format!("{}", items.len())),
                    ),
            );

            for s in items {
                list_scroll = list_scroll.child(self.render_session_card(s, now_ms, cx));
            }
        }

        if !rendered_any {
            list_scroll = list_scroll.child(
                div()
                    .w_full()
                    .py(px(36.0))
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
                            .child("No matching sessions"),
                    )
                    .child(
                        div()
                            .text_size(px(11.0))
                            .text_color(rgba_color(t.text_muted.with_alpha(0.75)))
                            .child("Click + New Session or Refresh to scan local CLIs"),
                    ),
            );
        }

        div()
            .flex_1()
            .w_full()
            .min_h_0()
            .flex()
            .flex_col()
            .child(header)
            .child(search_row)
            .child(pills_row)
            .child(scope_strip)
            .child(list_scroll)
    }

    fn render_session_card(
        &self,
        s: &SessionSummary,
        now_ms: i64,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let hover_bg = rgba_color(t.list_hover_bg);
        let btn_hover = rgba_color(t.command_center_hover_bg);
        let is_active = self.active_session_id.as_ref() == Some(&s.id);

        let open_id = s.id.clone();
        let popout_id = s.id.clone();
        let pin_id = s.id.clone();
        let del_id = s.id.clone();
        let next_pinned = !s.pinned;
        let rel_time = format_relative_time(now_ms, s.updated_at_ms);
        let subtitle = format!("{} · {}", engine_short_name(s.engine), rel_time);

        div()
            .id(SharedString::from(format!("session-card-{}", s.id)))
            .w_full()
            .h(px(46.0))
            .flex_shrink_0()
            .px(px(9.0))
            .rounded(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .cursor_pointer()
            .when(is_active, |el| el.bg(rgba_color(t.surface_2)))
            .when(!is_active, |el| el.hover(move |st| st.bg(hover_bg)))
            .on_click(cx.listener(move |this, _, _w, cx| {
                this.activate_session(open_id.clone(), cx);
            }))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .items_center()
                    .gap(px(9.0))
                    .child(color_svg_icon(engine_icon_path(s.engine, is_dark), 18.0))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .gap(px(1.0))
                            .child(
                                div()
                                    .text_size(px(12.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgba_color(t.text_primary))
                                    .truncate()
                                    .child(s.title.clone()),
                            )
                            .child(
                                div()
                                    .text_size(px(10.5))
                                    .text_color(rgba_color(t.text_muted))
                                    .truncate()
                                    .child(subtitle),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(2.0))
                    .flex_shrink_0()
                    .child(
                        div()
                            .id(SharedString::from(format!("sess-popout-{}", s.id)))
                            .w(px(22.0))
                            .h(px(22.0))
                            .rounded(px(4.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(move |st| st.bg(btn_hover))
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                cx.stop_propagation();
                                this.pop_out_to_center_tab(popout_id.clone(), cx);
                            }))
                            .child(codicon(icon::GO_TO_FILE, 13.0, hsla_color(t.text_muted))),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("sess-pin-{}", s.id)))
                            .w(px(22.0))
                            .h(px(22.0))
                            .rounded(px(4.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(move |st| st.bg(btn_hover))
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                cx.stop_propagation();
                                this.toggle_pin_session(pin_id.clone(), next_pinned, cx);
                            }))
                            .child(codicon(
                                if s.pinned { icon::PINNED } else { icon::PIN },
                                13.0,
                                if s.pinned {
                                    hsla_color(t.accent)
                                } else {
                                    hsla_color(t.text_muted)
                                },
                            )),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("sess-del-{}", s.id)))
                            .w(px(22.0))
                            .h(px(22.0))
                            .rounded(px(4.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(move |st| st.bg(btn_hover))
                            .on_click(cx.listener(move |this, _, _w, cx| {
                                cx.stop_propagation();
                                this.delete_session(del_id.clone(), cx);
                            }))
                            .child(codicon(icon::TRASH, 13.0, hsla_color(t.text_muted))),
                    ),
            )
    }

    // -------------------------------------------------------------------------
    // MODE B: Embedded Conversation View & Center Session Tab View
    // -------------------------------------------------------------------------

    fn render_conversation_header(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let hover_bg = rgba_color(t.command_center_hover_bg);
        let icon_color = hsla_color(t.text_primary);
        let active_title = self
            .active_session()
            .map(|s| s.title.clone())
            .unwrap_or_else(|| "New Chat".to_owned());
        let engine = self.current_engine();
        let active_id = self.active_session_id.clone();

        if self.is_center {
            // Center Editor Tab Session View: slim info strip (no back button, no sidebar close)
            let model_label = short_model_label(&self.current_model());
            let host_label = self
                .active_session()
                .map(|s| s.host.as_str().to_owned())
                .unwrap_or_else(|| "local".to_owned());

            return div()
                .id("center-session-info-strip")
                .h(px(PANEL_HEADER_HEIGHT_PX))
                .w_full()
                .flex_shrink_0()
                .px(px(16.0))
                .flex()
                .items_center()
                .justify_between()
                .gap(px(10.0))
                .bg(rgba_color(t.editor_bg))
                .border_b_1()
                .border_color(rgba_color(t.border_subtle))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.0))
                        .min_w_0()
                        .flex_1()
                        .child(color_svg_icon(engine_icon_path(engine, is_dark), 15.0))
                        .child(
                            div()
                                .text_size(px(12.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgba_color(t.text_strong))
                                .truncate()
                                .child(active_title),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(6.0))
                        .flex_shrink_0()
                        .child(
                            div()
                                .px(px(7.0))
                                .py(px(2.0))
                                .rounded(px(999.0))
                                .bg(rgba_color(t.surface_2))
                                .text_size(px(10.5))
                                .text_color(rgba_color(t.text_muted))
                                .child(model_label),
                        )
                        .child(
                            div()
                                .px(px(7.0))
                                .py(px(2.0))
                                .rounded(px(999.0))
                                .bg(rgba_color(t.surface_2))
                                .font(mono_font())
                                .text_size(px(10.5))
                                .text_color(rgba_color(t.text_muted))
                                .child(host_label),
                        ),
                );
        }

        // Right Sidebar Mode B Header: ← Sessions + 14×14 Engine SVG + Title + Pop-out + New + Close
        let left = div()
            .flex()
            .items_center()
            .gap(px(6.0))
            .min_w_0()
            .flex_1()
            .child(
                div()
                    .id("chat-back-to-sessions")
                    .h(px(24.0))
                    .px(px(6.0))
                    .rounded(px(6.0))
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .text_size(px(11.0))
                    .text_color(rgba_color(t.text_muted))
                    .on_click(cx.listener(|this, _, _w, cx| {
                        this.sidebar_mode = SidebarMode::Discovery;
                        this.open_menu = None;
                        cx.notify();
                    }))
                    .child(codicon(icon::ARROW_LEFT, 13.0, hsla_color(t.text_muted)))
                    .child("Sessions"),
            )
            .child(color_svg_icon(engine_icon_path(engine, is_dark), 14.0))
            .child(
                div()
                    .text_size(px(11.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgba_color(t.text_primary))
                    .truncate()
                    .child(active_title),
            );

        let mut right = div()
            .flex()
            .items_center()
            .gap(px(2.0))
            .flex_shrink_0();

        if let Some(sid) = active_id {
            right = right.child(
                div()
                    .id("session-popout-center-btn")
                    .w(px(22.0))
                    .h(px(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .on_click(cx.listener(move |this, _, _w, cx| {
                        this.pop_out_to_center_tab(sid.clone(), cx);
                    }))
                    .child(codicon(icon::GO_TO_FILE, 14.0, icon_color)),
            );
        }

        right = right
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
            .px(px(8.0))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(6.0))
            .bg(rgba_color(t.right_panel_bg))
            .border_b_1()
            .border_color(rgba_color(t.border_subtle))
            .child(left)
            .child(right)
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

        let mut inner = div()
            .w_full()
            .when(self.is_center, |el| el.max_w(px(840.0)).mx_auto())
            .flex()
            .flex_col()
            .gap(px(12.0));

        if self.loading_history && self.projected_feed.is_empty() {
            inner = inner.child(
                div()
                    .py(px(40.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(px(8.0))
                    .child(codicon(icon::SPARK, 20.0, hsla_color(t.border_focus)))
                    .child(
                        div()
                            .text_size(px(12.0))
                            .text_color(rgba_color(t.text_muted))
                            .child("Loading session history…"),
                    ),
            );
        } else if self.projected_feed.is_empty() {
            inner = inner.child(
                div()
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
            let max_user_w = if self.is_center { px(640.0) } else { px(340.0) };

            for item in &self.projected_feed {
                match item {
                    FeedItem::User { text, chips } => {
                        let mut bubble = div()
                            .ml_auto()
                            .max_w(max_user_w)
                            .px(px(13.0))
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
                        inner = inner.child(bubble);
                    }
                    FeedItem::Thinking { key, text } => {
                        let expanded = self.expanded_tools.contains(key);
                        let toggle_key = key.clone();
                        let mut box_el = div()
                            .id(SharedString::from(format!("think-{key}")))
                            .w_full()
                            .pl(px(10.0))
                            .py(px(3.0))
                            .border_l_2()
                            .border_color(rgba_color(t.border_focus.with_alpha(0.45)))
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
                                    .text_size(px(11.5))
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
                                    .child("Thinking"),
                            );

                        if expanded {
                            box_el = box_el.child(
                                div()
                                    .text_size(px(12.0))
                                    .text_color(rgba_color(t.text_muted))
                                    .child(text.clone()),
                            );
                        }
                        inner = inner.child(box_el);
                    }
                    FeedItem::ToolCall {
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
                        inner = inner.child(row);
                    }
                    FeedItem::ToolResult {
                        call_id,
                        name,
                        output,
                        is_error,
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
                        inner = inner.child(row);
                    }
                    FeedItem::AssistantMarkdown { turn_key, blocks } => {
                        let mut assistant_wrap = div().w_full().flex().flex_col().gap(px(8.0));
                        for block in blocks {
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
                                                                "copy-code-{turn_key}-{bid}"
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
                                    let mut list_el =
                                        div().flex().flex_col().gap(px(4.0)).pl(px(10.0));
                                    let base = start.unwrap_or(1);
                                    for (i, item_text) in items.iter().enumerate() {
                                        let bullet = if *ordered {
                                            format!("{}. ", base + i as u64)
                                        } else {
                                            "• ".to_owned()
                                        };
                                        list_el = list_el.child(
                                            div()
                                                .text_size(px(13.0))
                                                .text_color(rgba_color(t.text_primary))
                                                .child(format!("{bullet}{item_text}")),
                                        );
                                    }
                                    assistant_wrap = assistant_wrap.child(list_el);
                                }
                                MarkdownBlockKind::Quote { text } => {
                                    assistant_wrap = assistant_wrap.child(
                                        div()
                                            .pl(px(10.0))
                                            .border_l_2()
                                            .border_color(rgba_color(
                                                t.border_focus.with_alpha(0.55),
                                            ))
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
                        inner = inner.child(assistant_wrap);
                    }
                    FeedItem::Error { message } => {
                        inner = inner.child(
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
                }
            }
        }

        if is_running {
            inner = inner.child(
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

        div()
            .id(if self.is_center {
                "center-session-markdown-feed"
            } else {
                "session-markdown-feed"
            })
            .flex_1()
            .w_full()
            .overflow_y_scroll()
            .track_scroll(&self.scroll_handle)
            .on_scroll_wheel(cx.listener(|this, _ev: &ScrollWheelEvent, _window, cx| {
                let prev = this.scroll_locked;
                this.update_scroll_lock_from_handle();
                if this.scroll_locked != prev {
                    cx.notify();
                }
            }))
            .px(if self.is_center { px(24.0) } else { px(14.0) })
            .py(px(12.0))
            .text_size(px(13.0))
            .text_color(rgba_color(t.text_primary))
            .child(inner)
    }

    fn render_composer_popover(&self, cx: &mut Context<Self>) -> Option<impl IntoElement> {
        let menu = self.open_menu?;
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let popover_bg = if is_dark {
            rgb(0x252526)
        } else {
            rgb(0xF8F8F8)
        };
        let hover_bg = rgba_color(t.list_hover_bg);

        let mut panel = div()
            .id("chat-composer-popover")
            .w_full()
            .when(self.is_center, |el| el.max_w(px(840.0)).mx_auto())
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

                    panel = panel.child(
                        div()
                            .id(SharedString::from(format!("engine-opt-{}", engine.as_str())))
                            .h(px(26.0))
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
                                    .gap(px(7.0))
                                    .child(color_svg_icon(engine_icon_path(engine, is_dark), 14.0))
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
        }

        Some(
            div()
                .w_full()
                .px(if self.is_center { px(24.0) } else { px(12.0) })
                .child(panel),
        )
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
        let engine_label = engine_short_name(active_engine);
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
                .id(if self.is_center {
                    "center-session-composer-input"
                } else {
                    "session-composer-input"
                })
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

                                        // Paint selection highlight if range overlaps this line
                                        if selected_range.start < selected_range.end
                                            && selected_range.start < line_end
                                            && selected_range.end > line_start
                                        {
                                            let s_rel =
                                                selected_range.start.saturating_sub(line_start);
                                            let e_rel =
                                                selected_range.end.min(line_end) - line_start;
                                            let x0 = bounds.origin.x + shaped.x_for_index(s_rel);
                                            let x1 = bounds.origin.x + shaped.x_for_index(e_rel);
                                            let sel_rect = Bounds {
                                                origin: point(x0, y),
                                                size: size(
                                                    (x1 - x0).max(px(2.0)),
                                                    px(COMPOSER_LINE_HEIGHT_PX),
                                                ),
                                            };
                                            window.paint_quad(fill(sel_rect, selection_bg));
                                        }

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

        // Engine pill trigger with 14×14 full-color Engine Brand SVG!
        selectors = selectors.child(
            div()
                .id("composer-engine-trigger")
                .h(px(22.0))
                .px(px(7.0))
                .rounded(px(999.0))
                .flex()
                .items_center()
                .gap(px(4.0))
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
                .child(color_svg_icon(
                    engine_icon_path(active_engine, is_dark),
                    14.0,
                ))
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
                .max_w(px(140.0))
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

        // Effort pill trigger (only when model supports effort levels; gemini-4-carbon clamped!)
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

        let mut inner_col = div()
            .w_full()
            .when(self.is_center, |el| el.max_w(px(840.0)).mx_auto())
            .flex()
            .flex_col()
            .child(card)
            .child(ctx_row);

        if let Some(ref notice) = self.status_notice {
            inner_col = inner_col.child(
                div()
                    .mt(px(4.0))
                    .text_size(px(11.0))
                    .text_color(rgba_color(t.danger))
                    .child(notice.clone()),
            );
        }

        div()
            .w_full()
            .px(if self.is_center { px(24.0) } else { px(12.0) })
            .pt(px(8.0))
            .pb(px(10.0))
            .child(inner_col)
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
        window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        self.composer_bounds = Some(element_bounds);
        let byte_start = self
            .offset_from_utf16(range_utf16.start)
            .min(self.composer_text.len());

        let mut line_idx = 0usize;
        let mut line_start = 0usize;
        let mut target_line = "";
        for (idx, line) in self.composer_text.split('\n').enumerate() {
            let line_end = line_start + line.len();
            if byte_start <= line_end {
                line_idx = idx;
                target_line = line;
                break;
            }
            line_start = line_end + 1;
            line_idx = idx + 1;
        }

        let rel_byte = byte_start
            .saturating_sub(line_start)
            .min(target_line.len());
        let x_offset = if target_line.is_empty() {
            px(0.0)
        } else {
            let run = TextRun {
                len: target_line.len(),
                font: ui_font(),
                color: gpui::Hsla::white(),
                background_color: None,
                underline: None,
                strikethrough: None,
            };
            let shaped = window.text_system().shape_line(
                SharedString::from(target_line.to_owned()),
                px(COMPOSER_FONT_SIZE_PX),
                &[run],
                None,
            );
            shaped.x_for_index(rel_byte)
        };

        let x = element_bounds.origin.x + x_offset;
        let y = element_bounds.origin.y + px(line_idx as f32 * COMPOSER_LINE_HEIGHT_PX);
        Some(Bounds {
            origin: point(x, y),
            size: size(px(2.0), px(COMPOSER_LINE_HEIGHT_PX)),
        })
    }

    fn character_index_for_point(
        &mut self,
        point_px: Point<Pixels>,
        window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Option<usize> {
        let bounds = self.composer_bounds?;
        let rel_y: f32 = (point_px.y - bounds.origin.y).into();
        let target_line_idx = (rel_y.max(0.0) / COMPOSER_LINE_HEIGHT_PX).floor() as usize;

        let mut line_start = 0usize;
        let mut chosen_line = "";
        let mut chosen_start = 0usize;
        for (idx, line) in self.composer_text.split('\n').enumerate() {
            chosen_line = line;
            chosen_start = line_start;
            if idx == target_line_idx {
                break;
            }
            line_start += line.len() + 1;
        }

        let rel_byte = if chosen_line.is_empty() {
            0
        } else {
            let run = TextRun {
                len: chosen_line.len(),
                font: ui_font(),
                color: gpui::Hsla::white(),
                background_color: None,
                underline: None,
                strikethrough: None,
            };
            let shaped = window.text_system().shape_line(
                SharedString::from(chosen_line.to_owned()),
                px(COMPOSER_FONT_SIZE_PX),
                &[run],
                None,
            );
            shaped
                .closest_index_for_x(point_px.x - bounds.origin.x)
                .min(chosen_line.len())
        };

        Some(self.offset_to_utf16(chosen_start + rel_byte))
    }
}

impl Render for SessionRailView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let t = self.ctx.theme();
        let bg = if self.is_center {
            rgba_color(t.editor_bg)
        } else {
            rgba_color(t.right_panel_bg)
        };

        let mut root = div()
            .id(if self.is_center {
                "center-session-root"
            } else {
                "session-rail-root"
            })
            .relative()
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_root_key_down))
            .size_full()
            .flex()
            .flex_col()
            .bg(bg)
            .font(ui_font())
            .drag_over::<DraggedWorkspaceFile>(|style, _drag, _window, _cx| {
                style.border_2().border_color(rgb(0x0078D4))
            })
            .on_drop(cx.listener(|this, drag: &DraggedWorkspaceFile, _window, cx| {
                this.attach_dropped_file(drag, cx);
            }));

        if !self.is_center && self.sidebar_mode == SidebarMode::Discovery {
            return root.child(self.render_discovery_view(cx));
        }

        // Mode B: Embedded Conversation View (or Center Editor Tab Session View)
        root = root.child(self.render_conversation_header(cx));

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
                    .id(if self.is_center {
                        "center-session-jump-latest"
                    } else {
                        "session-jump-latest"
                    })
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

        root.child(self.render_composer(window, cx))
    }
}

/// Projects `SessionEvent`s in strict chronological order so multi-turn conversations display
/// every user turn, thinking block, tool call/result, and assistant Markdown reply in sequence.
fn project_chronological_feed(events: &[SessionEvent], is_running: bool) -> Vec<FeedItem> {
    let mut out = Vec::new();
    let mut pending_thinking = String::new();
    let mut pending_thinking_seq = 0u64;
    let mut pending_assistant = String::new();
    let mut pending_assistant_seq = 0u64;

    let flush_thinking = |out: &mut Vec<FeedItem>, buf: &mut String, seq: &mut u64| {
        if !buf.is_empty() {
            out.push(FeedItem::Thinking {
                key: format!("t-{}", *seq),
                text: std::mem::take(buf),
            });
            *seq = 0;
        }
    };

    let flush_assistant = |out: &mut Vec<FeedItem>, buf: &mut String, seq: &mut u64, finalize: bool| {
        if !buf.is_empty() {
            let text = std::mem::take(buf);
            let mut proj = IncrementalMarkdownProjector::new();
            proj.push_delta(&text);
            if finalize {
                proj.finalize();
            }
            let blocks = proj.blocks();
            if !blocks.is_empty() {
                out.push(FeedItem::AssistantMarkdown {
                    turn_key: *seq,
                    blocks,
                });
            }
            *seq = 0;
        }
    };

    for ev in events {
        match &ev.kind {
            SessionEventKind::UserMessage { text, chips } => {
                flush_thinking(&mut out, &mut pending_thinking, &mut pending_thinking_seq);
                flush_assistant(
                    &mut out,
                    &mut pending_assistant,
                    &mut pending_assistant_seq,
                    true,
                );
                out.push(FeedItem::User {
                    text: text.clone(),
                    chips: chips.clone(),
                });
            }
            SessionEventKind::AssistantDelta {
                text,
                is_thinking: true,
            } => {
                flush_assistant(
                    &mut out,
                    &mut pending_assistant,
                    &mut pending_assistant_seq,
                    true,
                );
                if pending_thinking.is_empty() {
                    pending_thinking_seq = ev.seq;
                }
                pending_thinking.push_str(text);
            }
            SessionEventKind::AssistantDelta {
                text,
                is_thinking: false,
            } => {
                flush_thinking(&mut out, &mut pending_thinking, &mut pending_thinking_seq);
                if pending_assistant.is_empty() {
                    pending_assistant_seq = ev.seq;
                }
                pending_assistant.push_str(text);
            }
            SessionEventKind::AssistantDone { text, .. } => {
                flush_thinking(&mut out, &mut pending_thinking, &mut pending_thinking_seq);
                if pending_assistant.is_empty() && !text.is_empty() {
                    pending_assistant_seq = ev.seq;
                    pending_assistant.push_str(text);
                }
                flush_assistant(
                    &mut out,
                    &mut pending_assistant,
                    &mut pending_assistant_seq,
                    true,
                );
            }
            SessionEventKind::ToolCall {
                call_id,
                name,
                input,
            } => {
                flush_thinking(&mut out, &mut pending_thinking, &mut pending_thinking_seq);
                flush_assistant(
                    &mut out,
                    &mut pending_assistant,
                    &mut pending_assistant_seq,
                    true,
                );
                out.push(FeedItem::ToolCall {
                    call_id: call_id.clone(),
                    name: name.clone(),
                    input: input.clone(),
                });
            }
            SessionEventKind::ToolResult {
                call_id,
                name,
                output,
                is_error,
                ..
            } => {
                flush_thinking(&mut out, &mut pending_thinking, &mut pending_thinking_seq);
                flush_assistant(
                    &mut out,
                    &mut pending_assistant,
                    &mut pending_assistant_seq,
                    true,
                );
                out.push(FeedItem::ToolResult {
                    call_id: call_id.clone(),
                    name: name.clone(),
                    output: output.clone(),
                    is_error: *is_error,
                });
            }
            SessionEventKind::Error { message } => {
                flush_thinking(&mut out, &mut pending_thinking, &mut pending_thinking_seq);
                flush_assistant(
                    &mut out,
                    &mut pending_assistant,
                    &mut pending_assistant_seq,
                    true,
                );
                out.push(FeedItem::Error {
                    message: message.clone(),
                });
            }
            SessionEventKind::UsageUpdate { .. } | SessionEventKind::StateChanged { .. } => {}
        }
    }

    flush_thinking(&mut out, &mut pending_thinking, &mut pending_thinking_seq);
    flush_assistant(
        &mut out,
        &mut pending_assistant,
        &mut pending_assistant_seq,
        !is_running,
    );
    out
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

fn engine_short_name(engine: EngineKind) -> &'static str {
    match engine {
        EngineKind::Claude => "Claude",
        EngineKind::Codex => "Codex",
        EngineKind::Antigravity => "Antigravity",
        EngineKind::Opencode => "OpenCode",
        EngineKind::Kilo => "Kilo",
        EngineKind::Dsh => "DSH",
        EngineKind::Cline => "Cline",
        EngineKind::Pi => "Pi",
    }
}

fn short_model_label(model_id: &str) -> String {
    model_id
        .rsplit('/')
        .next()
        .unwrap_or(model_id)
        .to_owned()
}

fn shorten_home_path(path: &str) -> String {
    if let Some(home) = dirs::home_dir()
        && let Some(home_str) = home.to_str()
        && let Some(rest) = path.strip_prefix(home_str)
    {
        return format!("~{rest}");
    }
    path.to_owned()
}

fn paths_match_workspace(session_cwd: &str, workspace_cwd: &str) -> bool {
    let a = session_cwd.trim().trim_end_matches('/');
    let b = workspace_cwd.trim().trim_end_matches('/');
    if a.is_empty() || b.is_empty() {
        return false;
    }
    a == b || a.starts_with(&format!("{b}/"))
}

fn format_relative_time(now_ms: i64, updated_at_ms: i64) -> String {
    let secs = ((now_ms - updated_at_ms).max(0)) / 1000;
    if secs < 60 {
        "just now".to_owned()
    } else if secs < 3600 {
        format!("{}m ago", secs / 60)
    } else if secs < 86_400 {
        format!("{}h ago", secs / 3600)
    } else if secs < 7 * 86_400 {
        format!("{}d ago", secs / 86_400)
    } else {
        format!("{}w ago", secs / (7 * 86_400))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_event(seq: u64, kind: SessionEventKind) -> SessionEvent {
        SessionEvent {
            seq,
            session_id: SessionId::new("sess-test"),
            timestamp_ms: 1_700_000_000_000 + seq as i64 * 1000,
            kind,
        }
    }

    #[test]
    fn chronological_feed_preserves_multi_turn_order() {
        let events = vec![
            mk_event(
                1,
                SessionEventKind::UserMessage {
                    text: "First question".to_owned(),
                    chips: Vec::new(),
                },
            ),
            mk_event(
                2,
                SessionEventKind::AssistantDone {
                    text: "First answer".to_owned(),
                    stop_reason: Some("end_turn".to_owned()),
                },
            ),
            mk_event(
                3,
                SessionEventKind::UserMessage {
                    text: "Second question".to_owned(),
                    chips: Vec::new(),
                },
            ),
            mk_event(
                4,
                SessionEventKind::AssistantDelta {
                    text: "Thinking step".to_owned(),
                    is_thinking: true,
                },
            ),
            mk_event(
                5,
                SessionEventKind::AssistantDelta {
                    text: "Second ".to_owned(),
                    is_thinking: false,
                },
            ),
            mk_event(
                6,
                SessionEventKind::AssistantDelta {
                    text: "answer".to_owned(),
                    is_thinking: false,
                },
            ),
        ];

        let feed = project_chronological_feed(&events, false);
        assert_eq!(feed.len(), 5);
        assert!(matches!(&feed[0], FeedItem::User { text, .. } if text == "First question"));
        assert!(matches!(&feed[1], FeedItem::AssistantMarkdown { .. }));
        assert!(matches!(&feed[2], FeedItem::User { text, .. } if text == "Second question"));
        assert!(matches!(&feed[3], FeedItem::Thinking { text, .. } if text == "Thinking step"));
        assert!(matches!(&feed[4], FeedItem::AssistantMarkdown { .. }));
    }

    #[test]
    fn workspace_path_matching_handles_subdirs_and_trailing_slashes() {
        assert!(paths_match_workspace("/tmp/repo", "/tmp/repo/"));
        assert!(paths_match_workspace("/tmp/repo/sub", "/tmp/repo"));
        assert!(!paths_match_workspace("/tmp/repo2", "/tmp/repo"));
    }
}
