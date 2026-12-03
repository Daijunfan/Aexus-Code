//! ADE Right Sidebar (`AdeActiveSessionsView`) — **ALL ACTIVE SESSIONS** across every project,
//! every host (local + remote SSH), and all 8 coding agent engines (`ux_spec.md` §4.2).
//!
//! Completely distinct from IDE's right sidebar (`IdeSessionsLauncherView`):
//! - `35px` borderless header: `ACTIVE SESSIONS` + `+`, Group toggle, `⋯`
//! - `24px` VS Code panel-style filter tabs (`2px` bottom accent underline, ZERO pills):
//!   `All (N)` | `Running (N)` | `Waiting (N)` | `Idle (N)`
//! - `22px` group headers (`WAITING FOR INPUT`, `RUNNING`, `IDLE / READY`, `EXITED` + crisp VS Code badge)
//! - Full-width `40px` compact 2-line rows (`1px` bottom hairline, ZERO floating rounded cards!),
//!   live host/project/PID/CTX/status/elapsed metadata, 1Hz breathing running indicator,
//!   100% WCAG high-contrast selected rows (`#04395E` Dark / `#0060C0` Light), and conditionally
//!   mounted hover action buttons (ZERO dead buttons, ZERO `opacity(0.0)` click-traps!).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::time::Duration;

use aexus_contract::{ActiveSessionActivity, ActiveSessionSnapshot, CenterViewKind, HostId, SessionId};
use aexus_design::ColorRgba;
use gpui::prelude::*;
use gpui::{
    AnyElement, App, AsyncApp, ClickEvent, Context, FocusHandle, Focusable, FontWeight,
    KeyDownEvent, ListAlignment, ListState, MouseButton, MouseDownEvent, Pixels, Point,
    SharedString, Subscription, Task, Window, div, list, px,
};

use crate::assets::{chrome_tooltip_live, color_svg_icon, engine_icon_path, icon, os_icon_path};
use crate::components::ContextMenuNav;
use crate::components::scrollbar::render_scrollbar_for_list;
use crate::event_bridge::spawn_ui_event_listener;
use crate::state::{FocusTarget, OverlaySlot, UiRefreshEvent, WorkbenchContext};
use crate::theme::{
    ICON_ROW_PX, ICON_TOOLBAR_PX, ThemePalette, rgba_color, sp, ui_font, zoom_from_window,
};
use crate::ui_utils::format_relative_time_short;

use super::host_monitor::{RemoteHostWatch, load_host_selection};
use super::{
    ADE_FILTER_STRIP_HEIGHT, ADE_SESSION_ROW_HEIGHT, ActiveTier, DragSessionGhost, InlineRenameSlot,
    RIGHT_SIDEBAR_HEADER_HEIGHT, RIGHT_SIDEBAR_SECTION_HEADER_HEIGHT, SelectedRowColors,
    active_tier_visuals, bounds_probe, canonical_host_id, classify_active_tier,
    live_breathing_phase_on, live_icon_button, render_filter_tab, render_header_menu_trigger,
    render_live_status_indicator, render_primary_cta_button, render_vscode_badge,
    resolve_host_alias, resolve_project_label, resolve_workspace_canonical, sync_list_visual_rows,
};

const ACTIVE_SESSION_ORDER_SCOPE: &str = "ade-active-sessions";

struct DragActiveSession {
    session_id: SessionId,
    group: String,
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
enum ActiveFilterTab {
    #[default]
    All,
    Running,
    Waiting,
    Idle,
    Exited,
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
enum ActiveGroupMode {
    #[default]
    ByStatus,
    ByProject,
}

#[derive(Clone)]
enum ActiveListRow {
    GroupHeader {
        key: String,
        label: String,
        suffix: Option<String>,
        count: usize,
    },
    Session(ActiveSessionSnapshot),
}

#[derive(Clone)]
pub(super) enum AdeRightMenu {
    HeaderMore(Point<Pixels>),
    EngineLauncher(Point<Pixels>),
    MonitoredHosts,
    RowContext { session: Box<ActiveSessionSnapshot>, anchor: Point<Pixels> },
}

/// ADE-mode Right Sidebar displaying ALL currently active coding agent sessions globally.
pub struct AdeActiveSessionsView {
    pub(super) ctx: Arc<WorkbenchContext>,
    focus_handle: FocusHandle,
    pub(super) sessions: Vec<ActiveSessionSnapshot>,
    pub(super) monitored_hosts: HashSet<HostId>,
    pub(super) automatic_host_selection: bool,
    pub(super) remote_host_watches: HashMap<HostId, RemoteHostWatch>,
    filter: ActiveFilterTab,
    group_mode: ActiveGroupMode,
    selected_session_id: Option<SessionId>,
    hovered_session_id: Option<SessionId>,
    pub(super) list_state: ListState,
    pub(super) prev_list_rows: Vec<(String, u64)>,
    last_zoom: f32,
    live_ticker_task: Option<Task<()>>,
    window_sub_bound: bool,
    _window_sub: Option<Subscription>,
    rename: InlineRenameSlot,
    pub(super) menu_nav: ContextMenuNav,
    pub(super) active_menu: Option<AdeRightMenu>,
}

impl Focusable for AdeActiveSessionsView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl AdeActiveSessionsView {
    pub fn new(ctx: Arc<WorkbenchContext>, _window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus_handle = cx.focus_handle();
        let menu_nav = ContextMenuNav::new(cx).with_occlusion(Arc::clone(&ctx.occlusion));
        let monitored_hosts = load_host_selection(&ctx);
        let automatic_host_selection = monitored_hosts.is_none();

        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::ActiveSessionsChanged
                        | UiRefreshEvent::AgentPtyChanged(_)
                        | UiRefreshEvent::SessionChanged
                        | UiRefreshEvent::SessionLifecycleChanged { .. }
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::HostsChanged
                        | UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::TerminalChanged
                        | UiRefreshEvent::FocusActiveSessionsRequested
                        | UiRefreshEvent::ZoomChanged(_)
                )
            },
            |view, _, cx| view.refresh(cx),
        );

