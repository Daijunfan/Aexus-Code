//! Native VS Code QuickPick / Command Palette / OmniJump overlay (`OmniJumpView`).
//! Powered by `components::NativeTextInput`, async workspace indexing, O(1) async document
//! symbols (`DocumentStore::symbols_for_document`), and VS Code QuickPick chrome.

use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::path::PathBuf;
use std::sync::Arc;

use aexus_contract::{EngineKind, JumpItem, JumpItemKind, SessionSummary, WorktreeInfo};
use aexus_design::geometry::OMNIJUMP_WIDTH_PX;
use aexus_design::{ColorRgba, OsIconKind, Radii};
use aexus_fs::omni_jump::{
    DEFAULT_MAX_INDEXED_FILES, OmniPrefix, ParsedOmniQuery, build_workspace_file_items_async,
    fuzzy_highlight_byte_ranges, fuzzy_score, parse_omni_query,
};
use aexus_fs::path::compact_home_path;
use aexus_fs::{OmniJumpIndex, WorkspaceWatcher, WorktreeManager};
use gpui::prelude::*;
use gpui::{
    AnyElement, BoxShadow, Context, Entity, EventEmitter, FocusHandle, Focusable, FontWeight,
    KeyDownEvent, MouseButton, ScrollHandle, SharedString, Subscription, Task, Window, div, hsla, point,
    px,
};

use super::dispatch::{
    ActivationOutcome, activate_jump_item, classify_group_label, palette_command_items,
    render_highlighted_text, shortcut_keycaps,
};
use crate::assets::{codicon, color_svg_icon, engine_icon_path, icon, os_icon_path};
use crate::chrome::bounds_probe;
use crate::components::{
    NativeTextInput, TextInputEvent, TextInputOptions, render_scrollbar_for_scroll_handle,
};
use crate::event_bridge::spawn_ui_event_listener;
use crate::state::{FocusTarget, OverlaySlot, UiRefreshEvent, WorkbenchContext};
use crate::theme::{ICON_ROW_PX, ThemePalette, hsla_color, rgba_color, sp, ui_font};
use crate::ui_utils::file_icon_spec;

const ROW_HEIGHT_PX: f32 = 22.0;
const GROUP_HEADER_HEIGHT_PX: f32 = 22.0;
const LIST_MAX_HEIGHT_PX: f32 = 408.0;
const MAX_VISIBLE_OMNI_ENTRIES: usize = 60;
const BACKGROUND_FILE_SEARCH_THRESHOLD: usize = 1_500;

/// Events emitted by [`OmniJumpView`].
#[derive(Clone, Debug)]
pub enum OmniJumpEvent {
    Dismissed,
}

#[derive(Clone, Debug)]
struct RenderEntry {
    group_header: Option<&'static str>,
    show_separator_top: bool,
    item: Arc<JumpItem>,
    title_ranges: Vec<Range<usize>>,
    sub_display: Option<String>,
    sub_ranges: Vec<Range<usize>>,
    target_column: Option<usize>,
    y_top_px: f32,
    is_open_tab: bool,
    is_active_tab: bool,
}

/// VS Code Quick Open / Command Palette / OmniJump overlay.
pub struct OmniJumpView {
    ctx: Arc<WorkbenchContext>,
    focus_handle: FocusHandle,
    input: Entity<NativeTextInput>,
    results_scroll_handle: ScrollHandle,
    open: bool,
    pending_focus_input: bool,
    saved_focus_handle: Option<FocusHandle>,
    saved_focus_target: Option<FocusTarget>,
    index: OmniJumpIndex,
    cached_workspace_root: Option<String>,
    cached_files: Arc<[JumpItem]>,
    cached_worktrees: Vec<WorktreeInfo>,
    indexing_generation: u64,
    active_watchers: HashMap<String, WorkspaceWatcher>,
    recent_uris_mru: Vec<String>,
    session_engines: HashMap<String, EngineKind>,
    host_os_kinds: HashMap<String, OsIconKind>,
    parsed_query: ParsedOmniQuery,
    default_prefix: OmniPrefix,
    entries: Vec<RenderEntry>,
    selected_index: usize,
    query_task: Option<Task<()>>,
    _subs: Vec<Subscription>,
}

impl EventEmitter<OmniJumpEvent> for OmniJumpView {}

impl Drop for OmniJumpView {
    fn drop(&mut self) {
        self.ctx.occlusion.set_slot(OverlaySlot::OmniJump, false);
    }
}

impl Focusable for OmniJumpView {
    fn focus_handle(&self, _cx: &gpui::App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl OmniJumpView {
    pub fn new(ctx: Arc<WorkbenchContext>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus_handle = cx.focus_handle();
        let theme_ctx = Arc::clone(&ctx);
        let init_theme = ctx.theme();

        let input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::new("omni-jump-input")
                    .debug_selector("omni-jump-input")
                    .placeholder("Search files, >commands, @sessions, $hosts, ~projects, :line, #symbols")
                    .leading_icon(icon::SEARCH)
                    .height_px(24.0)
                    .radius_px(2.0)
                    .show_clear_button(true),
                init_theme,
                cx,
            )
            .with_theme_provider(Arc::new(move || theme_ctx.theme()))
        });

