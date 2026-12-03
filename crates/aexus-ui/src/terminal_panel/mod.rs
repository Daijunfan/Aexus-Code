//! Bottom Integrated Terminal Panel (`TerminalGridView`) — decomposed, zero-per-frame-clone
//! (**PERF-05**), native VS Code Dark/Light Modern (**VIS-13**), powered by shared
//! [`TerminalCanvasView`].
//!
//! Strict architectural invariants:
//! - Operates exclusively on `TerminalKind::Shell` instances (`snapshot.shells` / `list_shells()`),
//!   NEVER displaying `TerminalKind::AgentSession` PTYs in the bottom shell tab list or grid.
//! - Delegates 100% of VT100/TrueColor GPU painting, IME, mouse tracking, selection, scrollback,
//!   and crisp `4px`-rounded `"Scroll to bottom"` controls to `components::TerminalCanvasView`.
//! - Caches UI projections by `TerminalRegistrySnapshot::generation` so render frames perform
//!   zero clones, HashMaps, or sorts.

mod actions;
mod context_menu;
mod find_bar;
mod grid;
mod grid_ops;
mod grid_popover;
mod header;
mod input;
pub mod links;
mod panels;
mod tabs_sidebar;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aexus_contract::TerminalId;
use aexus_terminal::TerminalRegistrySnapshot;
use gpui::prelude::*;
use gpui::{
    App, Bounds, Context, Entity, FocusHandle, Focusable, KeystrokeEvent, Pixels, Subscription,
    Window, canvas, div,
};
use tokio::sync::Notify;

use crate::components::{
    ContextMenuNav, TerminalCanvasConfig, TerminalCanvasEvent, TerminalCanvasView,
};
use crate::event_bridge::{spawn_notify_listener, spawn_ui_event_listener};
use crate::state::{BottomPanelTab, FocusTarget, UiBoundsRegistry, UiRefreshEvent, WorkbenchContext};
use crate::theme::{rgba_color, ui_font};

use actions::sync_terminal_order;
use context_menu::TerminalContextMenu;
use find_bar::TerminalFindState;
use links::TerminalLinkResolver;
use panels::{render_output_panel, render_problems_panel};
use tabs_sidebar::TabRenameState;

/// Per-shell canvas entry with its dedicated PTY dirty notifier and event subscription.
struct CanvasSlot {
    entity: Entity<TerminalCanvasView>,
    notify: Arc<Notify>,
    pty_ptr: usize,
    _sub: Subscription,
}

/// Cached UI projection rebuilt ONLY when `TerminalRegistrySnapshot::generation` or custom order
/// changes (**PERF-05**: zero per-frame clones, HashMaps, or sorts).
struct CachedTerminalProjection {
    snapshot: Arc<TerminalRegistrySnapshot>,
    ordered_shell_indices: Vec<usize>,
    is_multi_pane: bool,
}

/// Records an element's live logical-pixel bounds into `UiBoundsRegistry` without intercepting
/// pointer hit-testing.
fn record_bounds_overlay(
    registry: UiBoundsRegistry,
    selector: &'static str,
) -> impl IntoElement {
    canvas(
        move |bounds, _window, _cx| {
            registry.record_bounds(selector, bounds);
        },
        |_, _, _, _| {},
    )
    .absolute()
    .inset_0()
}

/// Bottom Integrated Terminal, Problems & Output Panel view.
pub struct TerminalGridView {
    ctx: Arc<WorkbenchContext>,
    focus_handle: FocusHandle,
    panel_vt_notify: Arc<Notify>,
    focused_cell: usize,
    last_snapshot_gen: u64,
    order_dirty: bool,
    projection: CachedTerminalProjection,
    canvases: HashMap<TerminalId, CanvasSlot>,
    terminal_order: Vec<TerminalId>,
    link_resolver: TerminalLinkResolver,
    find: TerminalFindState,
    tab_rename: Option<TabRenameState>,
    hovered_sidebar_id: Option<TerminalId>,
    grid_menu_open: bool,
    matrix_hover: Option<(u8, u8)>,
    maximized_cell: Option<usize>,
    tabs_sidebar_collapsed: bool,
    context_menu: Option<TerminalContextMenu>,
    context_menu_nav: ContextMenuNav,
    saved_unmaximized_height: Option<f32>,
    root_bounds: Arc<Mutex<Option<Bounds<Pixels>>>>,
    auto_spawned: bool,
    last_focus_seq: u64,
    _keystroke_sub: Subscription,
}

