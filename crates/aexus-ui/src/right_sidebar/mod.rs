//! Mode-specific Right Sidebars for Aexus Code (`ux_spec.md` §4):
//! - [`AdeActiveSessionsView`]: ADE-mode live mission-control deck showing ALL currently active
//!   coding agent sessions across all projects, all hosts, and all 8 engines.
//! - [`IdeSessionsLauncherView`]: IDE-mode session list following the Explorer project.
//!   Search and engine filters apply within that project, and drag order is saved per project.

pub mod ade_active_sessions;
mod host_monitor;
mod ide_launcher_render;
pub mod ide_sessions_launcher;
mod menus;

pub use ade_active_sessions::AdeActiveSessionsView;
pub use ide_sessions_launcher::IdeSessionsLauncherView;

/// Compact vertical chrome & row metrics shared by IDE and ADE right sidebars.
pub(super) const RIGHT_SIDEBAR_HEADER_HEIGHT: f32 = 35.0;
pub(super) const RIGHT_SIDEBAR_SECTION_HEADER_HEIGHT: f32 = 19.0;
pub(super) const IDE_FILTER_BAR_HEIGHT: f32 = 24.0;
pub(super) const IDE_ENGINE_STRIP_HEIGHT: f32 = 24.0;
pub(super) const IDE_SESSION_ROW_HEIGHT: f32 = 24.0;
pub(super) const ADE_FILTER_STRIP_HEIGHT: f32 = 24.0;
pub(super) const ADE_SESSION_ROW_HEIGHT: f32 = 28.0;

use std::collections::HashMap;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;

use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, EngineKind, HostId, SessionId, SessionSummary,
    WorkspaceId,
};
use aexus_design::{ColorRgba, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, App, ClickEvent, Context, Div, Entity, FocusHandle, Focusable,
    FontWeight, ListState, MouseButton, Pixels, Point, SharedString, Stateful,
    Subscription, Window, canvas, div, px, rgb,
};

use crate::assets::{chrome_tooltip_live, codicon, engine_icon_path, icon};
use crate::components::{ContextMenuItem, ContextMenuSpec, NativeTextInput, TextInputEvent, TextInputOptions};
use crate::state::{FocusTarget, UiBoundsRegistry, WorkbenchContext};
use crate::theme::{
    ICON_ROW_PX, ICON_TOOLBAR_PX, ThemePalette, hsla_color, rgba_color, sp, ui_font,
};

fn narrow_header(ctx: &WorkbenchContext) -> bool {
    ctx.bounds_registry.get_bounds("right-panel-container")
        .is_some_and(|bounds| bounds.width < 166.0 * ctx.zoom_level())
}

/// Zero-hit-test bounds recording probe attached to `.relative()` containers for visual harness.
pub(super) fn bounds_probe(registry: UiBoundsRegistry, selector: impl Into<String>) -> AnyElement {
    let selector = selector.into();
    canvas(
        move |bounds, _window, _cx| registry.record_bounds(selector.clone(), bounds),
        |_, _, _, _| {},
    )
    .absolute()
    .inset_0()
    .into_any_element()
}

/// Canonical display tier for an active session inside ADE Active Sessions & filter tabs.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
pub(super) enum ActiveTier {
    NeedsInput,
    Running,
    Idle,
    Exited,
}

impl ActiveTier {
    pub const ALL_ORDERED: [Self; 4] = [Self::NeedsInput, Self::Running, Self::Idle, Self::Exited];

    pub const fn section_title(self) -> &'static str {
        match self {
            Self::NeedsInput => "WAITING FOR INPUT",
            Self::Running => "RUNNING",
            Self::Idle => "IDLE / READY",
            Self::Exited => "EXITED",
        }
    }
}

/// Classifies an [`ActiveSessionSnapshot`] into its visual status tier.
pub(super) fn classify_active_tier(snap: &ActiveSessionSnapshot) -> ActiveTier {
    match snap.activity {
        ActiveSessionActivity::Exited => ActiveTier::Exited,
        ActiveSessionActivity::NeedsAttention => ActiveTier::NeedsInput,
        ActiveSessionActivity::Starting | ActiveSessionActivity::Streaming => ActiveTier::Running,
        ActiveSessionActivity::WaitingInput => {
            if snap.unread_output {
                ActiveTier::NeedsInput
            } else {
                ActiveTier::Idle
            }
        }
    }
}

