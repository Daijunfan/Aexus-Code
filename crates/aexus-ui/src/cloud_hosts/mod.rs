//! Modular Commercial Cloud Host Studio (`CloudHostsView`).
//!
//! Architecture & performance guarantees:
//! - **PERF-06**: Both Grid row chunks and List rows are virtualized via GPUI `uniform_list`;
//!   the relative-time refresh ticks coarsely (30s) ONLY when this view is visible and active.
//! - **Full-color `20px` OS Brand SVGs**: macOS, Windows, Kali, Ubuntu, Debian, Rocky, Arch,
//!   Alpine, and Linux via `assets::color_svg_icon(os_icon_path(...), 20.0)`.
//! - **Scrollable SFTP Remote Browser**: Virtualized `uniform_list` with zero 12-item cap,
//!   breadcrumb path navigation, click-file-to-open-remote-buffer, and primary
//!   `[+ Add Current Folder as Project]` button calling `ctx.open_remote_workspace_folder`.
//! - **Unified Primitives**: `components::{NativeTextInput, ContextMenuSpec, ConfirmModalSpec}`
//!   and `ctx.bounds_registry` recording `cloud-hosts-root`, `cloud-hosts-add-btn`, and
//!   `cloud-host-card-<id>`.

mod drawer;
mod drawer_render;
mod fleet_list;
mod host_card;
mod host_row;
mod model;
mod ops;
mod persistence;
mod sftp_browser;
mod toolbar;
mod toolbar_extras;

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aexus_contract::{CenterViewKind, HostId};
use aexus_design::{ThemeTokens, TypeScale};
use aexus_remote::LinuxDistroFlavor;
use gpui::prelude::*;
use gpui::{
    AnyElement, App, Context, Entity, FocusHandle, Focusable, KeyDownEvent, MouseButton, Pixels,
    Point, ScrollStrategy, Subscription, UniformListScrollHandle, Window, canvas, div, px, size,
};

use self::drawer::DrawerInputs;
use self::model::{
    BrowseState, CachedFleetSnapshot, HostContextMenu, HostDrawerState, HostKeyPolicy, OsFilter,
    SortOrder, StatusBanner, StatusFilter, TimedProbe, ViewMode, step_host_selection,
};
use self::toolbar::ToolbarMenu;
use crate::assets::icon;
use crate::components::{
    ConfirmModalSpec, ContextMenuNav, ContextMenuSpec, ModalButton, ModalNav, ModalTone,
    NativeTextInput, TextInputEvent, TextInputOptions, render_confirm_modal, render_context_menu,
};
use crate::event_bridge::spawn_ui_event_listener;
use crate::state::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{rgba_color, sp, ui_font, zoom_from_window};

pub use self::model::{FleetKpis, LatencyTier};

/// Commercial-grade Cloud Host Studio view (`impl Render`, `impl Focusable`).
pub struct CloudHostsView {
    pub(crate) ctx: Arc<WorkbenchContext>,
    pub(crate) focus_handle: FocusHandle,
    pub(crate) search_input: Entity<NativeTextInput>,
    pub(crate) sftp_path_input: Entity<NativeTextInput>,
    pub(crate) drawer_inputs: DrawerInputs,
    pub(crate) search_query: String,
    pub(crate) view_mode: ViewMode,
    pub(crate) sort_order: SortOrder,
    pub(crate) os_filter: OsFilter,
    pub(crate) status_filter: StatusFilter,
    pub(crate) toolbar_menu: Option<(ToolbarMenu, Point<Pixels>)>,
    pub(crate) selected_host_id: Option<HostId>,
    pub(crate) probes: HashMap<HostId, TimedProbe>,
    pub(crate) probing_hosts: HashSet<HostId>,
    pub(crate) probing_all: bool,
    pub(crate) distro_overrides: HashMap<HostId, LinuxDistroFlavor>,
    pub(crate) host_key_policies: HashMap<HostId, HostKeyPolicy>,
    pub(crate) drawer: Option<HostDrawerState>,
    pub(crate) browse: Option<BrowseState>,
    pub(crate) sftp_request_seq: u64,
    pub(crate) confirm_delete_host: Option<HostId>,
    pub(crate) modal_nav: ModalNav,
    pub(crate) context_menu: Option<HostContextMenu>,
    pub(crate) context_menu_nav: ContextMenuNav,
    pub(crate) banner: Option<StatusBanner>,
    pub(crate) grid_scroll_handle: UniformListScrollHandle,
    pub(crate) list_scroll_handle: UniformListScrollHandle,
    pub(crate) sftp_scroll_handle: UniformListScrollHandle,
    pub(crate) grid_cols: usize,
    pub(crate) root_origin: Arc<Mutex<(f32, f32)>>,
    pub(crate) root_width_px: Arc<Mutex<f32>>,
    pub(crate) generation: u64,
    pub(crate) cached_fleet: Option<CachedFleetSnapshot>,
    pub(crate) now_ms: i64,
    _subs: Vec<Subscription>,
}

