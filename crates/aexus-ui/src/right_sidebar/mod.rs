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

/// Compact integer vertical chrome & row metrics shared by IDE and ADE right sidebars.
pub(super) const RIGHT_SIDEBAR_HEADER_HEIGHT: f32 = 35.0;
pub(super) const RIGHT_SIDEBAR_SECTION_HEADER_HEIGHT: f32 = 22.0;
pub(super) const IDE_FILTER_BAR_HEIGHT: f32 = 26.0;
pub(super) const IDE_ENGINE_STRIP_HEIGHT: f32 = 24.0;
pub(super) const IDE_SESSION_ROW_HEIGHT: f32 = 24.0;
pub(super) const ADE_FILTER_STRIP_HEIGHT: f32 = 24.0;
pub(super) const ADE_SESSION_ROW_HEIGHT: f32 = 40.0;

use std::collections::HashMap;
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, EngineKind, HostId, HostSpec, SessionId,
    SessionSummary, WorkspaceFolder, WorkspaceId,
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

/// Current epoch milliseconds used for smooth 1Hz breathing indicator phase calculation.
#[inline]
pub(super) fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Discrete ~900ms breathing phase (`true` / `false`) for live `Running` session indicators.
#[inline]
pub(super) fn live_breathing_phase_on() -> bool {
    ((now_epoch_ms() / 900) & 1) == 0
}

/// Extracts a normalized external session identifier (either `summary.external_session_id` or the
/// trailing segment of `"ext:<engine>:<id>"` / `"ext:<host>:<engine>:<id>"`) for cross-source deduplication.
pub(super) fn extract_external_key_from_id(
    session_id: &SessionId,
    explicit_ext: Option<&str>,
) -> Option<String> {
    if let Some(ext) = explicit_ext.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(ext.to_owned());
    }
    session_id.as_str().strip_prefix("ext:").and_then(|rest| {
        let mut parts = rest.splitn(3, ':');
        let _first = parts.next()?;
        let second = parts.next()?;
        let raw = match parts.next() {
            Some(third) => third,
            None => second,
        };
        let trimmed = raw.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_owned())
    })
}

/// High-contrast foreground & badge palette for selected sidebar rows (`#04395E` Dark / `#0060C0` Light),
/// guaranteeing >= 4.5:1 WCAG contrast and eliminating blue-on-blue or dark-gray-on-navy text.
#[derive(Copy, Clone, Debug)]
pub(super) struct SelectedRowColors {
    pub primary_fg: ColorRgba,
    pub secondary_fg: ColorRgba,
    pub highlight_fg: ColorRgba,
    pub running_fg: ColorRgba,
    pub waiting_fg: ColorRgba,
    pub error_fg: ColorRgba,
    pub icon_fg: ColorRgba,
    pub use_dark_brand_icon: bool,
    pub on_deep_selection: bool,
}

