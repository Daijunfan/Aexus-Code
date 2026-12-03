//! IDE session list for the project selected in Explorer.

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::Arc;

use aexus_contract::{
    ActiveSessionSnapshot, EngineKind, SessionId, SessionSummary, WorkspaceFolder, WorkspaceId,
};
use gpui::prelude::*;
use gpui::{
    AnyElement, App, Context, Entity, FocusHandle, Focusable, KeyDownEvent, ListAlignment,
    ListState, Pixels, Point, Subscription, Task, Window, div, list, px,
};

use crate::assets::icon;
use crate::components::scrollbar::render_scrollbar_for_list;
use crate::components::{ContextMenuNav, NativeTextInput, TextInputEvent, TextInputOptions};
use crate::event_bridge::spawn_ui_event_listener;
use crate::state::{FocusTarget, OverlaySlot, UiRefreshEvent, WorkbenchContext};
use crate::theme::{ThemePalette, sp, ui_font, zoom_from_window};
use crate::ui_utils::contains_ascii_ci;

use super::{
    InlineRenameSlot, bounds_probe, render_primary_cta_button, sort_sessions_stable,
    sync_list_if_changed,
};

#[derive(Clone)]
pub(super) enum IdeLauncherMenu {
    EngineLauncher(Point<Pixels>),
    HeaderMore(Point<Pixels>),
    RowContext { session: Box<SessionSummary>, anchor: Point<Pixels> },
}

struct ProjectSessionRows {
    workspace_id: WorkspaceId,
    workspaces: Vec<WorkspaceFolder>,
    catalog: Arc<[SessionSummary]>,
    rows: Option<Arc<[SessionSummary]>>,
    _task: Task<()>,
}

/// Flat, filterable session list with per-project ordering.
pub struct IdeSessionsLauncherView {
    pub(super) ctx: Arc<WorkbenchContext>,
    pub(super) focus_handle: FocusHandle,
    pub(super) filter_input: Entity<NativeTextInput>,
    _filter_sub: Subscription,
    search_query: String,
    pub(super) engine_filter: Option<EngineKind>,
    workspace_id: Option<WorkspaceId>,
    project_rows: Option<ProjectSessionRows>,
    pub(super) show_hidden: bool,
    pub(super) selected_sessions: HashSet<SessionId>,
    pub(super) selection_anchor: Option<SessionId>,
    pub(super) visible_session_order: Vec<SessionId>,
    pub(super) list_state: ListState,
    pub(super) list_structure_sig: u64,
    last_zoom: f32,
    pub(super) rename: InlineRenameSlot,
    pub(super) menu_nav: ContextMenuNav,
    pub(super) active_menu: Option<IdeLauncherMenu>,
}