impl Focusable for CloudHostsView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl CloudHostsView {
    /// Creates a new `CloudHostsView` bound to the shared `WorkbenchContext`.
    pub fn new(ctx: Arc<WorkbenchContext>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let theme = ctx.theme();
        let c_search = Arc::clone(&ctx);
        let search_input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::new("cloud-hosts-search-input")
                    .placeholder("Search hosts…")
                    .leading_icon(icon::SEARCH)
                    .height_px(26.0)
                    .radius_px(4.0)
                    .debug_selector("cloud-hosts-search-input")
                    .show_clear_button(true),
                theme,
                cx,
            )
            .with_theme_provider(Arc::new(move || c_search.theme()))
        });

        let c_sftp = Arc::clone(&ctx);
        let sftp_path_input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::new("cloud-hosts-sftp-path-input")
                    .placeholder("Remote folder path (e.g. /srv/app or ~)")
                    .leading_icon(icon::FOLDER)
                    .monospace(true)
                    .height_px(26.0)
                    .radius_px(4.0)
                    .bubble_escape(true),
                theme,
                cx,
            )
            .with_theme_provider(Arc::new(move || c_sftp.theme()))
        });

        let drawer_inputs = DrawerInputs::new(&ctx, cx);

        let sub_search = cx.subscribe(&search_input, |this, _, ev: &TextInputEvent, cx| match ev {
            TextInputEvent::Changed(txt) => {
                this.search_query = txt.clone();
                this.refresh_visible_hosts(cx);
            }
            TextInputEvent::Cancelled if !this.search_query.is_empty() => {
                this.search_query.clear();
                this.search_input.update(cx, |i, cx| i.clear(cx));
                this.refresh_visible_hosts(cx);
            }
            _ => {}
        });

        let sub_sftp = cx.subscribe(&sftp_path_input, |this, _, ev: &TextInputEvent, cx| {
            if let TextInputEvent::Submitted(path) = ev
                && let Some(host_id) = this.browse.as_ref().map(|b| b.host_id.clone())
            {
                this.browse_host_directory(host_id, path.clone(), false, cx);
            }
        });

        let sub_paste = cx.subscribe(
            &drawer_inputs.quick_paste,
            |this, _, ev: &TextInputEvent, cx| {
                if matches!(ev, TextInputEvent::Submitted(_)) {
                    this.apply_quick_paste(cx);
                }
            },
        );

        let mut view = Self {
            ctx: Arc::clone(&ctx),
            focus_handle: cx.focus_handle(),
            search_input,
            sftp_path_input,
            drawer_inputs,
            search_query: String::new(),
            view_mode: ViewMode::Grid,
            sort_order: SortOrder::Name,
            os_filter: OsFilter::All,
            status_filter: StatusFilter::All,
            toolbar_menu: None,
            selected_host_id: None,
            probes: HashMap::new(),
            probing_hosts: HashSet::new(),
            probing_all: false,
            distro_overrides: HashMap::new(),
            host_key_policies: HashMap::new(),
            drawer: None,
            browse: None,
            sftp_request_seq: 0,
            confirm_delete_host: None,
            modal_nav: ModalNav::new(cx),
            context_menu: None,
            context_menu_nav: ContextMenuNav::new(cx),
            banner: None,
            grid_scroll_handle: UniformListScrollHandle::new(),
            list_scroll_handle: UniformListScrollHandle::new(),
            sftp_scroll_handle: UniformListScrollHandle::new(),
            grid_cols: 2,
            root_origin: Arc::new(Mutex::new((0.0, 0.0))),
            root_width_px: Arc::new(Mutex::new(1024.0)),
            generation: 1,
            cached_fleet: None,
            now_ms: chrono::Utc::now().timestamp_millis(),
            _subs: vec![sub_search, sub_sftp, sub_paste],
        };

        view.load_persisted_state();
        view.sync_all_hosts_to_terminal_registry();
        if let Some(pending_host) = view.ctx.take_pending_add_project_host() {
            view.open_add_project_for_host(pending_host, Some(window), cx);
        }

        // Reactive UI event subscription (zero idle polling).
        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::HostsChanged
                        | UiRefreshEvent::OpenCloudHostsView
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::LayoutChanged
                        | UiRefreshEvent::ZoomChanged(_)
                )
            },
            |this, _events, cx| {
                this.refresh(cx);
            },
        );

        // Coarse 30s relative timestamp refresh ONLY when this view is visible & window is active.
        let timer_ctx = Arc::clone(&ctx);
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(Duration::from_secs(30))
                    .await;
                let visible = timer_ctx
                    .layout
                    .read()
                    .map(|l| l.active_memory().active_center_view == CenterViewKind::CloudHosts)
                    .unwrap_or(false);
                if !visible {
                    continue;
                }
                let updated = this.update(cx, |view, cx| {
                    if !view.probes.is_empty() {
                        view.now_ms = chrono::Utc::now().timestamp_millis();
                        cx.notify();
                    }
                });
                if updated.is_err() {
                    break;
                }
            }
        })
        .detach();

        view
    }

    /// Locked public API: inherent zero-argument focus handle accessor.
    pub fn focus_handle(&self) -> FocusHandle {
        self.focus_handle.clone()
    }

    /// Locked public API: opens the slide-over Add Cloud Host drawer.
    pub fn open_add_host_drawer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.populate_drawer_inputs(None, false, cx);
        self.drawer = Some(HostDrawerState::new_create());
        self.context_menu = None;
        self.toolbar_menu = None;
        self.drawer_inputs.quick_paste.read(cx).focus(window);
        cx.notify();
    }

    /// Locked public API: refreshes cached host catalog, probes, and pending add-project handoff.
    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        for (res, checked_at_ms) in self.ctx.remote_service.latest_probes() {
            let should_update = self
                .probes
                .get(&res.host)
                .map(|cur| checked_at_ms >= cur.checked_at_ms)
                .unwrap_or(true);
            if should_update {
                self.probes.insert(
                    res.host.clone(),
                    TimedProbe {
                        result: res,
                        checked_at_ms,
                    },
                );
            }
        }
        if let Some(pending_host) = self.ctx.take_pending_add_project_host() {
            self.open_add_project_for_host(pending_host, None, cx);
        }
        self.now_ms = chrono::Utc::now().timestamp_millis();
        self.bump_generation();
        cx.notify();
    }

    pub fn context_menu_open_for_test(&self) -> bool {
        self.context_menu.is_some()
    }

    pub fn drawer_open_for_test(&self) -> bool {
        self.drawer.is_some()
    }

    pub(crate) fn bump_generation(&mut self) {
        self.generation = self.generation.saturating_add(1);
    }

    fn refresh_visible_hosts(&mut self, cx: &mut Context<Self>) {
        self.grid_scroll_handle
            .scroll_to_item_strict(0, ScrollStrategy::Top);
        self.list_scroll_handle
            .scroll_to_item_strict(0, ScrollStrategy::Top);
        self.bump_generation();
        cx.notify();
    }

    fn render_catalog_menu(
        &self,
        mut spec: ContextMenuSpec,
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        if let Some(bounds) = self.ctx.bounds_registry.get_bounds("cloud-hosts-root") {
            spec = spec.constrain_to_pane(size(px(bounds.width), px(bounds.height)));
        }
        render_context_menu(spec, theme, &self.context_menu_nav, window, cx.entity_id())
    }

    pub(crate) fn tooltips_suppressed(&self) -> bool {
        self.context_menu.is_some()
            || self.toolbar_menu.is_some()
            || self.drawer.is_some()
            || self.confirm_delete_host.is_some()
            || self.ctx.workbench_overlay().is_some()
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = ev.keystroke.key.as_str();
        let mods = &ev.keystroke.modifiers;

        if key == "escape" {
            if self.confirm_delete_host.is_some() {
                self.confirm_delete_host = None;
                self.modal_nav.mark_closed();
                window.focus(&self.focus_handle);
                cx.notify();
                return;
            }
            if self.context_menu.is_some() {
                self.context_menu = None;
                cx.notify();
                return;
            }
            if self.toolbar_menu.take().is_some() {
                cx.notify();
                return;
            }
            if self.drawer.is_some() {
                self.close_drawer(window, cx);
                return;
            }
            if self.browse.is_some() {
                self.browse = None;
                cx.stop_propagation();
                window.focus(&self.focus_handle);
                cx.notify();
                return;
            }
            return;
        }

        if self.drawer.is_some() {
            if key == "tab" {
                cx.stop_propagation();
                self.cycle_drawer_focus(mods.shift, window, cx);
                return;
            }
            if key == "enter" && (mods.platform || mods.control) {
                cx.stop_propagation();
                self.save_drawer_host(window, cx);
                return;
            }
            return;
        }

        if self.search_input.read(cx).is_focused(window)
            || self.sftp_path_input.read(cx).is_focused(window)
        {
            return;
        }

        if mods.platform || mods.control || mods.alt {
            return;
        }
        match key {
            "/" => {
                self.search_input.read(cx).focus(window);
            }
            "n" => {
                self.open_add_host_drawer(window, cx);
            }
            "e" => {
                if let Some(id) = self.selected_host_id.clone() {
                    self.open_edit_host_drawer(id, window, cx);
                }
            }
            "r" => {
                if let Some(id) = self.selected_host_id.clone() {
                    self.probe_single_host(id, cx);
                }
            }
            "enter" => {
                if let Some(id) = self.selected_host_id.clone() {
                    self.open_ssh_terminal(id, None, cx);
                }
            }
            "down" | "right" | "up" | "left" => {
                self.ensure_fleet_snapshot_fresh();
                let step: isize = match key {
                    "right" => 1,
                    "left" => -1,
                    "down" => match self.view_mode {
                        ViewMode::Grid => self.grid_cols as isize,
                        ViewMode::List => 1,
                    },
                    _ => match self.view_mode {
                        ViewMode::Grid => -(self.grid_cols as isize),
                        ViewMode::List => -1,
                    },
                };
                let next = self.cached_fleet.as_ref().and_then(|f| {
                    step_host_selection(self.selected_host_id.as_ref(), &f.visible_hosts, step)
                });
                if let Some(id) = next {
                    self.selected_host_id = Some(id);
                    cx.notify();
                }
            }
            _ => {}
        }
    }

    fn render_delete_confirm_modal(
        &self,
        theme: &ThemeTokens,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let host_id = self.confirm_delete_host.as_ref()?.clone();
        let host = self.ctx.remote_service.get_host(&host_id);
        let label = host
            .as_ref()
            .map(|h| {
                if !h.alias.trim().is_empty() {
                    h.alias.clone()
                } else {
                    h.name.clone()
                }
            })
            .unwrap_or_else(|| host_id.as_str().to_owned());
        let view = cx.entity().downgrade();
        let cancel_v = view.clone();
        let cancel_btn_v = view.clone();
        let del_v = view;
        let del_id = host_id.clone();

        let spec = ConfirmModalSpec::new(
            "cloud-host-delete-modal",
            ModalTone::Danger,
            format!("Remove Cloud Host '{label}'?"),
            "This removes the host from Aexus Code and clears its cached probes and host-key policy. Hosts imported from ~/.ssh/config can be re-imported anytime.",
            move |_w, cx| {
                let _ = cancel_v.update(cx, |this, cx| {
                    this.confirm_delete_host = None;
                    this.modal_nav.mark_closed();
                    cx.notify();
                });
            },
        )
        .restore_focus(Some(self.focus_handle.clone()))
        .button(ModalButton::secondary(
            "cloud-host-delete-cancel",
            "Cancel",
            move |_w, cx| {
                let _ = cancel_btn_v.update(cx, |this, cx| {
                    this.confirm_delete_host = None;
                    this.modal_nav.mark_closed();
                    cx.notify();
                });
            },
        ))
        .button(ModalButton::danger(
            "cloud-host-delete-confirm",
            "Remove Host",
            move |_w, cx| {
                let _ = del_v.update(cx, |this, cx| {
                    this.confirm_delete_host_now(del_id.clone(), cx);
                });
            },
        ));

        Some(render_confirm_modal(spec, theme, &self.modal_nav, window))
    }
}