impl SelectedRowColors {
    #[inline]
    pub fn resolve(selected: bool, panel_focused: bool, is_dark: bool) -> Option<Self> {
        if !selected {
            return None;
        }
        let tokens = if is_dark {
            ThemeTokens::dark()
        } else {
            ThemeTokens::light()
        };
        let raw_sel_bg = if panel_focused {
            tokens.list_active_selection_bg
        } else {
            tokens.list_inactive_selection_bg
        };
        let sel_bg = raw_sel_bg.blend_over(tokens.sidebar_bg);
        if sel_bg.relative_luminance() < 0.25 {
            // Deep selection surface (`#04395E` focused / `#37373D` unfocused in Dark Modern, or `#0060C0`):
            // pure white primary, `rgba(255,255,255,0.82)` secondary, and `#75BEFF` highlight achieve >= 4.8:1..12.1:1.
            let hl = if is_dark {
                ColorRgba::from_rgb(0x75BEFF).ensure_min_contrast(sel_bg, 4.6)
            } else {
                ColorRgba::from_rgb(0xFFFFFF)
            };
            Some(Self {
                primary_fg: ColorRgba::from_rgb(0xFFFFFF),
                secondary_fg: ColorRgba::from_rgba(255, 255, 255, 209), // rgba(255,255,255,0.82)
                highlight_fg: hl,
                running_fg: hl,
                waiting_fg: ColorRgba::from_rgb(0xFFCC66).ensure_min_contrast(sel_bg, 4.6),
                error_fg: ColorRgba::from_rgb(0xFF8E8E).ensure_min_contrast(sel_bg, 4.6),
                icon_fg: ColorRgba::from_rgb(0xFFFFFF),
                use_dark_brand_icon: true,
                on_deep_selection: true,
            })
        } else {
            // Light selection surface (`#E8E8E8` focused + 1px `#005FB8` outline / `#E4E6F1` unfocused in Light Modern):
            // crisp dark ink (`#000000` / `#1F1F1F`) and WCAG-verified `#005FB8` accent (>= 5.1:1).
            let primary = if panel_focused {
                tokens.list_active_selection_fg.ensure_min_contrast(sel_bg, 7.0)
            } else {
                ColorRgba::from_rgb(0x1F1F1F).ensure_min_contrast(sel_bg, 7.0)
            };
            let accent_blue = ColorRgba::from_rgb(0x005FB8).ensure_min_contrast(sel_bg, 4.6);
            Some(Self {
                primary_fg: primary,
                secondary_fg: ColorRgba::from_rgb(0x454545).ensure_min_contrast(sel_bg, 4.8),
                highlight_fg: accent_blue,
                running_fg: accent_blue,
                waiting_fg: ColorRgba::from_rgb(0x8A5300).ensure_min_contrast(sel_bg, 4.6),
                error_fg: ColorRgba::from_rgb(0xA80000).ensure_min_contrast(sel_bg, 4.6),
                icon_fg: ColorRgba::from_rgb(0x1F1F1F).ensure_min_contrast(sel_bg, 7.0),
                use_dark_brand_icon: false,
                on_deep_selection: false,
            })
        }
    }
}

/// Official VS Code solid high-contrast count/tag badge (`>= 11.0px`, integer geometry, >= 5.5:1 contrast:
/// Dark `#616161` + `#F8F8F8`, Light `#C4C4C4` + `#3B3B3B`).
pub(super) fn render_vscode_badge(
    label: impl Into<SharedString>,
    is_dark: bool,
    on_deep_selection: bool,
) -> Div {
    let (bg, fg) = if on_deep_selection {
        if is_dark {
            (ColorRgba::from_rgb(0x4A6A8A), ColorRgba::from_rgb(0xFFFFFF))
        } else {
            (ColorRgba::from_rgb(0xFFFFFF), ColorRgba::from_rgb(0x005FB8))
        }
    } else if is_dark {
        (ColorRgba::from_rgb(0x616161), ColorRgba::from_rgb(0xF8F8F8))
    } else {
        (ColorRgba::from_rgb(0xC4C4C4), ColorRgba::from_rgb(0x3B3B3B))
    };

    div()
        .flex_shrink_0()
        .h(sp(18.0))
        .min_w(sp(18.0))
        .px(sp(6.0))
        .rounded(px(9.0))
        .bg(rgba_color(bg))
        .flex()
        .items_center()
        .justify_center()
        .whitespace_nowrap()
        .text_size(sp(11.0))
        .font_weight(FontWeight::MEDIUM)
        .text_color(rgba_color(fg))
        .child(label.into())
}

/// Crisp integer-pixel status indicator with a 1Hz breathing halo when `is_running` is `true`
/// and automatic high-contrast color adaptation on deep blue selected rows.
pub(super) fn render_live_status_indicator(
    base_color: ColorRgba,
    is_running: bool,
    pulse_on: bool,
    sel_colors: Option<SelectedRowColors>,
    is_dark: bool,
) -> AnyElement {
    let core_col = if let Some(sel) = sel_colors
        && sel.on_deep_selection
    {
        if is_running {
            ColorRgba::from_rgb(0xFFFFFF)
        } else {
            ColorRgba::from_rgba(255, 255, 255, 230)
        }
    } else {
        base_color
    };
    let _ = is_dark;

    if is_running {
        let halo_alpha = if pulse_on { 76 } else { 28 };
        let halo_col = ColorRgba::from_rgba(core_col.r(), core_col.g(), core_col.b(), halo_alpha);
        div()
            .size(sp(10.0))
            .rounded_full()
            .flex_shrink_0()
            .bg(rgba_color(halo_col))
            .flex()
            .items_center()
            .justify_center()
            .child(
                div()
                    .size(sp(6.0))
                    .rounded_full()
                    .bg(rgba_color(core_col)),
            )
            .into_any_element()
    } else {
        div()
            .size(sp(6.0))
            .rounded_full()
            .flex_shrink_0()
            .bg(rgba_color(core_col))
            .into_any_element()
    }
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
            .text_size(sp(12.0))
            .text_color(rgba_color(self.theme.text_strong))
            .child(self.label.clone())
    }
}