/// Returns `(dot_color, concise_label, is_amber_preview)` for an active session row.
pub(super) fn active_tier_visuals(
    snap: &ActiveSessionSnapshot,
    theme: &ThemeTokens,
) -> (ColorRgba, &'static str, bool) {
    match classify_active_tier(snap) {
        ActiveTier::Running => (theme.status_running, "Running", false),
        ActiveTier::NeedsInput => (theme.status_waiting, "Input", true),
        ActiveTier::Idle => (theme.status_idle, "Idle", false),
        ActiveTier::Exited => {
            if snap.exit_code.is_some_and(|c| c != 0) {
                (theme.status_error, "Error", false)
            } else {
                (theme.text_muted, "Exited", false)
            }
        }
    }
}

/// Concise chip label for the 8-engine filter bar in the IDE right sidebar.
#[allow(dead_code)]
pub(super) const fn engine_chip_short_name(engine: EngineKind) -> &'static str {
    match engine {
        EngineKind::Claude => "Claude",
        EngineKind::Codex => "Codex",
        EngineKind::Antigravity => "AG",
        EngineKind::Kilo => "Kilo",
        EngineKind::Cline => "Cline",
        EngineKind::Dsh => "DSH",
        EngineKind::Opencode => "OpenCode",
        EngineKind::Pi => "Pi",
    }
}

/// Sorts sessions strictly by:
/// 1. Saved custom user order (`saved_order`),
/// 2. `pinned` descending,
/// 3. `updated_at_ms` descending,
/// 4. `id` ascending.
///    NEVER jumps active/clicked sessions to the top.
pub(super) fn sort_sessions_stable(sessions: &mut [SessionSummary], saved_order: &[SessionId]) {
    let order_map: HashMap<&str, usize> = saved_order
        .iter()
        .enumerate()
        .map(|(idx, id)| (id.as_str(), idx))
        .collect();
    sessions.sort_by(|a, b| {
        let a_ord = order_map.get(a.id.as_str()).copied().unwrap_or(usize::MAX);
        let b_ord = order_map.get(b.id.as_str()).copied().unwrap_or(usize::MAX);
        a_ord
            .cmp(&b_ord)
            .then_with(|| b.pinned.cmp(&a.pinned))
            .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
            .then_with(|| a.id.as_str().cmp(b.id.as_str()))
    });
}

/// Compact drag ghost for reordering session rows in either right sidebar.
pub(super) struct DragSessionGhost {
    pub label: SharedString,
    pub theme: ThemeTokens,
}

impl Render for DragSessionGhost {
    fn render(&mut self, _window: &mut Window, _cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .px(sp(8.0))
            .py(sp(4.0))
            .rounded(px(4.0))
            .bg(rgba_color(self.theme.menu_bg))
            .border_1()
            .border_color(rgba_color(self.theme.border_focus))
            .font(ui_font())
            .text_size(sp(11.5))
            .text_color(rgba_color(self.theme.text_strong))
            .child(self.label.clone())
    }
}

/// Resolves a concise display alias for remote hosts (`None` for local).
pub(super) fn resolve_host_alias(ctx: &WorkbenchContext, host: &HostId) -> Option<String> {
    if host.is_local() {
        return None;
    }
    ctx.remote_service
        .get_host(host)
        .map(|h| {
            if !h.alias.trim().is_empty() {
                h.alias
            } else if !h.name.trim().is_empty() {
                h.name
            } else {
                h.hostname
            }
        })
        .or_else(|| Some(host.as_str().to_owned()))
}

/// Resolves a crisp project display label for a session.
pub(super) fn resolve_project_label(
    ctx: &WorkbenchContext,
    host: &HostId,
    cwd: &str,
    ws_name: Option<&str>,
    ws_id: Option<&WorkspaceId>,
) -> String {
    if let Some(name) = ws_name.map(str::trim).filter(|s| !s.is_empty()) {
        return name.to_owned();
    }
    if let Some(ws) = ctx.resolve_workspace_for_session(host, cwd, ws_id) {
        return ws.name;
    }
    Path::new(cwd)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| "Workspace".to_owned())
}