impl Focusable for TerminalGridView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl TerminalGridView {
    /// Constructs a new Bottom Integrated Terminal Panel view bound to `ctx`.
    pub fn new(ctx: Arc<WorkbenchContext>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus_handle = cx.focus_handle();
        let panel_vt_notify = Arc::new(Notify::new());

        // Coarse 250ms panel-chrome telemetry check (child exit / OSC title / unread state) —
        // individual 120Hz cell frames are driven directly by each `TerminalCanvasView`'s own
        // per-PTY `Notify`, so streaming output never forces full panel chrome re-renders.
        spawn_notify_listener(
            Arc::clone(&panel_vt_notify),
            Some(Duration::from_millis(250)),
            cx,
            |view, cx| {
                if !view.is_terminal_surface_visible() {
                    return;
                }
                if view.detect_shell_telemetry_change() {
                    let refreshed = view
                        .ctx
                        .terminal_registry
                        .read()
                        .ok()
                        .map(|reg| reg.refresh_snapshot());
                    if refreshed.is_some() {
                        // Reconcile the projection and canvas map together in
                        // sync_projection. Advancing the cached generation here
                        // could skip creation/removal of canvases in render.
                        cx.notify();
                    }
                }
            },
        );

        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::TerminalChanged
                        | UiRefreshEvent::HostsChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::ZoomChanged(_)
                )
            },
            |view, events, cx| {
                if events
                    .iter()
                    .any(|ev| matches!(ev, UiRefreshEvent::WorkspaceChanged))
                {
                    view.link_resolver.clear_cache();
                }
                if events.iter().any(|ev| {
                    matches!(
                        ev,
                        UiRefreshEvent::ThemeChanged | UiRefreshEvent::ZoomChanged(_)
                    )
                }) {
                    let latest_theme = view.ctx.theme();
                    for slot in view.canvases.values() {
                        slot.entity.update(cx, |canvas, c_cx| {
                            canvas.set_theme(latest_theme, c_cx);
                        });
                    }
                }
                cx.notify();
            },
        );

        let initial_snap = ctx
            .terminal_registry
            .read()
            .map(|r| r.registry_snapshot())
            .unwrap_or_else(|_| aexus_terminal::TerminalRegistry::new().registry_snapshot());
        let is_multi_pane = initial_snap.grid.rows > 1 || initial_snap.grid.cols > 1;
        let last_focus_seq = ctx.focus_terminal_seq();
        let find = TerminalFindState::new(Arc::clone(&ctx), window, cx);
        let context_menu_nav = ContextMenuNav::new(cx);

        let view_weak = cx.entity().downgrade();
        let keystroke_sub = cx.intercept_keystrokes(move |ev: &KeystrokeEvent, window, cx| {
            let Some(entity) = view_weak.upgrade() else {
                return;
            };
            // Only record Find navigation modifiers here. Terminal broadcast
            // is dispatched from accepted canvas input, never raw keystrokes.
            entity.update(cx, |this, cx| {
                if this.find.open
                    && this.find.input.read(cx).is_focused(window)
                    && ev.keystroke.key.as_str() == "enter"
                {
                    this.find.shift_enter_pending = ev.keystroke.modifiers.shift;
                }
            });
        });

        Self {
            ctx,
            focus_handle,
            panel_vt_notify,
            focused_cell: 0,
            last_snapshot_gen: 0,
            order_dirty: true,
            projection: CachedTerminalProjection {
                snapshot: initial_snap,
                ordered_shell_indices: Vec::new(),
                is_multi_pane,
            },
            canvases: HashMap::new(),
            terminal_order: Vec::new(),
            link_resolver: TerminalLinkResolver::new(),
            find,
            tab_rename: None,
            hovered_sidebar_id: None,
            grid_menu_open: false,
            matrix_hover: None,
            maximized_cell: None,
            tabs_sidebar_collapsed: false,
            context_menu: None,
            context_menu_nav,
            saved_unmaximized_height: None,
            root_bounds: Arc::new(Mutex::new(None)),
            auto_spawned: false,
            last_focus_seq,
            _keystroke_sub: keystroke_sub,
        }
    }

    /// Returns the root [`FocusHandle`] of the bottom terminal panel.
    pub fn focus_handle(&self) -> FocusHandle {
        self.focus_handle.clone()
    }

    /// Focuses the active bottom shell terminal's [`TerminalCanvasView`] (or the panel root
    /// when no shell canvas is mounted yet).
    pub fn focus_active_terminal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.sync_projection(window, cx);
        self.ctx.set_focused_target(FocusTarget::BottomPanel);
        // Output and Problems have no mounted terminal canvas.
        if self.ctx.bottom_panel_tab() != BottomPanelTab::Terminal {
            window.focus(&self.focus_handle);
            return;
        }
        if let Some(tid) = self.focused_terminal_id() {
            if self
                .projection
                .snapshot
                .shell_index_by_id
                .get(&tid)
                .and_then(|&idx| self.projection.snapshot.shells.get(idx))
                .is_some_and(|s| s.unread_output)
                && let Ok(mut reg) = self.ctx.terminal_registry.write()
            {
                let _ = reg.mark_seen(&tid);
            }
            if let Some(slot) = self.canvases.get(&tid) {
                slot.entity.read(cx).focus(window);
                return;
            }
        }
        window.focus(&self.focus_handle);
    }

    /// Spawns a new bottom shell terminal via 5-level smart routing and focuses it.
    pub fn spawn_new_shell(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.auto_spawned = true;
        self.ctx.set_bottom_panel_tab(BottomPanelTab::Terminal);
        self.spawn_smart_terminal_in_cell(None, true, window, cx);
    }

    /// Clears scrollback and visible lines above the prompt in the focused bottom shell.
    pub fn clear_active_terminal(&mut self, cx: &mut Context<Self>) {
        // Global/native menu fallback must not clear an unmounted bottom PTY.
        if !self.is_terminal_surface_visible() {
            return;
        }
        self.context_menu = None;
        if let Some(tid) = self.focused_terminal_id() {
            self.clear_session(&tid, cx);
        }
    }

    /// Opens and focuses the Find-in-Terminal bar for the active shell pane (`⌘F`).
    pub fn open_find(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.ctx.set_bottom_panel_tab(BottomPanelTab::Terminal);
        self.open_find_bar(window, cx);
    }

    /// Test helper: returns whether a terminal context menu is currently open.
    pub fn context_menu_open_for_test(&self) -> bool {
        self.context_menu.is_some()
    }

    /// Test helper: returns whether the Find-in-Terminal bar is currently open.
    pub fn find_open_for_test(&self) -> bool {
        self.find.open
    }

    pub(super) fn focused_terminal_id(&self) -> Option<TerminalId> {
        self.projection
            .snapshot
            .shell_at_cell(self.focused_cell)
            .map(|s| s.id.clone())
    }

    pub(super) fn active_canvas_focus_handle(&self, cx: &App) -> Option<FocusHandle> {
        if self.ctx.bottom_panel_tab() != BottomPanelTab::Terminal {
            return None;
        }
        let tid = self.focused_terminal_id()?;
        self.canvases
            .get(&tid)
            .map(|slot| slot.entity.read(cx).focus_handle(cx))
    }

    pub(super) fn tooltips_suppressed(&self) -> bool {
        self.context_menu.is_some()
            || self.grid_menu_open
            || self.ctx.workbench_overlay().is_some()
    }

    pub(super) fn root_width_px(&self) -> f32 {
        self.root_bounds
            .lock()
            .ok()
            .and_then(|g| g.map(|b| f32::from(b.size.width)))
            .filter(|&w| w > 40.0)
            .unwrap_or_else(|| self.ctx.window_size().0)
    }

    pub(super) fn root_height_px(&self) -> f32 {
        self.root_bounds
            .lock()
            .ok()
            .and_then(|g| g.map(|b| f32::from(b.size.height)))
            .filter(|&h| h > 36.0)
            .unwrap_or_else(|| (self.ctx.window_size().1 * 0.35).max(160.0))
    }

    fn is_terminal_surface_visible(&self) -> bool {
        let bottom_open = self
            .ctx
            .layout
            .read()
            .map(|l| l.active_memory().bottom_open)
            .unwrap_or(false);
        bottom_open && self.ctx.bottom_panel_tab() == BottomPanelTab::Terminal
    }

    fn detect_shell_telemetry_change(&self) -> bool {
        let Ok(reg) = self.ctx.terminal_registry.read() else {
            return false;
        };
        if reg.generation() != self.last_snapshot_gen {
            return true;
        }
        for sum in &self.projection.snapshot.shells {
            let Some(pty) = reg.pty_session(&sum.id) else {
                return true;
            };
            if pty.is_running() != sum.running || pty.exit_code() != sum.exit_code {
                return true;
            }
            let snap = pty.snapshot();
            if let Some(osc_title) = snap.title.as_deref().filter(|t| !t.trim().is_empty())
                && osc_title != sum.title
            {
                return true;
            }
        }
        false
    }

    fn apply_snapshot_to_projection(&mut self, snap: Arc<TerminalRegistrySnapshot>) {
        let live_ids: Vec<TerminalId> = snap.shells.iter().map(|s| s.id.clone()).collect();
        sync_terminal_order(&mut self.terminal_order, &live_ids);

        let mut ordered = Vec::with_capacity(snap.shells.len());
        for tid in &self.terminal_order {
            if let Some(&idx) = snap.shell_index_by_id.get(tid) {
                ordered.push(idx);
            }
        }
        let is_multi_pane = snap.grid.rows > 1 || snap.grid.cols > 1;
        let max_cell = snap.grid.cell_count().saturating_sub(1);
        if self.focused_cell > max_cell {
            self.focused_cell = max_cell;
        }
        self.last_snapshot_gen = snap.generation;
        self.order_dirty = false;
        self.projection = CachedTerminalProjection {
            snapshot: snap,
            ordered_shell_indices: ordered,
            is_multi_pane,
        };
    }

    /// PERF-05: Synchronizes cached UI projection & `HashMap<TerminalId, Entity<TerminalCanvasView>>`
    /// ONLY when `TerminalRegistrySnapshot::generation` or custom sidebar order changed.
    pub(super) fn sync_projection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let snap = {
            let Ok(reg) = self.ctx.terminal_registry.read() else {
                return;
            };
            reg.registry_snapshot()
        };

        if self.last_snapshot_gen == snap.generation && !self.order_dirty {
            return;
        }

        self.apply_snapshot_to_projection(snap);

        let snapshot_ref = Arc::clone(&self.projection.snapshot);
        self.canvases
            .retain(|tid, _| snapshot_ref.shell_index_by_id.contains_key(tid));

        let theme = self.ctx.theme();
        for sum in &snapshot_ref.shells {
            let tid = &sum.id;
            let current_pty = self
                .ctx
                .terminal_registry
                .read()
                .ok()
                .and_then(|r| r.pty_session(tid));
            let current_ptr = current_pty
                .as_ref()
                .map(Arc::as_ptr)
                .map(|p| p as usize)
                .unwrap_or(0);

            if let Some(slot) = self.canvases.get_mut(tid) {
                if slot.pty_ptr != current_ptr
                    && let Some(pty) = current_pty
                {
                    let cell_n = Arc::clone(&slot.notify);
                    let panel_n = Arc::clone(&self.panel_vt_notify);
                    pty.set_notifier(Some(Arc::new(move || {
                        cell_n.notify_one();
                        panel_n.notify_one();
                    })));
                    slot.pty_ptr = current_ptr;
                }
                continue;
            }

            let cell_notify = Arc::new(Notify::new());
            if let Some(pty) = current_pty {
                let cell_n = Arc::clone(&cell_notify);
                let panel_n = Arc::clone(&self.panel_vt_notify);
                pty.set_notifier(Some(Arc::new(move || {
                    cell_n.notify_one();
                    panel_n.notify_one();
                })));
            }

            let mut config = TerminalCanvasConfig::shell_panel();
            config.auto_open_urls = false;
            let theme_ctx = Arc::clone(&self.ctx);
            let drag_flag = Arc::clone(&self.ctx.is_dragging_sash);
            let reg_arc = Arc::clone(&self.ctx.terminal_registry);
            let canvas_notify = Arc::clone(&cell_notify);
            let tid_owned = tid.clone();

            let entity = cx.new(|c_cx| {
                TerminalCanvasView::new(tid_owned, reg_arc, canvas_notify, config, theme, c_cx)
                    .with_theme_provider(Arc::new(move || theme_ctx.theme()))
                    .with_dragging_sash_flag(drag_flag)
            });

            let tid_sub = tid.clone();
            let sub = cx.subscribe_in(
                &entity,
                window,
                move |this, _emitter, event: &TerminalCanvasEvent, window, cx| {
                    this.handle_canvas_event(&tid_sub, event, window, cx);
                },
            );

            self.canvases.insert(
                tid.clone(),
                CanvasSlot {
                    entity,
                    notify: cell_notify,
                    pty_ptr: current_ptr,
                    _sub: sub,
                },
            );
        }

        if self.find.open {
            self.find_recompute_matches(false, cx);
        }
    }

    fn handle_canvas_event(
        &mut self,
        tid: &TerminalId,
        event: &TerminalCanvasEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match event {
            TerminalCanvasEvent::Focused => {
                if !self.is_terminal_surface_visible()
                    || !self.canvases.get(tid).is_some_and(|slot| {
                        slot.entity.read(cx).focus_handle(cx).is_focused(window)
                    })
                {
                    return;
                }
                self.sync_projection(window, cx);
                self.ctx.set_focused_target(FocusTarget::BottomPanel);
                if let Some(&idx) = self.projection.snapshot.shell_index_by_id.get(tid)
                    && let Some(sum) = self.projection.snapshot.shells.get(idx)
                {
                    if let Some(cell) = sum.attached_cell
                        && self.focused_cell != cell
                    {
                        self.focused_cell = cell;
                        cx.notify();
                    }
                    if sum.unread_output
                        && let Ok(mut reg) = self.ctx.terminal_registry.write()
                    {
                        let _ = reg.mark_seen(tid);
                    }
                }
            }
            TerminalCanvasEvent::Blurred => {}
            TerminalCanvasEvent::ScrollbackCleared => {
                self.invalidate_find_after_clear(tid, cx);
            }
            TerminalCanvasEvent::FindRequested => {
                if !self.is_terminal_surface_visible()
                    || !self.canvases.get(tid).is_some_and(|slot| {
                        slot.entity.read(cx).focus_handle(cx).is_focused(window)
                    })
                {
                    return;
                }
                self.sync_projection(window, cx);
                if let Some(cell) = self.projection.snapshot.get(tid).and_then(|s| s.attached_cell) {
                    self.focused_cell = cell;
                    self.open_find(window, cx);
                }
            }
            TerminalCanvasEvent::UrlClicked(url) => {
                TerminalLinkResolver::open_external_url(url.clone());
            }
            TerminalCanvasEvent::FileLinkClicked {
                raw_path,
                line_1based,
                col_1based,
            } => {
                if let Some(&idx) = self.projection.snapshot.shell_index_by_id.get(tid)
                    && let Some(sum) = self.projection.snapshot.shells.get(idx)
                {
                    self.link_resolver.open_file_link(
                        Arc::clone(&self.ctx),
                        sum.host.clone(),
                        sum.cwd.clone(),
                        raw_path.clone(),
                        *line_1based,
                        *col_1based,
                    );
                }
            }
            TerminalCanvasEvent::ContextMenuRequested {
                position,
                has_selection,
            } => {
                if !self.is_terminal_surface_visible() {
                    return;
                }
                self.sync_projection(window, cx);
                if let Some(cell_index) = self
                    .projection
                    .snapshot
                    .shell_index_by_id
                    .get(tid)
                    .and_then(|&idx| self.projection.snapshot.shells.get(idx))
                    .and_then(|s| s.attached_cell)
                {
                    self.open_cell_context_menu(cell_index, tid.clone(), *has_selection, *position, cx);
                }
            }
        }
    }
}