/// Resolves a remote [`HostSpec`] by either canonical UUID `HostId` or SSH alias/name.
pub(super) fn resolve_host_spec(ctx: &WorkbenchContext, host: &HostId) -> Option<HostSpec> {
    if host.is_local() {
        None
    } else {
        ctx.remote_service
            .get_host(host)
            .or_else(|| ctx.remote_service.resolve_host(host.as_str()))
            .or_else(|| ctx.session_manager.lookup_host_spec(host))
    }
}

/// Maps any local or remote `HostId` (UUID or alias like `"bupt208"`) to its canonical catalog `HostId`.
pub(super) fn canonical_host_id(ctx: &WorkbenchContext, host: &HostId) -> HostId {
    if host.is_local() {
        HostId::local()
    } else {
        resolve_host_spec(ctx, host).map_or_else(|| host.clone(), |spec| spec.id)
    }
}

/// Resolves a concise display alias for remote hosts (`None` for local).
pub(super) fn resolve_host_alias(ctx: &WorkbenchContext, host: &HostId) -> Option<String> {
    if host.is_local() {
        return None;
    }
    resolve_host_spec(ctx, host)
        .map(|h| {
            if !h.alias.trim().is_empty() {
                h.alias
            } else if !h.name.trim().is_empty() {
                h.name
            } else if !h.hostname.trim().is_empty() {
                h.hostname
            } else {
                h.id.as_str().to_owned()
            }
        })
        .or_else(|| Some(host.as_str().to_owned()))
}

/// Resolves a session's workspace folder across both exact `HostId` and canonicalized alias/UUID `HostId`.
pub(super) fn resolve_workspace_canonical(
    ctx: &WorkbenchContext,
    host: &HostId,
    cwd: &str,
    ws_id: Option<&WorkspaceId>,
) -> Option<WorkspaceFolder> {
    if let Some(ws) = ctx.resolve_workspace_for_session(host, cwd, ws_id) {
        return Some(ws);
    }
    if host.is_local() {
        return None;
    }
    let canon = canonical_host_id(ctx, host);
    if &canon != host
        && let Some(ws) = ctx.resolve_workspace_for_session(&canon, cwd, ws_id)
    {
        return Some(ws);
    }
    let trimmed_cwd = cwd.trim().trim_end_matches(['/', '\\']);
    if trimmed_cwd.is_empty() {
        return None;
    }
    ctx.workspaces()
        .into_iter()
        .filter(|ws| !ws.root.host.is_local() && canonical_host_id(ctx, &ws.root.host) == canon)
        .filter(|ws| {
            let root = ws.root.path.trim().trim_end_matches(['/', '\\']);
            !root.is_empty()
                && (trimmed_cwd == root
                    || trimmed_cwd
                        .strip_prefix(root)
                        .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('\\')))
        })
        .max_by_key(|ws| ws.root.path.len())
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
    if let Some(ws) = resolve_workspace_canonical(ctx, host, cwd, ws_id) {
        return ws.name;
    }
    Path::new(cwd.trim_end_matches(['/', '\\']))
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