/// Resolves default `(cwd, host, workspace_id)` for launching a new native Agent PTY session.
pub(super) fn default_launch_target(
    ctx: &WorkbenchContext,
) -> (String, HostId, Option<WorkspaceId>) {
    if let Some(ws) = ctx.current_workspace() {
        return (ws.root.path, ws.root.host, Some(ws.id));
    }
    let cwd = dirs::home_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| ".".to_owned());
    (cwd, HostId::local(), None)
}

/// Builds the branded engine menu with the same keyboard and focus support as other menus.
pub(super) fn engine_launch_menu(
    mut spec: ContextMenuSpec,
    palette: &ThemePalette,
    launch: impl Fn(EngineKind, &mut App) + 'static,
) -> ContextMenuSpec {
    let launch = Rc::new(launch);
    let menu_id = spec.id;
    for engine in EngineKind::ALL {
        let launch = Rc::clone(&launch);
        spec = spec.item(ContextMenuItem::BrandAction {
            id: format!("{menu_id}-{}", engine.as_str()).into(),
            label: engine.display_name().into(),
            image: engine_icon_path(engine, palette.is_dark),
            highlighted_image: engine_icon_path(engine, true),
            on_click: Rc::new(move |_, _, cx| launch(engine, cx)),
        });
    }
    spec
}

/// Shared inline session-rename slot reused by both ADE Active Sessions and IDE Sessions Launcher.
/// Uses deferred post-mount focus + `focus_acquired` guard so premature blur never discards edits (`C-4`).
#[derive(Default)]
pub(super) struct InlineRenameSlot {
    pub session_id: Option<SessionId>,
    pub input: Option<Entity<NativeTextInput>>,
    pub pending_focus: bool,
    pub focus_acquired: bool,
    pub _sub: Option<Subscription>,
}

impl InlineRenameSlot {
    pub fn is_renaming(&self, sid: &SessionId) -> bool {
        self.session_id.as_ref() == Some(sid)
    }

    pub fn is_active(&self) -> bool {
        self.session_id.is_some()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start<V: 'static>(
        &mut self,
        input_id: &'static str,
        session_id: SessionId,
        current_title: String,
        ctx: &Arc<WorkbenchContext>,
        window: &mut Window,
        cx: &mut Context<V>,
        on_focus_in: impl Fn(&mut V) + 'static,
        can_blur_commit: impl Fn(&V) -> bool + 'static,
        on_done: impl Fn(&mut V, Option<String>, &mut Window, &mut Context<V>) + 'static,
    ) {
        let (theme, ctx_theme) = (ctx.theme(), Arc::clone(ctx));
        let opts = TextInputOptions::inline_rename(input_id).placeholder("Session title…");
        let input = cx.new(|cx| {
            NativeTextInput::new(opts, theme, cx)
                .with_initial_text(current_title)
                .with_theme_provider(Arc::new(move || ctx_theme.theme()))
        });
        input.update(cx, |inp, cx| inp.select_all(cx));
        self.pending_focus = true;
        self.focus_acquired = false;
        ctx.set_focused_target(FocusTarget::RightSidebar);
        let input_blur = input.clone();
        let sub = cx.subscribe_in(&input, window, move |this, _, ev: &TextInputEvent, window, cx| {
            match ev {
                TextInputEvent::Focused => on_focus_in(this),
                TextInputEvent::Submitted(val) => on_done(this, Some(val.clone()), window, cx),
                TextInputEvent::Cancelled => on_done(this, None, window, cx),
                TextInputEvent::Blurred if can_blur_commit(this) => {
                    let val = input_blur.read(cx).text().to_owned();
                    on_done(this, Some(val), window, cx);
                }
                _ => {}
            }
        });
        self.session_id = Some(session_id);
        self.input = Some(input);
        self._sub = Some(sub);
    }

    pub fn flush_pending_focus(
        &mut self,
        ctx: &Arc<WorkbenchContext>,
        window: &mut Window,
        cx: &mut App,
        on_acquired: impl FnOnce(&mut App) + 'static,
    ) {
        if !self.pending_focus {
            return;
        }
        self.pending_focus = false;
        let Some(input) = self.input.clone() else {
            return;
        };
        let ctx_ref = Arc::clone(ctx);
        window.defer(cx, move |window, cx| {
            let fh = input.read(cx).focus_handle(cx);
            window.focus(&fh);
            input.update(cx, |inp, cx| inp.select_all(cx));
            ctx_ref.set_focused_target(FocusTarget::RightSidebar);
            if fh.is_focused(window) {
                on_acquired(cx);
            }
        });
    }