        let input_sub = cx.subscribe_in(&input, window, |this, _inp, ev, window, cx| match ev {
            TextInputEvent::Changed(query) => {
                this.parse_query(query);
                this.update_results(true, cx);
                cx.notify();
            }
            TextInputEvent::Submitted(_) => this.activate_selected(window, cx),
            TextInputEvent::Cancelled => this.dismiss_in_window(window, cx),
            TextInputEvent::Focused | TextInputEvent::Blurred => {}
        });

        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::EditorChanged
                        | UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::SessionChanged
                        | UiRefreshEvent::ActiveSessionsChanged
                        | UiRefreshEvent::HostsChanged
                        | UiRefreshEvent::ThemeChanged
                )
            },
            |view, batch, cx| {
                let (mut ws, mut ed, mut sess, mut hosts) = (false, false, false, false);
                for ev in batch {
                    match ev {
                        UiRefreshEvent::WorkspaceChanged => ws = true,
                        UiRefreshEvent::EditorChanged | UiRefreshEvent::LayoutChanged => ed = true,
                        UiRefreshEvent::SessionChanged | UiRefreshEvent::ActiveSessionsChanged => sess = true,
                        UiRefreshEvent::HostsChanged => hosts = true,
                        _ => {}
                    }
                }
                if ed { view.record_active_tab_mru(); }
                if ws { view.ensure_workspace_index_async(true, cx); }
                if sess {
                    let cached = view.ctx.cached_sessions();
                    view.set_sessions_from_slice(&cached);
                }
                if view.open {
                    if hosts { view.rebuild_fast_index(); }
                    if (sess && matches!(view.parsed_query.prefix, OmniPrefix::All | OmniPrefix::Sessions))
                        || (hosts && matches!(view.parsed_query.prefix, OmniPrefix::All | OmniPrefix::Hosts)) {
                        view.update_results(false, cx);
                        cx.notify();
                    }
                }
            },
        );

        let mut idx = OmniJumpIndex::new();
        idx.set_commands(palette_command_items());
        let mut view = Self {
            ctx, focus_handle, input,
            results_scroll_handle: ScrollHandle::new(),
            open: false, pending_focus_input: false, saved_focus_handle: None,
            saved_focus_target: None, index: idx,
            cached_workspace_root: None, cached_files: Arc::from([]), cached_worktrees: Vec::new(),
            indexing_generation: 0, active_watchers: HashMap::new(), recent_uris_mru: Vec::new(),
            session_engines: HashMap::new(), host_os_kinds: HashMap::new(),
            parsed_query: parse_omni_query(""), default_prefix: OmniPrefix::All,
            entries: Vec::new(), selected_index: 0, query_task: None,
            _subs: vec![input_sub],
        };
        view.record_active_tab_mru();
        view.ensure_workspace_index_async(true, cx);
        let init_sessions = view.ctx.cached_sessions();
        if !init_sessions.is_empty() {
            view.set_sessions_from_slice(&init_sessions);
        }
        view
    }

    pub fn is_open(&self) -> bool { self.open }

    pub fn apply_session_snapshot(&mut self, snap: Arc<[SessionSummary]>, cx: &mut Context<Self>) {
        self.set_sessions_from_slice(&snap);
        if self.open && matches!(self.parsed_query.prefix, OmniPrefix::All | OmniPrefix::Sessions) {
            self.update_results(false, cx);
            cx.notify();
        }
    }

    fn set_sessions_from_slice(&mut self, list: &[SessionSummary]) {
        self.session_engines = list
            .iter()
            .map(|s| (format!("aexus-session://{}", s.id.as_str()), s.engine))
            .collect();
        self.index.set_sessions(list);
    }

    pub fn open_overlay(&mut self, initial_query: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.open_scoped_overlay(initial_query, OmniPrefix::All, window, cx);
    }

    pub(crate) fn open_scoped_overlay(
        &mut self,
        initial_query: &str,
        default_prefix: OmniPrefix,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.open {
            let input_fh = self.input.read(cx).focus_handle(cx);
            self.saved_focus_handle = window.focused(cx).filter(|fh| fh != &self.focus_handle && fh != &input_fh);
            self.saved_focus_target = Some(self.ctx.focused_target());
        }
        self.open = true;
        self.ctx.occlusion.set_slot(OverlaySlot::OmniJump, true);
        self.pending_focus_input = true;
        self.default_prefix = default_prefix;
        self.parse_query(initial_query);
        self.selected_index = 0;
        self.results_scroll_handle.set_offset(point(px(0.0), px(0.0)));
        self.ctx.set_focused_target(FocusTarget::OmniJump);
        self.input.update(cx, |inp, cx| {
            inp.set_placeholder(
                if default_prefix == OmniPrefix::Files {
                    "Search workspace files…"
                } else {
                    "Search files, >commands, @sessions, $hosts, ~projects, :line, #symbols"
                },
                cx,
            );
            inp.set_text(initial_query.to_owned(), cx);
            inp.focus(window);
        });
        let input_fh = self.input.read(cx).focus_handle(cx);
        window.defer(cx, move |w, _| w.focus(&input_fh));
        self.record_active_tab_mru();
        self.ensure_workspace_index_async(false, cx);
        let cached = self.ctx.cached_sessions();
        if !cached.is_empty() { self.set_sessions_from_slice(&cached); }
        self.rebuild_fast_index();
        self.update_results(true, cx);
        cx.notify();
    }

    fn parse_query(&mut self, query: &str) {
        self.parsed_query = parse_omni_query(query);
        if self.parsed_query.prefix == OmniPrefix::All {
            self.parsed_query.prefix = self.default_prefix;
        }
    }

    pub fn close_overlay(&mut self, cx: &mut Context<Self>) {
        self.open = false;
        self.ctx.occlusion.set_slot(OverlaySlot::OmniJump, false);
        self.query_task = None;
        self.pending_focus_input = false;
        self.saved_focus_handle = None;
        self.saved_focus_target = None;
        self.ctx.bounds_registry.remove_bounds("omni-jump-overlay");
        cx.emit(OmniJumpEvent::Dismissed);
        cx.notify();
    }

    fn dismiss_in_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let saved = self.saved_focus_handle.take();
        let target = self.saved_focus_target.take();
        self.open = false;
        self.ctx.occlusion.set_slot(OverlaySlot::OmniJump, false);
        self.query_task = None;
        self.pending_focus_input = false;
        self.ctx.bounds_registry.remove_bounds("omni-jump-overlay");
        if let Some(prev_fh) = saved {
            window.focus(&prev_fh);
            if let Some(target) = target {
                self.ctx.set_focused_target(target);
            }
        } else {
            self.ctx.request_editor_focus();
        }
        cx.emit(OmniJumpEvent::Dismissed);
        cx.notify();
    }

    fn record_active_tab_mru(&mut self) {
        if let Some(active_id) = self.ctx.doc_store.active_document()
            && let Some(buf_lock) = self.ctx.doc_store.get(&active_id)
            && let Ok(buf) = buf_lock.read()
        {
            let uri = buf.resource().to_uri();
            self.recent_uris_mru.retain(|u| u != &uri);
            self.recent_uris_mru.insert(0, uri);
            self.recent_uris_mru.truncate(64);
        }
    }

    fn ensure_workspace_index_async(&mut self, force: bool, cx: &mut Context<Self>) {
        let workspaces: Vec<(PathBuf, String)> = self
            .ctx
            .visible_workspaces()
            .into_iter()
            .filter(|w| w.root.is_local())
            .map(|w| (PathBuf::from(w.root.path), w.name))
            .filter(|(path, _)| path.is_dir())
            .collect();
        let roots: Vec<_> = workspaces.iter().map(|(path, _)| path.clone()).collect();
        let key = roots.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>().join("|");
        if !force && self.cached_workspace_root.as_deref() == Some(&key) {
            return;
        }
        self.cached_workspace_root = Some(key);
        self.indexing_generation = self.indexing_generation.wrapping_add(1);
        let generation = self.indexing_generation;
        self.sync_workspace_watchers(&roots, cx);

        let tokio_rt = self.ctx.tokio_rt.clone();
        cx.spawn(async move |this, cx| {
            let (files, worktrees) = tokio_rt
                .spawn(async move {
                    let (mut all_files, mut all_wt) = (Vec::new(), Vec::new());
                    let multiple = workspaces.len() > 1;
                    for (root, name) in workspaces {
                        if let Ok(mut items) = build_workspace_file_items_async(root.clone(), DEFAULT_MAX_INDEXED_FILES).await {
                            if multiple {
                                for item in &mut items {
                                    item.subtitle = Some(match item.subtitle.take() {
                                        Some(dir) => format!("{name}/{dir}"),
                                        None => name.clone(),
                                    });
                                }
                            }
                            all_files.extend(items);
                        }
                        if let Ok(wts) = tokio::task::spawn_blocking(move || WorktreeManager::new(&root).list_worktrees().unwrap_or_default()).await {
                            all_wt.extend(wts);
                        }
                    }
                    (all_files, all_wt)
                })
                .await
                .unwrap_or_default();

            let _ = this.update(cx, |view, cx| {
                if view.indexing_generation != generation { return; }
                view.cached_files = Arc::from(files);
                view.cached_worktrees = worktrees;
                view.index.set_files_arc(Arc::clone(&view.cached_files));
                if view.open {
                    view.rebuild_fast_index();
                    view.update_results(false, cx);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn sync_workspace_watchers(&mut self, roots: &[PathBuf], cx: &mut Context<Self>) {
        let keep: HashSet<String> = roots.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        self.active_watchers.retain(|k, _| keep.contains(k));
        for root in roots {
            let key = root.to_string_lossy().into_owned();
            if self.active_watchers.contains_key(&key) { continue; }
            if let Ok(watcher) = WorkspaceWatcher::with_default_debounce(root) {
                let mut rx = watcher.subscribe();
                self.active_watchers.insert(key, watcher);
                cx.spawn(async move |this, cx| {
                    while !matches!(
                        rx.recv().await,
                        Err(tokio::sync::broadcast::error::RecvError::Closed)
                    ) {
                        while rx.try_recv().is_ok() {}
                        if this.update(cx, |v, cx| v.ensure_workspace_index_async(true, cx)).is_err() {
                            break;
                        }
                    }
                })
                .detach();
            }
        }
    }

    fn rebuild_fast_index(&mut self) {
        self.index.set_files_arc(Arc::clone(&self.cached_files));
        let open_items: Vec<JumpItem> = self
            .ctx
            .doc_store
            .tabs_snapshot()
            .iter()
            .map(|t| JumpItem {
                kind: JumpItemKind::File,
                title: t.title.clone(),
                subtitle: Some(compact_home_path(&t.resource.path)),
                target_uri: t.resource.to_uri(),
                score: 0,
            })
            .collect();
        self.index.set_open_and_recent_files(&self.recent_uris_mru, open_items);
        self.index.set_workspaces(&self.ctx.workspaces());
        self.index.set_worktrees(&self.cached_worktrees);

        let hosts = self.ctx.remote_service.list_hosts();
        self.host_os_kinds = hosts
            .iter()
            .map(|h| (format!("aexus-host://{}", h.id.as_str()), self.ctx.resolve_os_icon_for_host(&h.id)))
            .collect();
        self.index.set_hosts(&hosts);
        if let Ok(reg) = self.ctx.terminal_registry.read() {
            self.index.set_terminals(&reg.list_shells());
        }
    }

    fn update_results(&mut self, reset_selection: bool, cx: &Context<Self>) {
        self.query_task = None;
        if reset_selection {
            self.selected_index = 0;
        }
        if matches!(self.parsed_query.prefix, OmniPrefix::All | OmniPrefix::Files)
            && !self.parsed_query.filter_text.is_empty()
            && self.cached_files.len() >= BACKGROUND_FILE_SEARCH_THRESHOLD
        {
            if reset_selection {
                self.entries.clear();
            }
            let index = self.index.clone();
            let query = self.parsed_query.clone();
            self.query_task = Some(cx.spawn(async move |view, cx| {
                let items = cx.background_executor().spawn(async move {
                    index.query_parsed(&query, MAX_VISIBLE_OMNI_ENTRIES)
                }).await;
                let _ = view.update(cx, |view, cx| {
                    view.query_task = None;
                    view.show_results(items);
                    cx.notify();
                });
            }));
            return;
        }
        self.show_results(self.collect_query_items());
    }

    // Keyboard navigation and Enter always use the newest input, including when pressed
    // before its background results have arrived.
    fn finish_pending_query(&mut self) {
        if self.query_task.take().is_some() {
            self.show_results(self.collect_query_items());
        }
    }

    fn show_results(&mut self, raw_items: Vec<JumpItem>) {
        let active = self.ctx.doc_store.active_document();
        let open_tabs_map: HashMap<String, bool> = self
            .ctx
            .doc_store
            .tabs_snapshot()
            .iter()
            .map(|t| (t.resource.to_uri(), active.as_ref() == Some(&t.document_id)))
            .collect();

        let filter = self.parsed_query.filter_text.as_str();
        let empty_filter = filter.is_empty();
        let show_groups = empty_filter && self.parsed_query.prefix == OmniPrefix::All;

        let mut entries = Vec::with_capacity(raw_items.len());
        let mut cursor_y = 4.0_f32;
        let mut prev_group: Option<&'static str> = None;

        for item in raw_items.into_iter().take(MAX_VISIBLE_OMNI_ENTRIES) {
            let is_open_tab = open_tabs_map.contains_key(&item.target_uri) || self.index.recent_rank(&item.target_uri).is_some();
            let is_active_tab = open_tabs_map.get(&item.target_uri).copied().unwrap_or(false);
            let group = show_groups.then(|| classify_group_label(item.kind, is_open_tab));
            let (group_header, show_sep) = match group {
                Some(g) if prev_group != Some(g) => {
                    let had_prev = prev_group.is_some();
                    prev_group = Some(g);
                    cursor_y += GROUP_HEADER_HEIGHT_PX;
                    (Some(g), had_prev)
                }
                _ => (None, false),
            };
            let row_y = cursor_y;
            cursor_y += ROW_HEIGHT_PX;
            let title_ranges = if empty_filter { Vec::new() } else { fuzzy_highlight_byte_ranges(filter, &item.title) };
            let sub_display = item.subtitle.as_deref().filter(|s| !s.is_empty()).map(|s| {
                if matches!(item.kind, JumpItemKind::Workspace | JumpItemKind::Session | JumpItemKind::Terminal) {
                    compact_home_path(s)
                } else {
                    s.to_owned()
                }
            });
            let sub_ranges = match (empty_filter, sub_display.as_deref()) {
                (false, Some(sd)) => fuzzy_highlight_byte_ranges(filter, sd),
                _ => Vec::new(),
            };
            entries.push(RenderEntry {
                group_header, show_separator_top: show_sep, item: Arc::new(item), title_ranges,
                sub_display, sub_ranges, target_column: self.parsed_query.target_column,
                y_top_px: row_y, is_open_tab, is_active_tab,
            });
        }
        self.entries = entries;
        if self.selected_index >= self.entries.len() {
            self.selected_index = 0;
        }
        self.ensure_selected_visible();
    }

    fn collect_query_items(&self) -> Vec<JumpItem> {
        match self.parsed_query.prefix {
            OmniPrefix::GoToLine => {
                let Some(tab) = self.ctx.doc_store.active_document().and_then(|id| {
                    self.ctx.doc_store.tabs_snapshot().iter().find(|t| t.document_id == id).cloned()
                }) else {
                    return Vec::new();
                };
                let title = match (self.parsed_query.target_line, self.parsed_query.target_column) {
                    (Some(l), Some(c)) => format!("Go to Line {l}, Column {c}"),
                    (Some(l), None) => format!("Go to Line {l}"),
                    _ => "Type a line number to go to...".to_owned(),
                };
                vec![JumpItem { kind: JumpItemKind::File, title, subtitle: Some(tab.title), target_uri: tab.resource.to_uri(), score: 1000 }]
            }
            OmniPrefix::Surfaces => {
                let mut out = Vec::new();
                let filter = self.parsed_query.filter_text.as_str();
                if let Some(doc_id) = self.ctx.doc_store.active_document() {
                    for sym in self.ctx.doc_store.symbols_for_document(&doc_id).iter() {
                        let score = if filter.is_empty() { 100 } else if let Some(s) = fuzzy_score(filter, &sym.name) { s } else { continue };
                        out.push(JumpItem {
                            kind: JumpItemKind::Symbol, title: sym.name.clone(),
                            subtitle: Some(format!("{} · Ln {}", sym.kind.label(), sym.line)),
                            target_uri: format!("aexus-sym://{}", sym.line), score,
                        });
                    }
                }
                if let Ok(host) = self.ctx.surface_host.lock() {
                    for desc in host.list() {
                        let score = if filter.is_empty() { 50 } else if let Some(s) = fuzzy_score(filter, &desc.title) { s } else { continue };
                        out.push(JumpItem {
                            kind: JumpItemKind::Surface, title: desc.title,
                            subtitle: Some(format!("Surface · {}", desc.id.as_str())),
                            target_uri: format!("aexus-surface://{}", desc.id.as_str()), score,
                        });
                    }
                }
                out.sort_by_key(|item| std::cmp::Reverse(item.score));
                out
            }
            _ => self.index.query_parsed(&self.parsed_query, MAX_VISIBLE_OMNI_ENTRIES),
        }
    }

    fn ensure_selected_visible(&self) {
        let Some(entry) = self.entries.get(self.selected_index) else { return };
        let zoom = self.ctx.zoom_level().clamp(0.5, 3.0);
        let cur = self.results_scroll_handle.offset();
        let max_scroll = f32::from(self.results_scroll_handle.max_offset().height).max(0.0);
        let scroll_top = (-f32::from(cur.y)).max(0.0);
        let viewport_h = LIST_MAX_HEIGHT_PX * zoom;
        let item_top = (if entry.group_header.is_some() { (entry.y_top_px - GROUP_HEADER_HEIGHT_PX).max(0.0) } else { entry.y_top_px }) * zoom;
        let item_bottom = (entry.y_top_px + ROW_HEIGHT_PX + 4.0) * zoom;
        let next = if item_top < scroll_top { item_top } else if item_bottom > scroll_top + viewport_h { item_bottom - viewport_h } else { return };
        let clamped = if max_scroll > 0.0 { next.clamp(0.0, max_scroll) } else { next.max(0.0) };
        self.results_scroll_handle.set_offset(point(cur.x, px(-clamped)));
    }

    fn move_selection(&mut self, delta: isize, wrap: bool, cx: &mut Context<Self>) {
        self.finish_pending_query();
        let len = self.entries.len();
        if len == 0 { return; }
        let next = if wrap {
            (self.selected_index as isize + delta).rem_euclid(len as isize) as usize
        } else {
            (self.selected_index as isize + delta).clamp(0, len as isize - 1) as usize
        };
        if next != self.selected_index {
            self.selected_index = next;
            self.ensure_selected_visible();
            cx.notify();
        }
    }

    fn activate_selected(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.finish_pending_query();
        let Some(entry) = self.entries.get(self.selected_index).cloned() else {
            self.dismiss_in_window(window, cx);
            return;
        };
        let restored = self.saved_focus_handle.take();
        if entry.item.kind == JumpItemKind::Command
            && entry.item.target_uri != "aexus-cmd://editor.goto-symbol"
            && entry.item.target_uri != "aexus-cmd://editor.goto-line"
        {
            self.open = false;
            self.ctx.occlusion.set_slot(OverlaySlot::OmniJump, false);
            self.ctx.bounds_registry.remove_bounds("omni-jump-overlay");
            if let Some(prev_fh) = restored {
                window.focus(&prev_fh);
            }
            cx.emit(OmniJumpEvent::Dismissed);
        } else {
            self.saved_focus_handle = restored;
        }
        match activate_jump_item(&self.ctx, &self.parsed_query, &entry.item, entry.target_column, window, cx) {
            ActivationOutcome::ReplaceQuery(next_query) => {
                self.open = true;
                self.ctx.occlusion.set_slot(OverlaySlot::OmniJump, true);
                self.parsed_query = parse_omni_query(&next_query);
                self.input.update(cx, |inp, cx| {
                    inp.set_text(next_query, cx);
                    inp.focus(window);
                });
                self.update_results(true, cx);
                cx.notify();
            }
            ActivationOutcome::CloseWithoutFocusRestore => {
                self.open = false;
                self.ctx.occlusion.set_slot(OverlaySlot::OmniJump, false);
                self.saved_focus_handle = None;
                self.ctx.bounds_registry.remove_bounds("omni-jump-overlay");
                cx.emit(OmniJumpEvent::Dismissed);
                cx.notify();
            }
            ActivationOutcome::DismissAndRestoreFocus => self.dismiss_in_window(window, cx),
        }
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if !self.open { return; }
        let m = ev.keystroke.modifiers;
        match ev.keystroke.key.as_str() {
            "down" => { cx.stop_propagation(); self.move_selection(1, true, cx); }
            "up" => { cx.stop_propagation(); self.move_selection(-1, true, cx); }
            "n" if m.control && !m.platform && !m.alt => { cx.stop_propagation(); self.move_selection(1, true, cx); }
            "p" if m.control && !m.platform && !m.alt => { cx.stop_propagation(); self.move_selection(-1, true, cx); }
            "pagedown" => { cx.stop_propagation(); self.move_selection(10, false, cx); }
            "pageup" => { cx.stop_propagation(); self.move_selection(-10, false, cx); }
            "escape" => { cx.stop_propagation(); self.dismiss_in_window(window, cx); }
            _ => {}
        }
    }

    fn render_row_icon(
        &self,
        item: &JumpItem,
        is_dark: bool,
        selected: bool,
        row_bg: ColorRgba,
        icon_col: ColorRgba,
    ) -> Option<AnyElement> {
        match item.kind {
            JumpItemKind::File => {
                let (path, col) = file_icon_spec(&item.title, is_dark);
                let safe_col = if selected && !is_dark {
                    ColorRgba::from_rgb(0xFFFFFF)
                } else if selected {
                    col.ensure_min_contrast(row_bg, 4.8)
                } else {
                    col.ensure_min_contrast(row_bg, 4.5)
                };
                Some(codicon(path, ICON_ROW_PX, hsla_color(safe_col)).into_any_element())
            }
            JumpItemKind::Session => {
                let eng = self.session_engines.get(&item.target_uri).copied().unwrap_or(EngineKind::Claude);
                Some(color_svg_icon(engine_icon_path(eng, is_dark || selected), ICON_ROW_PX).into_any_element())
            }
            JumpItemKind::Host => {
                let os = self.host_os_kinds.get(&item.target_uri).copied().unwrap_or(OsIconKind::Linux);
                Some(color_svg_icon(os_icon_path(os, is_dark || selected), ICON_ROW_PX).into_any_element())
            }
            JumpItemKind::Workspace => Some(codicon(icon::FOLDER, ICON_ROW_PX, hsla_color(icon_col)).into_any_element()),
            JumpItemKind::Terminal => Some(codicon(icon::TERMINAL, ICON_ROW_PX, hsla_color(icon_col)).into_any_element()),
            JumpItemKind::Command => None,
            JumpItemKind::Symbol => Some(codicon(icon::LIST_TREE, ICON_ROW_PX, hsla_color(icon_col)).into_any_element()),
            JumpItemKind::Surface => Some(codicon(icon::BROADCAST, ICON_ROW_PX, hsla_color(icon_col)).into_any_element()),
        }
    }

    fn render_entry_row(&self, idx: usize, entry: &RenderEntry, palette: ThemePalette, cx: &mut Context<Self>) -> AnyElement {
        let selected = idx == self.selected_index;
        let (is_dark, t) = (palette.is_dark, palette.tokens);
        let (row_bg, title_fg, sub_fg, match_fg, badge_fg) = quick_input_row_colors(is_dark, selected, &t);
        let keycaps = if entry.item.kind == JumpItemKind::Command { shortcut_keycaps(&entry.item.target_uri) } else { &[] };

        let left = if entry.item.kind == JumpItemKind::Command {
            let mut row_left = div().min_w_0().flex_1().flex().items_center().overflow_hidden();
            if let Some(pos) = entry.item.title.find(": ") {
                let split = pos + 2;
                let cat_ranges: Vec<Range<usize>> = entry
                    .title_ranges
                    .iter()
                    .filter_map(|r| {
                        let s = r.start.min(split);
                        let e = r.end.min(split);
                        (e > s).then_some(s..e)
                    })
                    .collect();
                let name_ranges: Vec<Range<usize>> = entry
                    .title_ranges
                    .iter()
                    .filter_map(|r| {
                        let s = r.start.max(split);
                        let e = r.end.max(split);
                        (e > s).then_some((s - split)..(e - split))
                    })
                    .collect();
                row_left = row_left
                    .child(render_highlighted_text(&entry.item.title[..split], &cat_ranges, sub_fg, match_fg, 12.5, false).flex_shrink_0())
                    .child(render_highlighted_text(&entry.item.title[split..], &name_ranges, title_fg, match_fg, 12.5, selected).flex_1());
            } else {
                if let Some(cat) = entry
                    .sub_display
                    .as_deref()
                    .and_then(|s| s.split(" · ").next())
                    .map(str::trim)
                    .filter(|c| !c.is_empty())
                {
                    row_left = row_left.child(
                        div()
                            .flex_shrink_0()
                            .whitespace_nowrap()
                            .text_size(sp(12.5))
                            .text_color(rgba_color(sub_fg))
                            .child(SharedString::from(format!("{cat}: "))),
                    );
                }
                row_left = row_left.child(
                    render_highlighted_text(&entry.item.title, &entry.title_ranges, title_fg, match_fg, 12.5, selected).flex_1(),
                );
            }
            row_left
        } else {
            let title_el = render_highlighted_text(&entry.item.title, &entry.title_ranges, title_fg, match_fg, 12.5, selected);
            let mut row_left = div().min_w_0().flex_1().flex().items_center().gap(sp(6.0)).overflow_hidden();
            if let Some(icon_el) = self.render_row_icon(&entry.item, is_dark, selected, row_bg, title_fg) {
                row_left = row_left.child(icon_el);
            }
            row_left = row_left.child(if entry.sub_display.is_some() {
                title_el.flex_shrink_0().max_w(sp(280.0))
            } else {
                title_el.flex_1()
            });
            if let Some(sub) = &entry.sub_display {
                row_left = row_left.child(render_highlighted_text(sub, &entry.sub_ranges, sub_fg, match_fg, 11.5, false).flex_1());
            }
            row_left
        };

        let mut right = div().flex_shrink_0().flex().items_center().gap(sp(4.0));
        if entry.item.kind == JumpItemKind::Session
            && let Some(&eng) = self.session_engines.get(&entry.item.target_uri)
        {
            let (eng_bg, eng_border) = if selected {
                (
                    rgba_color(ColorRgba::from_rgba(255, 255, 255, 34)),
                    rgba_color(ColorRgba::from_rgba(255, 255, 255, 84)),
                )
            } else if is_dark {
                (rgba_color(ColorRgba::from_rgb(0x2B2B2B)), rgba_color(t.border_subtle))
            } else {
                (rgba_color(ColorRgba::from_rgb(0xEAEAEA)), rgba_color(t.border_subtle))
            };
            right = right.child(
                div()
                    .px(sp(5.0))
                    .h(sp(17.0))
                    .rounded(px(Radii::XS))
                    .bg(eng_bg)
                    .border_1()
                    .border_color(eng_border)
                    .flex()
                    .items_center()
                    .text_size(sp(11.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgba_color(badge_fg))
                    .child(eng.display_name()),
            );
        }
        if entry.is_active_tab {
            let act_bg = if selected {
                rgba_color(ColorRgba::from_rgba(255, 255, 255, 42))
            } else {
                rgba_color(t.kbd_bg)
            };
            right = right.child(
                div()
                    .px(sp(5.0))
                    .h(sp(17.0))
                    .rounded(px(Radii::XS))
                    .bg(act_bg)
                    .flex()
                    .items_center()
                    .text_size(sp(11.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgba_color(badge_fg))
                    .child("active"),
            );
        } else if entry.is_open_tab && entry.item.kind == JumpItemKind::File {
            right = right.child(
                div()
                    .text_size(sp(11.0))
                    .text_color(rgba_color(sub_fg))
                    .child("recently opened"),
            );
        }
        for k in keycaps {
            let (k_bg, k_border, k_fg) = if selected {
                (
                    rgba_color(ColorRgba::from_rgba(255, 255, 255, 38)),
                    rgba_color(ColorRgba::from_rgba(255, 255, 255, 82)),
                    rgba_color(title_fg),
                )
            } else {
                (
                    rgba_color(t.kbd_bg),
                    rgba_color(t.kbd_border),
                    rgba_color(t.text_secondary),
                )
            };
            right = right.child(
                div()
                    .px(sp(4.5))
                    .h(sp(17.0))
                    .rounded(px(Radii::XS))
                    .bg(k_bg)
                    .border_1()
                    .border_color(k_border)
                    .flex()
                    .items_center()
                    .text_size(sp(11.0))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(k_fg)
                    .child(*k),
            );
        }

        div()
            .id(SharedString::from(format!("omni-row-{idx}")))
            .debug_selector(move || format!("omni-row-{idx}"))
            .cursor_pointer().w_full().h(sp(ROW_HEIGHT_PX)).px(sp(8.0)).rounded(px(3.0))
            .flex().items_center().justify_between().gap(sp(8.0))
            .bg(if selected { rgba_color(row_bg) } else { gpui::rgba(0x0000_0000) })
            .hover(move |s| if selected { s } else { s.bg(palette.list_hover_bg()) })
            .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, window, cx| {
                cx.stop_propagation();
                this.selected_index = idx;
                this.activate_selected(window, cx);
            }))
            .child(left).child(right).into_any_element()
    }
}

impl Render for OmniJumpView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.open { return div().id("omni-jump-closed").into_any_element(); }
        if self.pending_focus_input {
            self.pending_focus_input = false;
            let fh = self.input.read(cx).focus_handle(cx);
            window.focus(&fh);
            window.defer(cx, move |w, _| w.focus(&fh));
        }
        let theme = self.ctx.theme();
        let palette = ThemePalette::from_tokens(theme);
        let quick_input_bg = if palette.is_dark {
            ColorRgba::from_rgb(0x222222)
        } else {
            ColorRgba::from_rgb(0xF8F8F8)
        };
        let quick_input_border = if palette.is_dark {
            ColorRgba::from_rgb(0x454545)
        } else {
            ColorRgba::from_rgb(0xCECECE)
        };
        let group_hdr_fg = rgba_color(theme.accent.ensure_min_contrast(quick_input_bg, 4.8));

        let mut list_col = div()
            .id("omni-jump-results").w_full().max_h(sp(LIST_MAX_HEIGHT_PX)).overflow_y_scroll()
            .track_scroll(&self.results_scroll_handle).p(px(4.0)).flex().flex_col();

        if self.entries.is_empty() {
            list_col = list_col.child(
                div().w_full().py(sp(18.0)).flex().items_center().justify_center()
                    .text_size(sp(12.5)).text_color(palette.text_muted())
                    .child(if self.query_task.is_some() { "Searching…" } else { "No matching results" }),
            );
        } else {
            for (idx, entry) in self.entries.iter().enumerate() {
                if entry.show_separator_top {
                    list_col = list_col.child(div().w_full().px(sp(6.0)).py(px(3.0)).child(div().w_full().h(px(1.0)).bg(palette.border_subtle())));
                }
                if let Some(hdr) = entry.group_header {
                    list_col = list_col.child(
                        div().w_full().h(sp(GROUP_HEADER_HEIGHT_PX)).px(sp(10.0)).flex().items_center()
                            .text_size(sp(11.0)).font_weight(FontWeight::SEMIBOLD).text_color(group_hdr_fg).child(hdr),
                    );
                }
                list_col = list_col.child(self.render_entry_row(idx, entry, palette, cx));
            }
        }

        let panel = div()
            .id("omni-jump-overlay").debug_selector(|| "omni-jump-overlay".to_owned())
            .relative().track_focus(&self.focus_handle).on_key_down(cx.listener(Self::handle_key_down))
            .w(sp(OMNIJUMP_WIDTH_PX)).max_w_full().rounded(px(6.0))
            .bg(rgba_color(quick_input_bg)).border_1().border_color(rgba_color(quick_input_border))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if palette.is_dark { 0.36 } else { 0.16 }),
                offset: point(px(0.0), px(4.0)),
                blur_radius: px(16.0),
                spread_radius: px(0.0),
            }])
            .font(ui_font()).flex().flex_col().overflow_hidden()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(bounds_probe("omni-jump-overlay", &self.ctx.bounds_registry))
            .child(div().w_full().p(sp(6.0)).border_b_1().border_color(rgba_color(quick_input_border)).child(self.input.clone()))
            .child(
                div().relative().w_full().child(list_col)
                    .child(render_scrollbar_for_scroll_handle(theme, &self.results_scroll_handle)),
            );

        div()
            .id("omni-jump-backdrop").occlude().absolute().inset_0().pt(sp(36.0)).px(sp(16.0))
            .flex().flex_col().items_center()
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, w, cx| {
                cx.stop_propagation();
                this.dismiss_in_window(w, cx);
            }))
            .child(panel).into_any_element()
    }
}