/// Surgically splices only visually changed rows in a GPUI `ListState` while preserving
/// `logical_scroll_top` anchor across hover, selection, live status, and zoom updates.
pub(super) fn sync_list_visual_rows(
    list_state: &ListState,
    prev_rows: &mut Vec<(String, u64)>,
    zoom_slot: &mut f32,
    next_rows: Vec<(String, u64)>,
    zoom: f32,
) {
    let prev_len = list_state.item_count();
    let new_len = next_rows.len();
    let zoom_changed = (*zoom_slot - zoom).abs() > 0.005;
    if zoom_changed || prev_len != prev_rows.len() {
        let mut anchor = list_state.logical_scroll_top();
        let anchor_key = prev_rows.get(anchor.item_ix).map(|(k, _)| k.clone());
        list_state.splice(0..prev_len, new_len);
        if let Some(key) = anchor_key
            && let Some(idx) = next_rows.iter().position(|(k, _)| k == &key)
        {
            anchor.item_ix = idx;
            list_state.scroll_to(anchor);
        }
        *prev_rows = next_rows;
        *zoom_slot = zoom;
        return;
    }

    let prefix = prev_rows
        .iter()
        .zip(&next_rows)
        .take_while(|(a, b)| a == b)
        .count();
    let suffix = prev_rows[prefix..]
        .iter()
        .rev()
        .zip(next_rows[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    if prefix != prev_len || prefix != new_len {
        let mut anchor = list_state.logical_scroll_top();
        let anchor_key = prev_rows.get(anchor.item_ix).map(|(k, _)| k.clone());
        let restored_ix = anchor_key
            .as_deref()
            .and_then(|key| next_rows.iter().position(|(k, _)| k == key));
        list_state.splice(prefix..prev_len - suffix, new_len - prefix - suffix);
        if let Some(idx) = restored_ix {
            anchor.item_ix = idx;
            list_state.scroll_to(anchor);
        }
        *prev_rows = next_rows;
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
    let hover_bg = rgba_color(palette.tokens.toolbar_hover_bg);
    let active_bg = rgba_color(palette.tokens.toolbar_active_bg);
    let mut tab = div()
        .id(id)
        .debug_selector(move || id.to_owned())
        .relative()
        .h(sp(ADE_FILTER_STRIP_HEIGHT))
        .px(sp(6.0))
        .rounded_t(px(3.0))
        .flex_shrink_0()
        .whitespace_nowrap()
        .flex()
        .items_center()
        .cursor_pointer()
        .text_size(sp(11.0))
        .when(active, |el| {
            el.font_weight(FontWeight::MEDIUM)
                .text_color(palette.text_strong())
                .hover(move |s| s.bg(hover_bg))
        })
        .when(!active, |el| {
            el.text_color(palette.text_muted())
                .hover(move |s| s.bg(hover_bg).text_color(hover_fg))
        })
        .active(move |s| s.bg(active_bg))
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
        .debug_selector(move || id.to_owned())
        .h(sp(26.0))
        .max_w_full()
        .min_w_0()
        .px(sp(8.0))
        .rounded(px(4.0))
        .bg(palette.button_bg())
        .hover(move |s| s.bg(hover_bg))
        .active(|s| s.opacity(0.88))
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

    #[test]
    fn selected_row_colors_enforce_high_contrast() {
        let dark_tokens = ThemeTokens::dark();
        let dark_bg = dark_tokens.list_active_selection_bg.blend_over(dark_tokens.sidebar_bg);
        let dark_sel = SelectedRowColors::resolve(true, true, true).unwrap();
        assert_eq!(dark_sel.primary_fg, ColorRgba::from_rgb(0xFFFFFF));
        assert_eq!(dark_sel.highlight_fg, ColorRgba::from_rgb(0x75BEFF));
        assert!(dark_sel.use_dark_brand_icon);
        assert!(dark_sel.on_deep_selection);
        assert!(dark_sel.primary_fg.contrast_ratio(dark_bg) >= 4.5);
        assert!(dark_sel.running_fg.contrast_ratio(dark_bg) >= 4.5);

        let light_tokens = ThemeTokens::light();
        let light_bg = light_tokens.list_active_selection_bg.blend_over(light_tokens.sidebar_bg);
        let light_sel = SelectedRowColors::resolve(true, true, false).unwrap();
        assert!(light_sel.primary_fg.contrast_ratio(light_bg) >= 7.0);
        assert!(light_sel.secondary_fg.contrast_ratio(light_bg) >= 4.5);
        assert!(light_sel.running_fg.contrast_ratio(light_bg) >= 4.5);
        assert!(!light_sel.use_dark_brand_icon);

        let light_unfocused_bg =
            light_tokens.list_inactive_selection_bg.blend_over(light_tokens.sidebar_bg);
        let light_unfocused = SelectedRowColors::resolve(true, false, false).unwrap();
        assert!(light_unfocused.primary_fg.contrast_ratio(light_unfocused_bg) >= 7.0);
        assert!(light_unfocused.running_fg.contrast_ratio(light_unfocused_bg) >= 4.5);
        assert!(!light_unfocused.use_dark_brand_icon);
    }
}