    pub fn finish(&mut self, value: Option<String>, ctx: &WorkbenchContext, restore_fh: &FocusHandle, window: &mut Window) -> bool {
        self.pending_focus = false;
        self.focus_acquired = false;
        let Some(sid) = self.session_id.take() else { return false };
        self.input = None;
        self._sub = None;
        if let Some(raw) = value {
            let trimmed = raw.trim().to_owned();
            if let Err(err) = ctx.rename_session(&sid, trimmed.clone(), trimmed.is_empty()) {
                ctx.set_status_notice(format!("Rename failed: {err}"), true);
            }
        }
        window.focus(restore_fh);
        true
    }
}

/// Updates a GPUI `ListState` only when row structure or zoom actually changes (preserves scroll).
pub(super) fn sync_list_if_changed(
    list_state: &ListState,
    sig_slot: &mut u64,
    zoom_slot: &mut f32,
    new_sig: u64,
    new_len: usize,
    zoom: f32,
) {
    if new_sig != *sig_slot
        || (*zoom_slot - zoom).abs() > 0.005
        || list_state.item_count() != new_len
    {
        let old = list_state.item_count();
        list_state.splice(0..old, new_len);
        *sig_slot = new_sig;
        *zoom_slot = zoom;
    }
}

/// Computes per-engine counts matching `EngineKind::ALL` order.
pub(super) fn count_by_engine(engines: impl Iterator<Item = EngineKind>) -> [usize; 8] {
    let mut counts = [0usize; 8];
    for e in engines {
        if let Some(pos) = EngineKind::ALL.iter().position(|&k| k == e) {
            counts[pos] += 1;
        }
    }
    counts
}