/// Resolves `(row_bg, title_fg, sub_fg, match_fg, badge_fg)` for Official VS Code QuickInput rows,
/// guaranteeing WCAG >= 4.5:1 contrast across both selected (`#04395E` Dark / `#005FB8` Light)
/// and unselected (`#222222` Dark / `#F8F8F8` Light) states with zero blue-on-blue collisions.
fn quick_input_row_colors(
    is_dark: bool,
    selected: bool,
    t: &aexus_design::ThemeTokens,
) -> (ColorRgba, ColorRgba, ColorRgba, ColorRgba, ColorRgba) {
    if selected {
        if is_dark {
            let row_bg = ColorRgba::from_rgb(0x04395E);
            (
                row_bg,
                ColorRgba::from_rgb(0xFFFFFF),
                ColorRgba::from_rgb(0xDCEBFA),
                ColorRgba::from_rgb(0x75BEFF),
                ColorRgba::from_rgb(0xFFFFFF),
            )
        } else {
            let row_bg = ColorRgba::from_rgb(0x005FB8);
            (
                row_bg,
                ColorRgba::from_rgb(0xFFFFFF),
                ColorRgba::from_rgb(0xF0F6FC),
                ColorRgba::from_rgb(0xFFFFFF),
                ColorRgba::from_rgb(0xFFFFFF),
            )
        }
    } else {
        let row_bg = if is_dark {
            ColorRgba::from_rgb(0x222222)
        } else {
            ColorRgba::from_rgb(0xF8F8F8)
        };
        let match_fg = t.accent.ensure_min_contrast(row_bg, 4.8);
        let badge_bg = if is_dark {
            ColorRgba::from_rgb(0x2B2B2B)
        } else {
            ColorRgba::from_rgb(0xEAEAEA)
        };
        let badge_fg = t.accent.ensure_min_contrast(badge_bg, 4.8);
        (row_bg, t.text_primary, t.text_muted, match_fg, badge_fg)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aexus_design::ThemeTokens;

    #[test]
    fn quick_input_selected_and_unselected_colors_exceed_wcag_aa() {
        let dark = ThemeTokens::dark();
        let light = ThemeTokens::light();

        for (name, is_dark, tokens) in [("dark", true, &dark), ("light", false, &light)] {
            for selected in [false, true] {
                let (bg, title_fg, sub_fg, match_fg, badge_fg) =
                    quick_input_row_colors(is_dark, selected, tokens);
                assert!(
                    title_fg.contrast_ratio(bg) >= 4.5,
                    "{name} selected={selected} title_fg contrast {:.2} < 4.5",
                    title_fg.contrast_ratio(bg)
                );
                assert!(
                    sub_fg.contrast_ratio(bg) >= 4.5,
                    "{name} selected={selected} sub_fg contrast {:.2} < 4.5",
                    sub_fg.contrast_ratio(bg)
                );
                assert!(
                    match_fg.contrast_ratio(bg) >= 4.5,
                    "{name} selected={selected} match_fg contrast {:.2} < 4.5",
                    match_fg.contrast_ratio(bg)
                );
                if selected {
                    let badge_eff_bg = ColorRgba::from_rgba(255, 255, 255, 34).blend_over(bg);
                    assert!(
                        badge_fg.contrast_ratio(badge_eff_bg) >= 4.5,
                        "{name} selected badge_fg contrast {:.2} < 4.5",
                        badge_fg.contrast_ratio(badge_eff_bg)
                    );
                }
            }
        }
    }
}