impl Focusable for IdeSessionsLauncherView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl IdeSessionsLauncherView {
    pub fn new(ctx: Arc<WorkbenchContext>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (focus_handle, menu_nav) = (cx.focus_handle(), ContextMenuNav::new(cx));
        let (theme, ctx_theme) = (ctx.theme(), Arc::clone(&ctx));

        let filter_opts = TextInputOptions::new("ide-sessions-filter-input")
            .debug_selector("ide-sessions-filter-input")
            .placeholder("Filter sessions…")
            .leading_icon(icon::SEARCH)
            .height_px(20.0)
            .radius_px(4.0)
            .show_clear_button(true);
        let filter_input = cx.new(|cx| {
            NativeTextInput::new(filter_opts, theme, cx)
                .with_theme_provider(Arc::new(move || ctx_theme.theme()))
        });
        let filter_sub = cx.subscribe_in(
            &filter_input,
            window,
            |this, _, ev: &TextInputEvent, window, cx| match ev {
                TextInputEvent::Changed(text) => {
                    this.search_query = text.clone();
                    this.list_state.reset(0);
                    this.list_structure_sig = 0;
                    cx.notify();
                }
                TextInputEvent::Cancelled => {
                    this.search_query.clear();
                    this.filter_input.update(cx, |inp, cx| inp.clear(cx));
                    window.focus(&this.focus_handle);
                    this.list_state.reset(0);
                    this.list_structure_sig = 0;
                    cx.notify();
                }
                _ => {}
            },
        );

        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::SessionChanged
                        | UiRefreshEvent::ActiveSessionsChanged
                        | UiRefreshEvent::AgentPtyChanged(_)
                        | UiRefreshEvent::SessionLifecycleChanged { .. }
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::WorkspaceSelectionChanged
                        | UiRefreshEvent::HostsChanged
                        | UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::ZoomChanged(_)
                )
            },
            |view, _, cx| view.refresh(cx),
        );

        Self {
            ctx,
            focus_handle,
            filter_input,
            _filter_sub: filter_sub,
            search_query: String::new(),
            engine_filter: None,
            workspace_id: None,
            project_rows: None,
            show_hidden: false,
            selected_sessions: HashSet::new(),
            selection_anchor: None,
            visible_session_order: Vec::new(),
            list_state: ListState::new(0, ListAlignment::Top, px(240.0)),
            list_structure_sig: 0,
            last_zoom: 1.0,
            rename: InlineRenameSlot::default(),
            menu_nav,
            active_menu: None,
        }
    }

    pub(super) fn suppress_tooltips(&self) -> bool {
        self.active_menu.is_some() || self.ctx.workbench_overlay().is_some()
    }

    pub fn focus_handle(&self) -> FocusHandle {
        self.focus_handle.clone()
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        cx.notify();
    }

    pub(super) fn open_session_with_notice(&self, sid: SessionId) {
        if let Err(err) = self.ctx.open_or_focus_agent_session_tab(sid) {
            self.ctx.set_status_notice(format!("Failed to open session: {err}"), true);
        }
    }

    pub(super) fn trigger_rescan(&self) {
        if let Some(workspace) = self.ctx.current_workspace() {
            self.ctx.trigger_scoped_discovery(workspace.root.host, workspace.root.path, true);
        }
    }

    fn sync_project_rows(&mut self, workspace: Option<&WorkspaceFolder>, cx: &mut Context<Self>) {
        let Some(workspace) = workspace else {
            self.project_rows = None;
            return;
        };
        let catalog = self.ctx.cached_sessions();
        let workspaces = self.ctx.workspaces();
        if self.project_rows.as_ref().is_some_and(|cached| {
            cached.workspace_id == workspace.id
                && Arc::ptr_eq(&cached.catalog, &catalog)
                && cached.workspaces.len() == workspaces.len()
                && cached.workspaces.iter().zip(&workspaces).all(|(a, b)| a.id == b.id && a.root == b.root)
        }) {
            return;
        }

        let rows = self.project_rows.as_ref()
            .filter(|cached| cached.workspace_id == workspace.id)
            .and_then(|cached| cached.rows.clone());
        let workspace_id = workspace.id.clone();
        let target = workspace_id.clone();
        let expected_workspace = workspace_id.clone();
        let expected_catalog = Arc::clone(&catalog);
        let expected_folders = workspaces.clone();
        let source = Arc::clone(&catalog);
        let folders = workspaces.clone();
        let runtime = self.ctx.tokio_rt.clone();
        let task = cx.spawn(async move |view, cx| {
            let rows = runtime.spawn_blocking(move || {
                let mut locations = HashMap::new();
                source.iter().filter(|session| {
                    *locations.entry((&session.host, session.cwd.as_str(), session.workspace_id.as_ref()))
                        .or_insert_with(|| {
                            WorkbenchContext::match_workspace_index(
                                &folders, &session.host, &session.cwd, session.workspace_id.as_ref(),
                            ).is_some_and(|index| folders[index].id == target)
                        })
                }).cloned().collect::<Vec<_>>()
            }).await.unwrap_or_default();
            let _ = view.update(cx, |view, cx| {
                if let Some(cached) = view.project_rows.as_mut()
                    && cached.workspace_id == expected_workspace
                    && Arc::ptr_eq(&cached.catalog, &expected_catalog)
                    && cached.workspaces.len() == expected_folders.len()
                    && cached.workspaces.iter().zip(&expected_folders).all(|(a, b)| a.id == b.id && a.root == b.root)
                {
                    cached.rows = Some(Arc::from(rows));
                    cx.notify();
                }
            });
        });
        self.project_rows = Some(ProjectSessionRows {
            workspace_id, workspaces, catalog, rows, _task: task,
        });
    }

    fn matches_filters(&self, s: &SessionSummary, q: &str, project_name: &str) -> bool {
        if self.engine_filter.is_some_and(|e| s.engine != e) {
            return false;
        }
        if q.is_empty() {
            return true;
        }
        contains_ascii_ci(s.effective_title(), q)
            || contains_ascii_ci(s.engine.display_name(), q)
            || contains_ascii_ci(project_name, q)
            || contains_ascii_ci(&s.cwd, q)
    }

    fn sync_workspace(&mut self, workspace: Option<&WorkspaceFolder>) {
        let workspace_id = workspace.map(|ws| &ws.id);
        if self.workspace_id.as_ref() != workspace_id {
            self.workspace_id = workspace_id.cloned();
            self.selected_sessions.clear();
            self.selection_anchor = None;
            self.active_menu = None;
            self.menu_nav.mark_closed();
            self.rename = InlineRenameSlot::default();
            self.list_state.reset(0);
            self.list_structure_sig = 0;
            if let Some(ws) = workspace {
                self.ctx.trigger_scoped_discovery(ws.root.host.clone(), ws.root.path.clone(), false);
            }
        }
    }

    fn sync_list_state(&mut self, rows: &[SessionSummary], zoom: f32) {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        rows.len().hash(&mut h);
        for session in rows {
            session.id.hash(&mut h);
        }
        sync_list_if_changed(
            &self.list_state,
            &mut self.list_structure_sig,
            &mut self.last_zoom,
            h.finish(),
            rows.len(),
            zoom,
        );
    }

    pub(super) fn start_inline_rename(
        &mut self,
        session_id: SessionId,
        current_title: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.rename.start(
            "ide-session-rename-input",
            session_id,
            current_title,
            &self.ctx,
            window,
            cx,
            |this| {
                this.rename.focus_acquired = true;
                this.rename.pending_focus = false;
            },
            |this| this.rename.focus_acquired,
            |this, val, window, cx| {
                if this.rename.finish(val, &this.ctx, &this.focus_handle, window) {
                    cx.notify();
                }
            },
        );
        cx.notify();
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = ev.keystroke.key.as_str();
        if key == "escape" && self.active_menu.is_some() {
            cx.stop_propagation();
            self.active_menu = None;
            window.focus(&self.focus_handle);
            cx.notify();
            return;
        }
        let modifiers = ev.keystroke.modifiers;
        if self.rename.is_active()
            || self.active_menu.is_some()
            || modifiers.platform || modifiers.control || modifiers.alt
            || self.ctx.workbench_overlay().is_some()
            || self.filter_input.read(cx).is_focused(window)
            || !matches!(key, "up" | "down" | "enter" | "f2")
        {
            return;
        }
        let items = &self.visible_session_order;
        if items.is_empty() {
            return;
        }
        let anchor_id = self
            .selection_anchor
            .as_ref()
            .filter(|id| self.selected_sessions.contains(*id) && items.contains(*id))
            .or_else(|| items.iter().find(|id| self.selected_sessions.contains(*id)));
        let cur = anchor_id.and_then(|id| items.iter().position(|item| item == id));
        match key {
            "down" | "up" => {
                cx.stop_propagation();
                let next = match (cur, key == "down") {
                    (None, true) => 0,
                    (None, false) => items.len() - 1,
                    (Some(p), true) => (p + 1) % items.len(),
                    (Some(p), false) => (p + items.len() - 1) % items.len(),
                };
                let sid = items[next].clone();
                self.selected_sessions.clear();
                self.selected_sessions.insert(sid.clone());
                self.selection_anchor = Some(sid);
                self.list_state.scroll_to_reveal_item(next);
                cx.notify();
            }
            "enter" if cur.is_some() => {
                cx.stop_propagation();
                self.open_session_with_notice(items[cur.unwrap()].clone());
                cx.notify();
            }
            "f2" if cur.is_some() => {
                cx.stop_propagation();
                let sid = &items[cur.unwrap()];
                if let Some(session) = self.ctx.cached_sessions().iter().find(|s| &s.id == sid) {
                    self.start_inline_rename(sid.clone(), session.effective_title().to_owned(), window, cx);
                }
            }
            _ => {}
        }
    }
}