impl Render for TerminalGridView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if let Some(directory) = self.ctx.take_pending_terminal_directory() {
            self.auto_spawned = true;
            self.spawn_terminal_in_directory(directory, window, cx);
        }

        self.sync_projection(window, cx);

        if !self.auto_spawned {
            self.auto_spawned = true;
            if self.projection.snapshot.shells.is_empty() {
                let panel_focused = self.focus_handle.is_focused(window);
                self.spawn_smart_terminal_in_cell(Some(0), panel_focused, window, cx);
            }
        }

        let focus_seq = self.ctx.focus_terminal_seq();
        if focus_seq != self.last_focus_seq {
            self.last_focus_seq = focus_seq;
            self.focus_active_terminal(window, cx);
        }

        self.sync_find_target(cx);

        let t = self.ctx.theme();
        let is_maximized = self.is_panel_maximized(window);
        let active_tab = self.ctx.bottom_panel_tab();
        let panel_has_focus = window.is_window_active()
            && (self.focus_handle.is_focused(window)
                || self
                    .active_canvas_focus_handle(cx)
                    .is_some_and(|fh| fh.is_focused(window)));

        let panel_zoom = crate::theme::zoom_from_window(window).clamp(0.5, 3.0);
        let panel_w_logical = self.root_width_px() / panel_zoom;
        let show_tabs_sidebar = active_tab == BottomPanelTab::Terminal
            && self.projection.snapshot.shells.len() > 1
            && !self.tabs_sidebar_collapsed
            && panel_w_logical >= 420.0;

        let root_bounds_slot = Arc::clone(&self.root_bounds);
        let root_bounds_reg = self.ctx.bounds_registry.clone();
        let root_weak = cx.entity().downgrade();

        let mut root = div()
            .id("bottom-panel-root")
            .debug_selector(|| "bottom-panel-root".to_owned())
            .when(active_tab == BottomPanelTab::Terminal, |el| el.key_context("Terminal"))
            .relative()
            .track_focus(&self.focus_handle)
            .on_action(cx.listener(Self::on_action_clear))
            .on_action(cx.listener(Self::on_action_new_terminal))
            .on_key_down(cx.listener(Self::handle_panel_key_down))
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(t.panel_bg))
            .font(ui_font())
            .child(
                canvas(
                    move |bounds, window, cx| {
                        root_bounds_reg.record_bounds("bottom-panel-root", bounds);
                        let new_w = f32::from(bounds.size.width);
                        let new_h = f32::from(bounds.size.height);
                        let size_changed = root_bounds_slot.lock().ok().is_some_and(|mut slot| {
                            let changed = slot.is_none_or(|prev| {
                                (f32::from(prev.size.width) - new_w).abs() > 1.0
                                    || (f32::from(prev.size.height) - new_h).abs() > 1.0
                            });
                            *slot = Some(bounds);
                            changed
                        });
                        if size_changed {
                            let weak = root_weak.clone();
                            window.defer(cx, move |_w, cx| {
                                let _ = weak.update(cx, |_, cx| cx.notify());
                            });
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .inset_0(),
            )
            .child(self.render_panel_header(is_maximized, window, cx));

        match active_tab {
            BottomPanelTab::Problems => {
                root = root.child(render_problems_panel(self, cx));
            }
            BottomPanelTab::Output => {
                root = root.child(render_output_panel(self, cx));
            }
            BottomPanelTab::Terminal => {
                let mut body = div()
                    .flex_1()
                    .w_full()
                    .min_h_0()
                    .flex()
                    .flex_row()
                    .child(self.render_grid_container(cx));

                if show_tabs_sidebar {
                    body = body.child(self.render_tabs_sidebar(panel_has_focus, cx));
                }
                root = root.child(body);
            }
        }

        if self.grid_menu_open {
            root = root.child(gpui::deferred(self.render_grid_popover(window, cx)));
        }

        if let Some(menu) = self.context_menu.clone() {
            root = root.child(gpui::deferred(
                self.render_terminal_context_menu(&menu, window, cx),
            ));
        } else {
            self.context_menu_nav.mark_closed();
        }

        root
    }
}