        let mut view = Self {
            ctx,
            focus_handle,
            sessions: Vec::new(),
            monitored_hosts: monitored_hosts.unwrap_or_default(),
            automatic_host_selection,
            remote_host_watches: HashMap::new(),
            filter: ActiveFilterTab::All,
            group_mode: ActiveGroupMode::ByStatus,
            selected_session_id: None,
            hovered_session_id: None,
            list_state: ListState::new(0, ListAlignment::Top, px(240.0)),
            prev_list_rows: Vec::new(),
            last_zoom: 1.0,
            live_ticker_task: None,
            window_sub_bound: false,
            _window_sub: None,
            rename: InlineRenameSlot::default(),
            menu_nav,
            active_menu: None,
        };
        view.sync_remote_host_watches(cx);
        view.sessions = view.monitored_sessions();
        view
    }

    pub(super) fn suppress_tooltips(&self) -> bool {
        self.active_menu.is_some() || self.ctx.workbench_overlay().is_some()
    }

    pub fn focus_handle(&self) -> FocusHandle {
        self.focus_handle.clone()
    }

    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        self.sync_remote_host_watches(cx);
        self.sessions = self.monitored_sessions();
        if !self.has_live_running_sessions() {
            self.live_ticker_task = None;
        }
        cx.notify();
    }

    /// Returns `true` whenever ANY non-`Exited` active session (PTY, WebView, local external,
    /// or remote SSH external) is present so real-time status & elapsed-time updates stay live.
    fn has_live_running_sessions(&self) -> bool {
        self.sessions
            .iter()
            .any(|s| s.activity != ActiveSessionActivity::Exited)
    }

    fn has_actively_streaming_sessions(&self) -> bool {
        self.sessions
            .iter()
            .any(|s| classify_active_tier(s) == ActiveTier::Running)
    }

    fn needs_fast_ticker(&self) -> bool {
        self.sessions.iter().any(|s| {
            matches!(
                s.activity,
                ActiveSessionActivity::Streaming
                    | ActiveSessionActivity::Starting
                    | ActiveSessionActivity::NeedsAttention
            ) || s.terminal_id.is_some()
        })
    }

    fn compute_elapsed_sig(sessions: &[ActiveSessionSnapshot]) -> u64 {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        let mut any_running = false;
        for s in sessions {
            s.session_id.hash(&mut h);
            s.activity.hash(&mut h);
            s.pid.hash(&mut h);
            if classify_active_tier(s) == ActiveTier::Running {
                any_running = true;
            }
            format_relative_time_short(s.started_at_ms.max(s.last_activity_at_ms)).hash(&mut h);
        }
        if any_running {
            live_breathing_phase_on().hash(&mut h);
        }
        h.finish()
    }

    /// Lightweight refresh ticker while live active sessions exist — including when the user is
    /// actively driving an external Antigravity / Codex / Claude / OpenCode window side-by-side
    /// (`terminal_id == None` & `!window.is_window_active()`). Stops completely (`0.0%` CPU) when
    /// zero active sessions are present.
    fn sync_live_ticker(&mut self, window: &Window, cx: &mut Context<Self>) {
        if !self.has_live_running_sessions() {
            self.live_ticker_task = None;
            return;
        }
        if self.live_ticker_task.is_some() {
            return;
        }
        let win_active = window.is_window_active();
        let initial_interval = if self.needs_fast_ticker() && win_active {
            Duration::from_millis(500)
        } else {
            Duration::from_millis(900)
        };
        let mut last_elapsed_sig = Self::compute_elapsed_sig(&self.sessions);
        self.live_ticker_task = Some(cx.spawn(async move |this, cx: &mut AsyncApp| {
            let mut interval = initial_interval;
            loop {
                cx.background_executor().timer(interval).await;
                let next = this
                    .update(cx, |v, cx| {
                        let sessions = v.monitored_sessions();
                        let elapsed_sig = Self::compute_elapsed_sig(&sessions);
                        if sessions != v.sessions || elapsed_sig != last_elapsed_sig {
                            last_elapsed_sig = elapsed_sig;
                            v.sessions = sessions;
                            cx.notify();
                        }
                        let alive = v.has_live_running_sessions();
                        if !alive {
                            v.live_ticker_task = None;
                            return None;
                        }
                        Some(if v.needs_fast_ticker() {
                            Duration::from_millis(600)
                        } else {
                            Duration::from_millis(1000)
                        })
                    })
                    .ok()
                    .flatten();
                match next {
                    Some(dur) => interval = dur,
                    None => break,
                }
            }
        }));
    }

    /// Opens or switches to `snap` in the Main Area, syncing workspace selection when unlocked
    /// and falling back cleanly to a remote SSH terminal in `(snap.host, snap.cwd)` if an
    /// externally locked remote session cannot spawn a second writer client.
    pub(super) fn open_active_session(&self, snap: &ActiveSessionSnapshot, focus_surface: bool) {
        if self.ctx.focused_workspace_id().is_none()
            && let Some(ws) = resolve_workspace_canonical(
                &self.ctx,
                &snap.host,
                &snap.cwd,
                snap.workspace_id.as_ref(),
            )
        {
            self.ctx.select_workspace(&ws.id);
        }
        let res = if focus_surface {
            self.ctx
                .open_or_focus_agent_session_tab(snap.session_id.clone())
        } else {
            self.ctx
                .open_agent_session_tab_keep_focus(snap.session_id.clone())
        };
        if let Err(err) = res {
            if !snap.host.is_local() && snap.externally_managed {
                self.ctx.open_session_terminal(&snap.host, &snap.cwd);
                let host_lbl = self.monitored_host_label(&snap.host);
                let cwd_disp = if snap.cwd.trim().is_empty() {
                    "~".to_owned()
                } else {
                    snap.cwd.clone()
                };
                self.ctx.set_status_notice(
                    format!("Opened SSH shell on {host_lbl} ({cwd_disp})"),
                    false,
                );
            } else {
                self.ctx
                    .set_status_notice(format!("Failed to open session: {err}"), true);
            }
        }
    }

    fn filter_counts(&self) -> (usize, usize, usize, usize, usize) {
        let (mut run, mut wait, mut idle, mut exited) = (0usize, 0usize, 0usize, 0usize);
        for s in &self.sessions {
            match classify_active_tier(s) {
                ActiveTier::Running => run += 1,
                ActiveTier::NeedsInput => wait += 1,
                ActiveTier::Idle => idle += 1,
                ActiveTier::Exited => exited += 1,
            }
        }
        (self.sessions.len(), run, wait, idle, exited)
    }

    /// Group by project identity across canonicalized hosts, never by a display label that can collide.
    fn project_group(&self, session: &ActiveSessionSnapshot) -> (String, String) {
        if let Some(workspace) = resolve_workspace_canonical(
            &self.ctx,
            &session.host,
            &session.cwd,
            session.workspace_id.as_ref(),
        ) {
            let canon = canonical_host_id(&self.ctx, &workspace.root.host);
            let key = format!("workspace-{:?}", (canon.as_str(), workspace.id.as_str()));
            return (key, workspace.name);
        }
        let canon = canonical_host_id(&self.ctx, &session.host);
        let key = format!("location-{:?}", (canon.as_str(), session.cwd.as_str()));
        let label = resolve_project_label(
            &self.ctx,
            &session.host,
            &session.cwd,
            session.workspace_name.as_deref(),
            session.workspace_id.as_ref(),
        );
        (key, label)
    }

    fn build_flat_rows(&self) -> Vec<ActiveListRow> {
        let mut filtered: Vec<&ActiveSessionSnapshot> = self
            .sessions
            .iter()
            .filter(|s| match self.filter {
                ActiveFilterTab::All => true,
                ActiveFilterTab::Running => classify_active_tier(s) == ActiveTier::Running,
                ActiveFilterTab::Waiting => classify_active_tier(s) == ActiveTier::NeedsInput,
                ActiveFilterTab::Idle => classify_active_tier(s) == ActiveTier::Idle,
                ActiveFilterTab::Exited => classify_active_tier(s) == ActiveTier::Exited,
            })
            .collect();
        if filtered.is_empty() {
            return Vec::new();
        }
        let saved_order = self.ctx.session_order_for_scope(ACTIVE_SESSION_ORDER_SCOPE);
        if !saved_order.is_empty() {
            let positions: HashMap<&str, usize> = saved_order
                .iter()
                .enumerate()
                .map(|(i, id)| (id.as_str(), i))
                .collect();
            filtered.sort_by_key(|session| {
                positions.get(session.session_id.as_str()).copied().unwrap_or(usize::MAX)
            });
        }
        let mut rows = Vec::with_capacity(filtered.len() + 4);
        match self.group_mode {
            ActiveGroupMode::ByStatus => {
                let tiers_present = ActiveTier::ALL_ORDERED
                    .iter()
                    .filter(|&&t| filtered.iter().any(|s| classify_active_tier(s) == t))
                    .count();
                for tier in ActiveTier::ALL_ORDERED {
                    let group: Vec<&ActiveSessionSnapshot> = filtered
                        .iter()
                        .copied()
                        .filter(|s| classify_active_tier(s) == tier)
                        .collect();
                    if group.is_empty() {
                        continue;
                    }
                    if tiers_present > 1 {
                        rows.push(ActiveListRow::GroupHeader {
                            key: format!("status-{tier:?}"),
                            label: tier.section_title().to_owned(),
                            suffix: None,
                            count: group.len(),
                        });
                    }
                    rows.extend(group.into_iter().cloned().map(ActiveListRow::Session));
                }
            }
            ActiveGroupMode::ByProject => {
                let mut by_proj: BTreeMap<(String, String), Vec<ActiveSessionSnapshot>> = BTreeMap::new();
                for s in filtered {
                    let (key, label) = self.project_group(s);
                    by_proj.entry((label, key)).or_default().push(s.clone());
                }
                let mut label_counts = HashMap::new();
                for (label, _) in by_proj.keys() {
                    *label_counts.entry(label.to_uppercase()).or_insert(0usize) += 1;
                }
                for ((label, key), items) in by_proj {
                    let upper = label.to_uppercase();
                    let suffix = if label_counts.get(&upper).copied().unwrap_or(0) > 1 {
                        let first = &items[0];
                        let host = resolve_host_alias(&self.ctx, &first.host)
                            .unwrap_or_else(|| "Local".to_owned());
                        Some(format!("· {host}"))
                    } else {
                        None
                    };
                    rows.push(ActiveListRow::GroupHeader {
                        key,
                        label: upper,
                        suffix,
                        count: items.len(),
                    });
                    rows.extend(items.into_iter().map(ActiveListRow::Session));
                }
            }
        }
        rows
    }

    fn sync_list_state(
        &mut self,
        rows: &[ActiveListRow],
        is_panel_focused: bool,
        compact: bool,
        is_dark: bool,
        pulse_on: bool,
        zoom: f32,
    ) {
        let active_center = self.ctx.active_center_view();
        let host_count = self.monitored_hosts.len();
        let catalog = self.ctx.cached_sessions();
        let catalog_meta: HashMap<&SessionId, (aexus_contract::SessionState, bool, &str, Option<u32>, u8)> =
            catalog
                .iter()
                .map(|s| {
                    let ctx_pct = if s.context_window_tokens > 0 {
                        ((s.context_used_tokens.saturating_mul(100)) / s.context_window_tokens)
                            .min(100) as u8
                    } else {
                        0
                    };
                    (&s.id, (s.state, s.pinned, s.effective_title(), s.pid, ctx_pct))
                })
                .collect();
        let next_rows: Vec<(String, u64)> = rows
            .iter()
            .map(|row| {
                let mut h = std::collections::hash_map::DefaultHasher::new();
                match row {
                    ActiveListRow::GroupHeader {
                        key,
                        label,
                        suffix,
                        count,
                    } => {
                        label.hash(&mut h);
                        suffix.hash(&mut h);
                        count.hash(&mut h);
                        is_dark.hash(&mut h);
                        (format!("hdr:{key}"), h.finish())
                    }
                    ActiveListRow::Session(s) => {
                        let tier = classify_active_tier(s);
                        s.title.hash(&mut h);
                        s.engine.hash(&mut h);
                        s.host.hash(&mut h);
                        s.cwd.hash(&mut h);
                        s.workspace_id.hash(&mut h);
                        s.workspace_name.hash(&mut h);
                        s.runtime_mode.hash(&mut h);
                        s.activity.hash(&mut h);
                        tier.hash(&mut h);
                        if tier == ActiveTier::Running {
                            pulse_on.hash(&mut h);
                        }
                        s.terminal_id.hash(&mut h);
                        s.pid.hash(&mut h);
                        s.externally_managed.hash(&mut h);
                        s.open_in_center_tab.hash(&mut h);
                        s.unread_output.hash(&mut h);
                        s.exit_code.hash(&mut h);
                        self.ctx.is_session_using_webview(&s.session_id).hash(&mut h);
                        catalog_meta.get(&s.session_id).hash(&mut h);
                        format_relative_time_short(s.started_at_ms.max(s.last_activity_at_ms))
                            .hash(&mut h);
                        let is_hov = self.hovered_session_id.as_ref() == Some(&s.session_id);
                        let is_sel = self.selected_session_id.as_ref() == Some(&s.session_id);
                        let is_ren = self.rename.is_renaming(&s.session_id);
                        let is_ctr = matches!(
                            &active_center,
                            CenterViewKind::Session { session_id } if session_id == &s.session_id
                        );
                        (is_hov, is_sel, is_ren, is_ctr, is_panel_focused, compact, is_dark, host_count)
                            .hash(&mut h);
                        (format!("row:{}", s.session_id.as_str()), h.finish())
                    }
                }
            })
            .collect();
        sync_list_visual_rows(
            &self.list_state,
            &mut self.prev_list_rows,
            &mut self.last_zoom,
            next_rows,
            zoom,
        );
    }

    pub(super) fn terminate_tier(&mut self, target: ActiveTier, notify_msg: Option<&str>, cx: &mut Context<Self>) {
        let mut pty_ids: Vec<SessionId> = Vec::new();
        let mut webview_ids: Vec<SessionId> = Vec::new();
        for s in &self.sessions {
            if s.externally_managed || classify_active_tier(s) != target {
                continue;
            }
            if s.terminal_id.is_some() {
                pty_ids.push(s.session_id.clone());
            } else if target == ActiveTier::Idle
                && s.open_in_center_tab
                && self.ctx.is_session_using_webview(&s.session_id)
            {
                webview_ids.push(s.session_id.clone());
            }
        }
        let mut stopped = 0usize;
        let mut failures = Vec::new();
        for sid in &pty_ids {
            match self.ctx.terminate_session_pty(sid) {
                Ok(()) => stopped += 1,
                Err(err) => failures.push(err),
            }
        }
        for sid in &webview_ids {
            self.ctx.close_and_dispose_webview_session(sid);
            stopped += 1;
        }
        let total = pty_ids.len() + webview_ids.len();
        if let Some(first) = failures.first() {
            self.ctx.set_status_notice(
                format!("Stopped {stopped}/{total} sessions; {} failed: {first}", failures.len()),
                true,
            );
        } else if let Some(prefix) = notify_msg
            && stopped > 0
        {
            self.ctx.set_status_notice(format!("{prefix} {stopped} session(s)"), false);
        }
        self.refresh(cx);
    }

    pub(super) fn start_inline_rename(
        &mut self,
        session_id: SessionId,
        current_title: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.rename.start(
            "ade-active-rename-input",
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
                    this.refresh(cx);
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
            self.menu_nav.mark_closed();
            window.focus(&self.focus_handle);
            cx.notify();
            return;
        }
        let modifiers = ev.keystroke.modifiers;
        if self.rename.is_active() || self.active_menu.is_some()
            || modifiers.platform || modifiers.control || modifiers.alt
            || self.ctx.workbench_overlay().is_some()
            || !matches!(key, "up" | "down" | "enter" | "f2")
        {
            return;
        }
        let rows = self.build_flat_rows();
        let sessions: Vec<_> = rows.iter().enumerate().filter_map(|(index, row)| match row {
            ActiveListRow::Session(session) => Some((index, session)),
            _ => None,
        }).collect();
        if sessions.is_empty() {
            return;
        }
        let current = sessions.iter().position(|(_, session)| {
            self.selected_session_id.as_ref() == Some(&session.session_id)
        });
        match key {
            "up" | "down" => {
                cx.stop_propagation();
                let next = match (current, key == "down") {
                    (None, true) => 0,
                    (None, false) => sessions.len() - 1,
                    (Some(i), true) => (i + 1).min(sessions.len() - 1),
                    (Some(i), false) => i.saturating_sub(1),
                };
                let (index, session) = sessions[next];
                self.selected_session_id = Some(session.session_id.clone());
                self.list_state.scroll_to_reveal_item(index);
                cx.notify();
            }
            "enter" => {
                if let Some(i) = current {
                    cx.stop_propagation();
                    let (_, session) = sessions[i];
                    let snap = (*session).clone();
                    self.open_active_session(&snap, true);
                    cx.notify();
                }
            }
            "f2" => {
                if let Some(i) = current {
                    cx.stop_propagation();
                    let (_, session) = sessions[i];
                    self.start_inline_rename(session.session_id.clone(), session.title.clone(), window, cx);
                }
            }
            _ => {}
        }
    }

    pub(super) fn group_action(&self) -> (&'static str, &'static str) {
        match self.group_mode {
            ActiveGroupMode::ByStatus => (icon::LIST_TREE, "Group by Project"),
            ActiveGroupMode::ByProject => (icon::LIST_FLAT, "Group by Status"),
        }
    }

    pub(super) fn toggle_group_mode(&mut self, cx: &mut Context<Self>) {
        self.group_mode = match self.group_mode {
            ActiveGroupMode::ByStatus => ActiveGroupMode::ByProject,
            ActiveGroupMode::ByProject => ActiveGroupMode::ByStatus,
        };
        self.prev_list_rows.clear();
        cx.notify();
    }

    fn render_header(&self, palette: &ThemePalette, compact: bool, cx: &mut Context<Self>) -> AnyElement {
        let theme = palette.tokens;
        let suppress_tips = self.suppress_tooltips();
        let (group_icon, group_tip) = self.group_action();
        let (e_add, e_more) = (cx.entity(), cx.entity());
        let add_btn = render_header_menu_trigger(
            "ade-active-new-btn",
            icon::ADD,
            "New Agent Session…",
            palette,
            &self.ctx,
            suppress_tips,
            move |pos, window, cx| {
                e_add.update(cx, |v, cx| {
                    v.active_menu = Some(AdeRightMenu::EngineLauncher(pos));
                    window.focus(&v.focus_handle);
                    v.ctx.set_focused_target(FocusTarget::RightSidebar);
                    cx.notify();
                });
            },
        );
        let group_btn = live_icon_button(
            "ade-active-group-toggle", group_icon, ICON_TOOLBAR_PX, 22.0, theme.text_primary,
            group_tip, None, &theme, &self.ctx, suppress_tips,
            cx.listener(|this, _, _, cx| this.toggle_group_mode(cx)),
        );
        let more_btn = render_header_menu_trigger(
            "ade-active-more-btn",
            icon::ELLIPSIS,
            "More Actions…",
            palette,
            &self.ctx,
            suppress_tips,
            move |pos, _, cx| {
                e_more.update(cx, |v, cx| { v.active_menu = Some(AdeRightMenu::HeaderMore(pos)); cx.notify(); });
            },
        );

        div()
            .w_full().h(sp(RIGHT_SIDEBAR_HEADER_HEIGHT)).pl(sp(10.0)).pr(sp(8.0)).flex_shrink_0()
            .flex().items_center().justify_between().gap(sp(4.0))
            .child(
                div()
                    .flex_1().min_w_0().truncate()
                    .text_size(sp(11.0)).font_weight(FontWeight::NORMAL)
                    .text_color(palette.text_primary())
                    .child(if compact { "SESSIONS" } else { "ACTIVE SESSIONS" }),
            )
            .child(div().flex_shrink_0().flex().items_center().gap(sp(2.0))
                .child(add_btn).when(!super::narrow_header(&self.ctx), |el| el.child(group_btn)).child(more_btn))
            .into_any_element()
    }

    fn render_filter_strip(&self, palette: &ThemePalette, cx: &mut Context<Self>) -> AnyElement {
        let (all_n, run_n, wait_n, idle_n, exited_n) = self.filter_counts();
        let label = |name: &str, count: usize| if count == 0 { name.to_owned() } else { format!("{name} ({count})") };
        let make_tab = |id, label, target: ActiveFilterTab, with_bounds: bool, cx: &mut Context<Self>| {
            let e = cx.entity();
            render_filter_tab(id, label, self.filter == target, palette, with_bounds.then(|| (self.ctx.bounds_registry.clone(), id)), move |_, cx| {
                e.update(cx, |v, cx| { v.filter = target; v.list_state.reset(0); v.prev_list_rows.clear(); cx.notify(); });
            })
        };
        div()
            .w_full().min_h(sp(ADE_FILTER_STRIP_HEIGHT)).px(sp(4.0)).flex_shrink_0()
            .border_b_1().border_color(palette.border_subtle())
            .flex().flex_wrap().items_center().gap(sp(1.0))
            .child(make_tab("ade-active-filter-all", label("All", all_n), ActiveFilterTab::All, true, cx))
            .child(make_tab("ade-active-filter-running", label("Running", run_n), ActiveFilterTab::Running, false, cx))
            .child(make_tab("ade-active-filter-waiting", label("Waiting", wait_n), ActiveFilterTab::Waiting, false, cx))
            .child(make_tab("ade-active-filter-idle", label("Idle", idle_n), ActiveFilterTab::Idle, false, cx))
            .when(exited_n > 0 || self.filter == ActiveFilterTab::Exited, |el| {
                el.child(make_tab("ade-active-filter-exited", label("Exited", exited_n), ActiveFilterTab::Exited, false, cx))
            })
            .into_any_element()
    }

    fn render_session_row(
        &self,
        snap: &ActiveSessionSnapshot,
        palette: &ThemePalette,
        is_panel_focused: bool,
        compact: bool,
        pulse_on: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (theme, is_dark, sid) = (palette.tokens, palette.is_dark, snap.session_id.clone());
        let is_center_active = matches!(
            self.ctx.active_center_view(),
            CenterViewKind::Session { session_id } if session_id == sid
        );
        let is_hovered = self.hovered_session_id.as_ref() == Some(&sid);
        let is_selected = self.selected_session_id.as_ref() == Some(&sid);
        let sel_colors = SelectedRowColors::resolve(is_selected, is_panel_focused, is_dark);
        let brand_icon_dark = sel_colors.map_or(is_dark, |c| c.use_dark_brand_icon);

        let tier = classify_active_tier(snap);
        let (dot_col, status_label, _amber_preview) = active_tier_visuals(snap, &theme);

        let catalog_summary = self
            .ctx
            .cached_sessions()
            .iter()
            .find(|s| s.id == sid)
            .cloned();
        let effective_pid = snap.pid.or_else(|| {
            catalog_summary
                .as_ref()
                .and_then(|s| s.pid.or_else(|| self.ctx.session_manager.external_session_pid(s)))
        });
        let ctx_pct: Option<u64> = catalog_summary
            .as_ref()
            .filter(|s| s.context_window_tokens > 0 && s.context_used_tokens > 0)
            .map(|s| ((s.context_used_tokens.saturating_mul(100)) / s.context_window_tokens).min(100));

        let (project_key, proj) = self.project_group(snap);
        let group = match self.group_mode {
            ActiveGroupMode::ByStatus => format!("status-{tier:?}"),
            ActiveGroupMode::ByProject => project_key,
        };
        let elapsed = format_relative_time_short(snap.started_at_ms.max(snap.last_activity_at_ms));
        let remote_alias = resolve_host_alias(&self.ctx, &snap.host);
        let mut tip_text = match &remote_alias {
            Some(alias) if !alias.is_empty() => format!(
                "{} — {proj} · {alias} · {} · {status_label} ({elapsed})",
                snap.title,
                snap.engine.display_name()
            ),
            _ => format!(
                "{} — {proj} · {} · {status_label} ({elapsed})",
                snap.title,
                snap.engine.display_name()
            ),
        };
        if let Some(pid) = effective_pid {
            tip_text.push_str(&format!(" · PID {pid}"));
        }
        if let Some(pct) = ctx_pct {
            tip_text.push_str(&format!(" · CTX {pct}%"));
        }
        if !snap.cwd.trim().is_empty() {
            tip_text.push_str(&format!("\n{}", snap.cwd));
        }
        if snap.externally_managed {
            if let Some(ref alias) = remote_alias {
                tip_text.push_str(&format!(
                    " · Live {} session on {alias}",
                    snap.engine.display_name()
                ));
            } else {
                tip_text.push_str(&format!(
                    " · Live external {} session",
                    snap.engine.display_name()
                ));
            }
        }

        let row_sel = format!("ade-active-row-{}", sid.as_str());
        let row_bg = if is_selected {
            Some(if is_panel_focused {
                palette.list_active_selection_bg()
            } else {
                palette.list_inactive_selection_bg()
            })
        } else if is_hovered {
            Some(palette.list_hover_bg())
        } else {
            None
        };

        let is_renaming = self.rename.is_renaming(&sid);
        let title_fg = if let Some(sel) = sel_colors {
            rgba_color(sel.primary_fg)
        } else if is_center_active || tier == ActiveTier::Running {
            palette.text_strong()
        } else {
            palette.text_primary()
        };
        let hover_btn_col = sel_colors.map_or(theme.text_primary, |c| c.icon_fg);

        // ZERO `opacity(0.0)` click-traps & ZERO dead buttons: mount ONLY real valid actions!
        let suppress_tips = self.suppress_tooltips();
        let has_managed_pty = snap.terminal_id.is_some() && !snap.externally_managed;
        let is_open_webview = !has_managed_pty
            && !snap.externally_managed
            && snap.open_in_center_tab
            && self.ctx.is_session_using_webview(&sid);

        let top_right: AnyElement = if is_hovered && !compact && !is_renaming {
            let mut ctrl = div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(sp(2.0))
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());

            if has_managed_pty {
                let (s_int, s_rest, s_term) = (sid.clone(), sid.clone(), sid.clone());
                if tier == ActiveTier::Running {
                    ctrl = ctrl.child(live_icon_button(
                        SharedString::from(format!("ade-act-int-{}", sid.as_str())),
                        icon::DEBUG_STOP,
                        ICON_ROW_PX,
                        20.0,
                        hover_btn_col,
                        "Interrupt (Ctrl+C)",
                        None,
                        &theme,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, _, _, cx| {
                            if let Err(err) = this.ctx.interrupt_session(&s_int) {
                                this.ctx.set_status_notice(format!("Interrupt failed: {err}"), true);
                            }
                            this.refresh(cx);
                        }),
                    ));
                }
                ctrl = ctrl
                    .child(live_icon_button(
                        SharedString::from(format!("ade-act-restart-{}", sid.as_str())),
                        icon::DEBUG_RESTART,
                        ICON_ROW_PX,
                        20.0,
                        hover_btn_col,
                        "Restart / Resume Session",
                        None,
                        &theme,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, _, _, cx| {
                            if let Err(err) = this.ctx.restart_session_pty(&s_rest) {
                                this.ctx.set_status_notice(format!("Restart failed: {err}"), true);
                            }
                            this.refresh(cx);
                        }),
                    ))
                    .child(live_icon_button(
                        SharedString::from(format!("ade-act-term-{}", sid.as_str())),
                        icon::CLOSE,
                        ICON_ROW_PX,
                        20.0,
                        hover_btn_col,
                        "Terminate Process",
                        None,
                        &theme,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, _, _, cx| {
                            if let Err(err) = this.ctx.terminate_session_pty(&s_term) {
                                this.ctx.set_status_notice(format!("Terminate failed: {err}"), true);
                            }
                            this.refresh(cx);
                        }),
                    ));
            } else if is_open_webview {
                let (host_sh, cwd_sh, s_close) =
                    (snap.host.clone(), snap.cwd.clone(), sid.clone());
                ctrl = ctrl
                    .child(live_icon_button(
                        SharedString::from(format!("ade-act-shell-{}", sid.as_str())),
                        icon::TERMINAL,
                        ICON_ROW_PX,
                        20.0,
                        hover_btn_col,
                        "Open Project Shell Terminal",
                        None,
                        &theme,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, _, _, cx| {
                            this.ctx.open_session_terminal(&host_sh, &cwd_sh);
                            cx.notify();
                        }),
                    ))
                    .child(live_icon_button(
                        SharedString::from(format!("ade-act-close-{}", sid.as_str())),
                        icon::CLOSE,
                        ICON_ROW_PX,
                        20.0,
                        hover_btn_col,
                        "Close Session Tab",
                        None,
                        &theme,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, _, _, cx| {
                            this.ctx.close_and_dispose_webview_session(&s_close);
                            this.refresh(cx);
                        }),
                    ));
            } else {
                let snap_open_btn = snap.clone();
                let (host_sh, cwd_sh) = (snap.host.clone(), snap.cwd.clone());
                let shell_tip = if snap.host.is_local() {
                    "Open Project Shell Terminal"
                } else {
                    "Open Remote SSH Terminal"
                };
                ctrl = ctrl
                    .child(live_icon_button(
                        SharedString::from(format!("ade-act-open-{}", sid.as_str())),
                        icon::GO_TO_FILE,
                        ICON_ROW_PX,
                        20.0,
                        hover_btn_col,
                        "Open in Main Area",
                        None,
                        &theme,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, _, _, cx| {
                            this.open_active_session(&snap_open_btn, true);
                            cx.notify();
                        }),
                    ))
                    .child(live_icon_button(
                        SharedString::from(format!("ade-act-shell-{}", sid.as_str())),
                        icon::TERMINAL,
                        ICON_ROW_PX,
                        20.0,
                        hover_btn_col,
                        shell_tip,
                        None,
                        &theme,
                        &self.ctx,
                        suppress_tips,
                        cx.listener(move |this, _, _, cx| {
                            this.ctx.open_session_terminal(&host_sh, &cwd_sh);
                            cx.notify();
                        }),
                    ));
            }
            ctrl.into_any_element()
        } else {
            let waiting_fg = if is_dark {
                rgba_color(theme.status_waiting)
            } else {
                rgba_color(ColorRgba::from_rgb(0x8A5300))
            };
            let status_fg = if let Some(sel) = sel_colors {
                match tier {
                    ActiveTier::Running => rgba_color(sel.running_fg),
                    ActiveTier::NeedsInput => rgba_color(sel.waiting_fg),
                    ActiveTier::Exited if snap.exit_code.is_some_and(|c| c != 0) => {
                        rgba_color(sel.error_fg)
                    }
                    ActiveTier::Idle | ActiveTier::Exited => rgba_color(sel.secondary_fg),
                }
            } else {
                match tier {
                    ActiveTier::Running => rgba_color(theme.status_running),
                    ActiveTier::NeedsInput => waiting_fg,
                    ActiveTier::Exited if snap.exit_code.is_some_and(|c| c != 0) => {
                        rgba_color(theme.status_error)
                    }
                    ActiveTier::Idle | ActiveTier::Exited => palette.text_muted(),
                }
            };
            let muted_fg = sel_colors.map_or_else(|| palette.text_muted(), |c| rgba_color(c.secondary_fg));
            div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(sp(4.0))
                .child(render_live_status_indicator(
                    dot_col,
                    tier == ActiveTier::Running,
                    pulse_on,
                    sel_colors,
                    is_dark,
                ))
                .when(!compact, |el| {
                    el.child(
                        div()
                            .text_size(sp(11.0))
                            .font_weight(if matches!(tier, ActiveTier::Running | ActiveTier::NeedsInput) {
                                FontWeight::MEDIUM
                            } else {
                                FontWeight::NORMAL
                            })
                            .text_color(status_fg)
                            .child(status_label),
                    )
                    .child(
                        div()
                            .text_size(sp(11.0))
                            .text_color(muted_fg)
                            .child(format!("· {elapsed}")),
                    )
                })
                .into_any_element()
        };

        let sub_fg = sel_colors.map_or_else(|| palette.text_muted(), |c| rgba_color(c.secondary_fg));
        let host_fg = sel_colors.map_or_else(|| palette.text_secondary(), |c| rgba_color(c.primary_fg));
        let highlight_fg = sel_colors.map_or_else(
            || palette.text_secondary(),
            |c| rgba_color(c.highlight_fg),
        );

        let subtitle_el: AnyElement = if !snap.host.is_local() {
            let host_lbl = self.monitored_host_label(&snap.host);
            let mut rest = format!("· {proj}");
            if !compact
                && let Some(pid) = effective_pid
            {
                rest.push_str(&format!(" · PID {pid}"));
            }
            div()
                .min_w_0()
                .w_full()
                .flex()
                .items_center()
                .gap(sp(4.0))
                .text_size(sp(11.0))
                .child(color_svg_icon(
                    os_icon_path(self.ctx.resolve_os_icon_for_host(&snap.host), brand_icon_dark),
                    12.0,
                ))
                .child(
                    div()
                        .flex_shrink_0()
                        .max_w(sp(78.0))
                        .truncate()
                        .text_color(host_fg)
                        .child(host_lbl),
                )
                .child(div().min_w_0().flex_1().truncate().text_color(sub_fg).child(rest))
                .when_some(ctx_pct.filter(|_| !compact), |el, pct| {
                    el.child(
                        div()
                            .flex_shrink_0()
                            .text_size(sp(11.0))
                            .text_color(highlight_fg)
                            .child(format!("CTX {pct}%")),
                    )
                })
                .into_any_element()
        } else {
            let show_local_host = self.monitored_hosts.len() > 1;
            let mut meta_line = if show_local_host {
                format!("{} · {proj}", self.monitored_host_label(&snap.host))
            } else {
                proj
            };
            if !compact
                && let Some(pid) = effective_pid
            {
                meta_line.push_str(&format!(" · PID {pid}"));
            }
            div()
                .min_w_0()
                .w_full()
                .flex()
                .items_center()
                .gap(sp(4.0))
                .text_size(sp(11.0))
                .child(div().min_w_0().flex_1().truncate().text_color(sub_fg).child(meta_line))
                .when_some(ctx_pct.filter(|_| !compact), |el, pct| {
                    el.child(
                        div()
                            .flex_shrink_0()
                            .text_size(sp(11.0))
                            .text_color(highlight_fg)
                            .child(format!("CTX {pct}%")),
                    )
                })
                .into_any_element()
        };

        let content_el: AnyElement = if is_renaming && let Some(ref inp) = self.rename.input {
            div()
                .min_w_0()
                .flex_1()
                .flex()
                .items_center()
                .gap(sp(6.0))
                .child(color_svg_icon(
                    engine_icon_path(snap.engine, brand_icon_dark),
                    ICON_ROW_PX,
                ))
                .child(div().min_w_0().flex_1().child(inp.clone()))
                .into_any_element()
        } else {
            div()
                .min_w_0()
                .flex_1()
                .flex()
                .items_center()
                .gap(sp(6.0))
                .child(color_svg_icon(
                    engine_icon_path(snap.engine, brand_icon_dark),
                    ICON_ROW_PX,
                ))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .flex()
                        .flex_col()
                        .justify_center()
                        .gap(px(2.0))
                        .child(
                            div()
                                .min_w_0()
                                .w_full()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap(sp(6.0))
                                .child(
                                    div()
                                        .min_w_0()
                                        .flex_1()
                                        .truncate()
                                        .text_size(sp(13.0))
                                        .font_weight(if is_center_active || tier == ActiveTier::Running {
                                            FontWeight::MEDIUM
                                        } else {
                                            FontWeight::NORMAL
                                        })
                                        .text_color(title_fg)
                                        .child(snap.title.clone()),
                                )
                                .child(top_right),
                        )
                        .child(subtitle_el),
                )
                .into_any_element()
        };

        let (sid_hover, sid_select, sid_drop) = (sid.clone(), sid.clone(), sid.clone());
        let (snap_down, snap_click, snap_ctx) = (snap.clone(), snap.clone(), snap.clone());
        let drag_payload = DragActiveSession { session_id: sid.clone(), group: group.clone() };
        let group_over = group.clone();
        let sid_over = sid.clone();
        let drag_title = SharedString::from(snap.title.clone());
        let drop_border = palette.border_focus();
        let ctx_tip = Arc::clone(&self.ctx);
        let row_suppress_tips = suppress_tips || is_renaming;

        // CRITICAL GPUI 0.2.2: Do NOT call `cx.stop_propagation()` in left `on_mouse_down`
        // on rows with `.on_drag(...)`, so drag reordering remains silky smooth!
        let row_hover_bg = palette.list_hover_bg();
        let row_active_bg = rgba_color(theme.toolbar_active_bg);
        let mut row = div()
            .id(SharedString::from(row_sel.clone()))
            .debug_selector(move || row_sel.clone())
            .relative()
            .w_full()
            .h(sp(ADE_SESSION_ROW_HEIGHT))
            .pl(sp(10.0))
            .pr(sp(8.0))
            .border_b_1()
            .border_color(palette.border_subtle())
            .when_some(row_bg, |el, bg| el.bg(bg))
            .when(is_selected && is_panel_focused && !is_dark, |el| {
                el.border_1().border_color(drop_border)
            })
            .when(!is_selected, |el| {
                el.hover(move |s| s.bg(row_hover_bg))
                    .active(move |s| s.bg(row_active_bg))
            })
            .cursor_pointer()
            .flex()
            .items_center()
            .when(!row_suppress_tips, move |el| {
                el.tooltip(chrome_tooltip_live(tip_text, None, ctx_tip))
            })
            .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
                if *hovered && this.hovered_session_id.as_ref() != Some(&sid_hover) {
                    this.hovered_session_id = Some(sid_hover.clone());
                    cx.notify();
                } else if !*hovered && this.hovered_session_id.as_ref() == Some(&sid_hover) {
                    this.hovered_session_id = None;
                    cx.notify();
                }
            }))
            .on_mouse_down(MouseButton::Left, cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                if this.rename.is_renaming(&sid_select) {
                    return;
                }
                window.focus(&this.focus_handle);
                this.ctx.set_focused_target(FocusTarget::RightSidebar);
                this.selected_session_id = Some(sid_select.clone());
                if ev.click_count >= 2 {
                    this.open_active_session(&snap_down, true);
                }
                cx.notify();
            }))
            .on_click(cx.listener(move |this, event: &ClickEvent, _, cx| {
                if this.rename.is_renaming(&snap_click.session_id) {
                    return;
                }
                if event.click_count() >= 2 {
                    this.open_active_session(&snap_click, true);
                    cx.notify();
                    return;
                }
                let mods = event.modifiers();
                if event.click_count() == 1
                    && !mods.platform
                    && !mods.control
                    && !mods.shift
                    && !mods.alt
                    && (snap_click.open_in_center_tab
                        || snap_click.terminal_id.is_some()
                        || (snap_click.host.is_local()
                            && this.ctx.can_session_use_webview(&snap_click.session_id)))
                {
                    this.open_active_session(&snap_click, false);
                    cx.notify();
                }
            }))
            .on_mouse_down(MouseButton::Right, cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                cx.stop_propagation();
                window.focus(&this.focus_handle);
                this.ctx.set_focused_target(FocusTarget::RightSidebar);
                this.selected_session_id = Some(snap_ctx.session_id.clone());
                this.active_menu = Some(AdeRightMenu::RowContext { session: Box::new(snap_ctx.clone()), anchor: ev.position });
                cx.notify();
            }))
            .on_drag(drag_payload, move |_, _, _, cx| {
                cx.new(|_| DragSessionGhost { label: drag_title.clone(), theme })
            })
            .drag_over::<DragActiveSession>(move |style, drag, _, _| {
                if drag.group == group_over && drag.session_id != sid_over {
                    style.border_t_2().border_color(drop_border)
                } else {
                    style
                }
            })
            .on_drop(cx.listener(move |this, drag: &DragActiveSession, _, cx| {
                if drag.group != group {
                    return;
                }
                // Retain order for sessions hidden by the current status filter.
                let ids: Vec<_> = this.sessions.iter().map(|s| s.session_id.clone()).collect();
                if this.ctx.reorder_sessions_in_scope(
                    ACTIVE_SESSION_ORDER_SCOPE,
                    &ids,
                    std::slice::from_ref(&drag.session_id),
                    &sid_drop,
                ) {
                    cx.notify();
                }
            }))
            .child(bounds_probe(self.ctx.bounds_registry.clone(), format!("ade-active-row-{}", sid.as_str())));

        if is_center_active {
            row = row.child(div().absolute().left_0().top_0().bottom_0().w(px(2.0)).bg(palette.activity_bar_active_border()));
        }

        row.child(content_el).into_any_element()
    }
}