impl Render for IdeSessionsLauncherView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let workspace = self.ctx.current_workspace();
        self.sync_workspace(workspace.as_ref());
        self.sync_project_rows(workspace.as_ref(), cx);
        let ent_ren = cx.entity().clone();
        self.rename.flush_pending_focus(&self.ctx, window, cx, move |cx| {
            ent_ren.update(cx, |this, _| {
                this.rename.focus_acquired = true;
            });
        });

        let palette = ThemePalette::from_tokens(self.ctx.theme());
        let mut rows: Vec<SessionSummary> = self.project_rows.as_ref()
            .and_then(|cached| cached.rows.as_ref())
            .map(|rows| rows.iter().filter(|s| self.show_hidden || !s.hidden).cloned().collect())
            .unwrap_or_default();
        let engine_chips = self.render_engine_chips(&rows, &palette, cx);
        let scope_key = workspace.as_ref().map(|ws| format!("ws:{}", ws.id.as_str()));
        if let (Some(ws), Some(scope_key)) = (&workspace, &scope_key) {
            let q = self.search_query.trim();
            rows.retain(|s| self.matches_filters(s, q, &ws.name));
            sort_sessions_stable(&mut rows, &self.ctx.session_order_for_scope(scope_key));
        }
        let active_map: HashMap<SessionId, ActiveSessionSnapshot> = self
            .ctx
            .list_active_sessions()
            .into_iter()
            .map(|s| (s.session_id.clone(), s))
            .collect();
        self.visible_session_order = rows.iter().map(|s| s.id.clone()).collect();
        let visible: HashSet<&SessionId> = self.visible_session_order.iter().collect();
        self.selected_sessions.retain(|id| visible.contains(id));
        if self.selection_anchor.as_ref().is_some_and(|id| !self.selected_sessions.contains(id)) {
            self.selection_anchor = self.visible_session_order.iter()
                .find(|id| self.selected_sessions.contains(*id)).cloned();
        }
        self.sync_list_state(&rows, zoom_from_window(window));
        let is_panel_focused = self.focus_handle.is_focused(window) && window.is_window_active();

        let body: AnyElement = if let Some(scope_key) = scope_key.filter(|_| !rows.is_empty()) {
            let (rows_rc, active_rc, entity) = (Arc::new(rows), Arc::new(active_map), cx.entity());
            let list_el = list(self.list_state.clone(), move |ix, _, cx| {
                let Some(session) = rows_rc.get(ix) else { return div().into_any_element() };
                entity.update(cx, |this, cx| this.render_session_row(
                    session, &scope_key, active_rc.get(&session.id), &palette, is_panel_focused, cx,
                ))
            })
            .size_full();
            div()
                .relative().flex_1().min_h_0().w_full().flex().flex_col().overflow_hidden()
                .child(list_el)
                .child(render_scrollbar_for_list(palette.tokens, &self.list_state))
                .into_any_element()
        } else {
            let filtered = !self.search_query.trim().is_empty() || self.engine_filter.is_some();
            let message = if workspace.is_none() {
                "Select a project in Explorer to see its sessions."
            } else if self.project_rows.as_ref().is_some_and(|cached| cached.rows.is_none()) {
                "Loading sessions…"
            } else if filtered {
                "No matching AI sessions."
            } else {
                "No AI sessions for this project."
            };
            let e_cta = cx.entity();
            div()
                .flex_1().w_full().px(sp(8.0)).flex().flex_col().items_center().justify_center().gap(sp(8.0))
                .child(div().text_size(sp(12.5)).text_color(palette.text_muted()).child(message))
                .when(workspace.is_some(), |el| el.child(render_primary_cta_button(
                    "ide-sessions-empty-start-btn", "New Session", &palette,
                    move |pos, window, cx| e_cta.update(cx, |v, cx| {
                        v.active_menu = Some(IdeLauncherMenu::EngineLauncher(pos));
                        window.focus(&v.focus_handle);
                        v.ctx.set_focused_target(FocusTarget::RightSidebar);
                        cx.notify();
                    }),
                )))
                .into_any_element()
        };

        let match_count = self.visible_session_order.len();
        let mut root = div()
            .id("ide-right-sessions-launcher").debug_selector(|| "ide-right-sessions-launcher".to_owned())
            .relative().size_full().min_h_0().bg(palette.sidebar_bg()).font(ui_font())
            .flex().flex_col().track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .child(bounds_probe(self.ctx.bounds_registry.clone(), "ide-right-sessions-launcher"))
            .child(self.render_header(workspace.is_some(), &palette, cx))
            .child(self.render_filter_bar(match_count, &palette))
            .child(engine_chips)
            .child(body);

        let active_menu_el = self.render_active_menu(&palette, window, cx);
        self.ctx
            .occlusion
            .set_slot(OverlaySlot::RightSidebarMenu, active_menu_el.is_some());
        if let Some(menu) = active_menu_el {
            root = root.child(gpui::deferred(menu));
        }
        root
    }
}

impl Drop for IdeSessionsLauncherView {
    fn drop(&mut self) {
        self.ctx
            .occlusion
            .set_slot(OverlaySlot::RightSidebarMenu, false);
    }
}