/// Compact `2px` underline panel-style filter tab helper (`ZERO 999px pills!`).
pub(super) fn render_filter_tab(
    id: &'static str,
    label: String,
    active: bool,
    palette: &ThemePalette,
    bounds_opt: Option<(UiBoundsRegistry, &'static str)>,
    on_click: impl Fn(&mut Window, &mut App) + 'static,
) -> AnyElement {
    let hover_fg = palette.text_strong();
    let mut tab = div()
        .id(id)
        .debug_selector(move || id.to_owned())
        .relative()
        .h(sp(ADE_FILTER_STRIP_HEIGHT))
        .px(sp(4.0))
        .flex_shrink_0()
        .whitespace_nowrap()
        .flex()
        .items_center()
        .cursor_pointer()
        .text_size(sp(11.0))
        .when(active, |el| {
            el.font_weight(FontWeight::MEDIUM)
                .text_color(palette.text_strong())
        })
        .when(!active, |el| {
            el.text_color(palette.text_muted())
                .hover(move |s| s.text_color(hover_fg))
        })
        .on_mouse_down(MouseButton::Left, move |_, window, cx| {
            cx.stop_propagation();
            on_click(window, cx);
        })
        .child(label);

    if let Some((reg, sel)) = bounds_opt {
        tab = tab.child(bounds_probe(reg, sel));
    }
    if active {
        tab = tab.child(
            div()
                .absolute()
                .left_0()
                .right_0()
                .bottom_0()
                .h(px(2.0))
                .bg(palette.border_focus()),
        );
    }
    tab.into_any_element()
}

/// Crisp `4px`-rounded monochrome Codicon button using live-themed `chrome_tooltip_live`,
/// suppressed whenever a menu/popover/overlay is open, and stopping propagation on mouse_down + click.
#[allow(clippy::too_many_arguments)]
pub(super) fn live_icon_button(
    id: impl Into<SharedString>,
    icon_path: &'static str,
    icon_size_px: f32,
    box_size_px: f32,
    color: ColorRgba,
    tooltip_label: impl Into<String>,
    shortcut: Option<String>,
    theme: &ThemeTokens,
    ctx: &Arc<WorkbenchContext>,
    suppress_tooltip: bool,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let id_str: SharedString = id.into();
    let selector = id_str.to_string();
    let hover_bg = rgba_color(theme.toolbar_hover_bg);
    let active_bg = rgba_color(theme.toolbar_active_bg);
    let tip_text: String = tooltip_label.into();
    let ctx_tip = Arc::clone(ctx);

    div()
        .id(id_str)
        .debug_selector(move || selector.clone())
        .size(sp(box_size_px))
        .rounded(px(4.0))
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(move |s| s.bg(hover_bg))
        .active(move |s| s.bg(active_bg))
        .when(!suppress_tooltip, move |el| {
            el.tooltip(chrome_tooltip_live(tip_text, shortcut, ctx_tip))
        })
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(move |ev, window, cx| {
            cx.stop_propagation();
            on_click(ev, window, cx);
        })
        .child(codicon(icon_path, icon_size_px, hsla_color(color)))
}

/// Crisp `22×22px` header button that reports its click position for anchoring popovers/menus,
/// using live-themed `chrome_tooltip_live` and suppressing tooltips while any menu/overlay is open (`C-9`).
#[allow(clippy::too_many_arguments)]
pub(super) fn render_header_menu_trigger(
    id: &'static str,
    icon_path: &'static str,
    tooltip_label: &'static str,
    palette: &ThemePalette,
    ctx: &Arc<WorkbenchContext>,
    suppress_tooltip: bool,
    on_down: impl Fn(Point<Pixels>, &mut Window, &mut App) + 'static,
) -> AnyElement {
    let theme = palette.tokens;
    let (hover_bg, active_bg) = (rgba_color(theme.toolbar_hover_bg), rgba_color(theme.toolbar_active_bg));
    let ctx_tip = Arc::clone(ctx);
    div()
        .id(id)
        .debug_selector(move || id.to_owned())
        .relative()
        .size(sp(22.0)).rounded(px(4.0)).flex_shrink_0().flex().items_center().justify_center().cursor_pointer()
        .hover(move |s| s.bg(hover_bg)).active(move |s| s.bg(active_bg))
        .when(!suppress_tooltip, move |el| {
            el.tooltip(chrome_tooltip_live(tooltip_label, None, ctx_tip))
        })
        .on_mouse_down(MouseButton::Left, move |ev, window, cx| {
            cx.stop_propagation();
            on_down(ev.position, window, cx);
        })
        .child(bounds_probe(ctx.bounds_registry.clone(), id))
        .child(codicon(icon_path, ICON_TOOLBAR_PX, hsla_color(theme.text_primary)))
        .into_any_element()
}

/// Crisp shared primary `4px` button for empty states (`[+ Start Agent Session]`).
pub(super) fn render_primary_cta_button(
    id: &'static str,
    label: &'static str,
    palette: &ThemePalette,
    on_click: impl Fn(Point<Pixels>, &mut Window, &mut App) + 'static,
) -> AnyElement {
    let hover_bg = palette.button_hover_bg();
    div()
        .id(id)
        .h(sp(26.0))
        .max_w_full()
        .min_w_0()
        .px(sp(8.0))
        .rounded(px(4.0))
        .bg(palette.button_bg())
        .hover(move |s| s.bg(hover_bg))
        .cursor_pointer()
        .flex()
        .items_center()
        .gap(sp(5.0))
        .text_size(sp(12.0))
        .font_weight(FontWeight::MEDIUM)
        .text_color(rgb(0xFFFFFF))
        .on_mouse_down(MouseButton::Left, move |ev, window, cx| {
            cx.stop_propagation();
            on_click(ev.position, window, cx);
        })
        .child(codicon(icon::ADD, ICON_ROW_PX, rgb(0xFFFFFF)))
        .child(div().min_w_0().truncate().child(label))
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_chip_short_names_cover_all_eight() {
        for engine in EngineKind::ALL {
            assert!(!engine_chip_short_name(engine).is_empty());
        }
        assert_eq!(engine_chip_short_name(EngineKind::Antigravity), "AG");
    }

    #[test]
    fn count_by_engine_matches_all_eight_engines() {
        let counts = count_by_engine(
            [EngineKind::Claude, EngineKind::Claude, EngineKind::Codex, EngineKind::Pi].into_iter(),
        );
        assert_eq!(counts[0], 2);
        assert_eq!(counts[1], 1);
        assert_eq!(counts[7], 1);
        assert_eq!(counts.iter().sum::<usize>(), 4);
    }
}