impl Render for CloudHostsView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let zoom = zoom_from_window(window).max(0.5);
        let logical_w = self
            .root_width_px
            .lock()
            .map(|g| *g / zoom)
            .unwrap_or(1024.0);
        let desired_cols = if logical_w >= 1150.0 {
            3
        } else if logical_w >= 690.0 {
            2
        } else {
            1
        };
        if self.grid_cols != desired_cols {
            self.grid_cols = desired_cols;
        }

        self.ensure_fleet_snapshot_fresh();
        let (all_count, visible_hosts, kpis, mounted_projects) = self
            .cached_fleet
            .as_ref()
            .map(|f| {
                (
                    f.all_hosts.len(),
                    Arc::clone(&f.visible_hosts),
                    f.kpis.clone(),
                    Arc::clone(&f.mounted_projects_by_host),
                )
            })
            .unwrap_or_else(|| {
                (
                    0,
                    Arc::from([]),
                    FleetKpis::default(),
                    Arc::new(HashMap::new()),
                )
            });

        if self.confirm_delete_host.is_none() {
            self.modal_nav.mark_closed();
        }

        let header = self.render_header(visible_hosts.len(), &kpis, logical_w, &theme, cx);
        let toolbar = self.render_toolbar(logical_w, &theme, cx);
        let banner = self.render_status_banner(&theme, cx);
        let fleet = self.render_fleet_area(
            all_count,
            visible_hosts,
            mounted_projects,
            logical_w,
            &theme,
            cx,
        );
        let sftp_panel = self.render_sftp_browser_panel(logical_w, &theme, cx);
        let toolbar_menu = self.render_toolbar_menu(&theme, window, cx);
        let ctx_menu = self.render_host_context_menu(&theme, window, cx);
        let drawer = self.render_host_drawer(&theme, cx);
        let delete_modal = self.render_delete_confirm_modal(&theme, window, cx);

        let origin_ref = Arc::clone(&self.root_origin);
        let width_ref = Arc::clone(&self.root_width_px);
        let bounds_reg = self.ctx.bounds_registry.clone();
        let root_weak = cx.entity().downgrade();

        div()
            .id("cloud-hosts-root")
            .track_focus(&self.focus_handle)
            .relative()
            .size_full()
            .min_w_0()
            .min_h_0()
            .bg(rgba_color(theme.editor_bg))
            .font(ui_font())
            .text_size(sp(TypeScale::TEXT_MD))
            .text_color(rgba_color(theme.text_primary))
            .flex()
            .flex_col()
            .on_key_down(cx.listener(Self::handle_key_down))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, _w, cx| {
                    let context_menu = this.context_menu.take().is_some();
                    let toolbar_menu = this.toolbar_menu.take().is_some();
                    if context_menu || toolbar_menu {
                        cx.notify();
                    }
                }),
            )
            .child(header)
            .when(all_count > 0, |el| el.child(toolbar))
            .when_some(banner, |el, b| el.child(b))
            .child(fleet)
            .when_some(sftp_panel, |el, p| el.child(p))
            .when_some(toolbar_menu, |el, p| el.child(p))
            .when_some(ctx_menu, |el, m| el.child(m))
            .when_some(drawer, |el, d| el.child(d))
            .when_some(delete_modal, |el, m| el.child(m))
            .child(
                canvas(
                    move |bounds, window, cx| {
                        bounds_reg.record_bounds("cloud-hosts-root", bounds);
                        if let Ok(mut o) = origin_ref.lock() {
                            *o = (f32::from(bounds.origin.x), f32::from(bounds.origin.y));
                        }
                        let new_w = f32::from(bounds.size.width);
                        let changed = width_ref
                            .lock()
                            .map(|mut w| {
                                let delta = (*w - new_w).abs();
                                *w = new_w;
                                delta > 2.0
                            })
                            .unwrap_or(false);
                        if changed {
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
    }
}