impl Render for AdeActiveSessionsView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.window_sub_bound {
            self.window_sub_bound = true;
            self._window_sub = Some(cx.observe_window_activation(window, |this, window, cx| {
                this.sync_live_ticker(window, cx);
                cx.notify();
            }));
        }
        // Always synchronize `self.sessions` on render so offscreen/background windows
        // immediately reflect the latest live external/remote sessions even when inactive.
        self.sessions = self.monitored_sessions();
        self.sync_live_ticker(window, cx);
        let ent_ren = cx.entity().clone();
        self.rename.flush_pending_focus(&self.ctx, window, cx, move |cx| {
            ent_ren.update(cx, |this, _| {
                this.rename.focus_acquired = true;
            });
        });

        let palette = ThemePalette::from_tokens(self.ctx.theme());
        let compact = self.ctx.bounds_registry.get_bounds("right-panel-container")
            .is_some_and(|bounds| bounds.width < 198.0 * self.ctx.zoom_level());
        let is_panel_focused = self.focus_handle.is_focused(window)
            || (!window.is_window_active()
                && self.ctx.focused_target() == FocusTarget::RightSidebar);
        let pulse_on = self.has_actively_streaming_sessions() && live_breathing_phase_on();
        let rows = self.build_flat_rows();
        self.sync_list_state(
            &rows,
            is_panel_focused,
            compact,
            palette.is_dark,
            pulse_on,
            zoom_from_window(window),
        );

        let body: AnyElement = if rows.is_empty() {
            let e_cta = cx.entity();
            let empty_copy = if self.monitored_hosts.is_empty() {
                "Select hosts to monitor."
            } else if self.sessions.is_empty() {
                "No active sessions on monitored hosts."
            } else {
                "No sessions match this status filter."
            };
            div()
                .flex_1().w_full().px(sp(8.0)).flex().flex_col().items_center().justify_center().gap(sp(8.0))
                .child(div().text_size(sp(13.0)).text_color(palette.text_muted()).child(empty_copy))
                .when(self.monitored_hosts.is_empty(), |el| {
                    let e_hosts = cx.entity();
                    el.child(render_primary_cta_button(
                        "ade-active-empty-hosts-btn",
                        "Monitor Active Hosts",
                        &palette,
                        move |_, _, cx| {
                            e_hosts.update(cx, |v, cx| v.enable_automatic_hosts(cx));
                        },
                    ))
                })
                .when(!self.monitored_hosts.is_empty(), |el| el.child(render_primary_cta_button("ade-active-empty-start-btn", "Start Session", &palette, move |pos, window, cx| {
                    e_cta.update(cx, |v, cx| {
                        v.active_menu = Some(AdeRightMenu::EngineLauncher(pos));
                        window.focus(&v.focus_handle);
                        v.ctx.set_focused_target(FocusTarget::RightSidebar);
                        cx.notify();
                    });
                })))
                .into_any_element()
        } else {
            let (rows_rc, entity) = (Arc::new(rows), cx.entity());
            let list_el = list(self.list_state.clone(), move |ix, _, cx| {
                let Some(item) = rows_rc.get(ix) else { return div().into_any_element() };
                entity.update(cx, |this, cx| match item {
                    ActiveListRow::GroupHeader {
                        label,
                        suffix,
                        count,
                        ..
                    } => div()
                        .w_full()
                        .h(sp(RIGHT_SIDEBAR_SECTION_HEADER_HEIGHT))
                        .pl(sp(10.0))
                        .pr(sp(8.0))
                        .bg(palette.sidebar_bg())
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(sp(4.0))
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .flex()
                                .items_center()
                                .gap(sp(4.0))
                                .child(
                                    div()
                                        .min_w_0()
                                        .truncate()
                                        .text_size(sp(11.0))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(palette.text_primary())
                                        .child(label.clone()),
                                )
                                .when_some(suffix.clone(), |el, suf| {
                                    el.child(
                                        div()
                                            .flex_shrink_0()
                                            .max_w(sp(88.0))
                                            .truncate()
                                            .text_size(sp(11.0))
                                            .text_color(palette.text_muted())
                                            .child(suf),
                                    )
                                }),
                        )
                        .child(render_vscode_badge(count.to_string(), palette.is_dark, false))
                        .into_any_element(),
                    ActiveListRow::Session(snap) => {
                        this.render_session_row(snap, &palette, is_panel_focused, compact, pulse_on, cx)
                    }
                })
            })
            .size_full();
            div()
                .relative().flex_1().min_h_0().w_full().flex().flex_col().overflow_hidden()
                .child(list_el)
                .child(render_scrollbar_for_list(palette.tokens, &self.list_state))
                .into_any_element()
        };

        let mut root = div()
            .id("ade-right-active-sessions").debug_selector(|| "ade-right-active-sessions".to_owned())
            .relative().size_full().min_h_0().bg(palette.sidebar_bg()).font(ui_font())
            .flex().flex_col().track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .child(bounds_probe(self.ctx.bounds_registry.clone(), "ade-right-active-sessions"))
            .child(self.render_header(&palette, compact, cx))
            .child(self.render_monitored_hosts_bar(&palette, cx))
            .child(self.render_filter_strip(&palette, cx))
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

impl Drop for AdeActiveSessionsView {
    fn drop(&mut self) {
        // NOTE: Never clear `session_manager`'s shared remote external activity table here!
        // `SessionManager` is shared across ADE, IDE (`IdeSessionsLauncherView`), and Status Bar;
        // clearing remote activity on view drop would wipe live remote sessions when switching modes.
        self.ctx
            .occlusion
            .set_slot(OverlaySlot::RightSidebarMenu, false);
    }
}
