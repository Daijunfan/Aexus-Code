//! Context menus, engine launcher popovers, and batch-delete confirmation dialog for
//! [`AdeActiveSessionsView`] and [`IdeSessionsLauncherView`] (`C-2`, `C-4`, `C-9`).

use std::sync::Arc;
use std::time::Duration;

use aexus_contract::SessionId;
use aexus_design::ColorRgba;
use aexus_session::discover_remote_live_sessions;
use gpui::prelude::*;
use gpui::{
    AnyElement, BoxShadow, Context, FontWeight, KeyDownEvent, MouseButton, Pixels, Point, Window,
    div, hsla, point, px, rgb,
};

use crate::assets::{codicon, icon};
use crate::components::{ContextMenuSpec, render_context_menu};
use crate::state::{UiRefreshEvent, WorkbenchContext, WorkbenchOverlay};
use crate::theme::{
    ICON_BADGE_PX, ICON_TOOLBAR_PX, ThemePalette, hsla_color, rgba_color, sp, ui_font,
};

use super::ade_active_sessions::{AdeActiveSessionsView, AdeRightMenu};
use super::ide_sessions_launcher::{
    IdeBatchDeleteModal, IdeLauncherMenu, IdeSessionsLauncherView,
};
use super::{
    ActiveTier, bounds_probe, classify_active_tier, default_launch_target, engine_launch_menu,
    resolve_host_alias, resolve_host_spec, resolve_project_label, resolve_workspace_canonical,
};

const ADE_PANE_SELECTOR: &str = "ade-right-active-sessions";
const IDE_PANE_SELECTOR: &str = "ide-right-sessions-launcher";

/// Converts a window-space mouse anchor into container-local `(x, y)` coordinates for
/// `ClampedMenuBox`, preventing double-addition of `bounds.origin` (`[UI-P0-02]`).
fn pane_local_xy(ctx: &WorkbenchContext, pane_selector: &str, anchor: Point<Pixels>) -> (f32, f32) {
    let (ax, ay) = (f32::from(anchor.x), f32::from(anchor.y));
    let pane = ctx
        .bounds_registry
        .get_bounds(pane_selector)
        .or_else(|| ctx.bounds_registry.get_bounds("right-panel-container"));
    match pane {
        Some(pane) => (ax - pane.x, ay - pane.y),
        None => (ax, ay),
    }
}

/// Anchors header button dropdowns (`+` / `⋯`) cleanly `2px` below the button's bottom edge in
/// container-local space when clicked from the header, or at the cursor for empty-state CTAs.
fn header_or_cursor_local_xy(
    ctx: &WorkbenchContext,
    pane_selector: &str,
    trigger_selector: &str,
    anchor: Point<Pixels>,
) -> (f32, f32) {
    let (ax, ay) = (f32::from(anchor.x), f32::from(anchor.y));
    let pane = ctx
        .bounds_registry
        .get_bounds(pane_selector)
        .or_else(|| ctx.bounds_registry.get_bounds("right-panel-container"));
    if let Some(pane) = pane {
        if let Some(trigger) = ctx.bounds_registry.get_bounds(trigger_selector)
            && ay <= trigger.y + trigger.height + 6.0
        {
            return (
                trigger.x - pane.x,
                trigger.y + trigger.height - pane.y + 2.0,
            );
        }
        return (ax - pane.x, ay - pane.y);
    }
    (ax, ay)
}

impl AdeActiveSessionsView {
    pub(super) fn render_active_menu(
        &self,
        palette: &ThemePalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        match self.active_menu.clone()? {
            AdeRightMenu::MonitoredHosts => Some(self.render_monitored_hosts_menu(palette, window, cx)),
            AdeRightMenu::EngineLauncher(anchor) => {
                let (x, y) = header_or_cursor_local_xy(
                    &self.ctx,
                    ADE_PANE_SELECTOR,
                    "ade-active-new-btn",
                    anchor,
                );
                let (cwd, host, ws_id) = default_launch_target(&self.ctx);
                let project = resolve_project_label(&self.ctx, &host, &cwd, None, ws_id.as_ref());
                let target = resolve_host_alias(&self.ctx, &host)
                    .map_or_else(|| project.clone(), |alias| format!("{project} · {alias}"));
                let spec = ContextMenuSpec::new(
                    "ade-active-engine-launcher",
                    x,
                    y,
                    cx.listener(|this, _, _, cx| {
                        this.active_menu = None;
                        cx.notify();
                    }),
                )
                .min_width(212.0)
                .restore_focus(Some(self.focus_handle()))
                .header(format!("New session in {target}"));
                let view = cx.entity();
                let spec = engine_launch_menu(spec, palette, move |engine, cx| {
                    view.update(cx, |this, cx| {
                        this.active_menu = None;
                        if let Err(err) = this.ctx.create_and_open_native_session(
                            engine,
                            cwd.clone(),
                            host.clone(),
                            ws_id.clone(),
                        ) {
                            this.ctx
                                .set_status_notice(format!("Failed to start session: {err}"), true);
                        }
                        this.refresh(cx);
                    });
                });
                Some(render_context_menu(
                    spec,
                    &palette.tokens,
                    &self.menu_nav,
                    window,
                    cx.entity_id(),
                ))
            }
            AdeRightMenu::HeaderMore(anchor) => {
                let (x, y) = header_or_cursor_local_xy(
                    &self.ctx,
                    ADE_PANE_SELECTOR,
                    "ade-active-more-btn",
                    anchor,
                );
                let mut spec = ContextMenuSpec::new(
                    "ade-active-header-more",
                    x,
                    y,
                    cx.listener(|this, _, _, cx| {
                        this.active_menu = None;
                        cx.notify();
                    }),
                )
                .restore_focus(Some(self.focus_handle()));
                if super::narrow_header(&self.ctx) {
                    let (icon, label) = self.group_action();
                    spec = spec
                        .action_with_icon(
                            "ade-active-group-compact",
                            label,
                            icon,
                            None::<&str>,
                            cx.listener(|this, _, _, cx| {
                                this.active_menu = None;
                                this.toggle_group_mode(cx);
                            }),
                        )
                        .separator();
                }
                let spec = spec
                    .action_with_icon(
                        "ade-stop-idle",
                        "Stop All Idle",
                        icon::DEBUG_STOP,
                        None::<&str>,
                        cx.listener(|this, _, _, cx| {
                            this.active_menu = None;
                            this.terminate_tier(ActiveTier::Idle, Some("Stopped idle"), cx);
                        }),
                    )
                    .action_with_icon(
                        "ade-clear-exited",
                        "Clear Exited",
                        icon::CLEAR_ALL,
                        None::<&str>,
                        cx.listener(|this, _, _, cx| {
                            this.active_menu = None;
                            this.terminate_tier(ActiveTier::Exited, None, cx);
                        }),
                    )
                    .separator()
                    .action_with_icon(
                        "ade-refresh-active",
                        "Refresh",
                        icon::REFRESH,
                        None::<&str>,
                        cx.listener(|this, _, _, cx| {
                            this.active_menu = None;
                            this.refresh(cx);
                            let ctx = Arc::clone(&this.ctx);
                            let remote_specs: Vec<_> = this
                                .monitored_hosts
                                .iter()
                                .filter(|h| !h.is_local())
                                .filter_map(|h| resolve_host_spec(&this.ctx, h))
                                .collect();
                            this.ctx.tokio_rt.spawn(async move {
                                ctx.session_manager.refresh_running_external_sessions().await;
                                for spec in remote_specs {
                                    if let Ok(Ok(items)) = tokio::time::timeout(
                                        Duration::from_secs(8),
                                        discover_remote_live_sessions(&spec),
                                    )
                                    .await
                                    {
                                        ctx.session_manager
                                            .update_remote_live_activity(&spec.id, items)
                                            .await;
                                    }
                                }
                                ctx.refresh_cached_sessions_async().await;
                                ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
                                ctx.notify_ui(UiRefreshEvent::SessionChanged);
                            });
                        }),
                    );
                Some(render_context_menu(
                    spec,
                    &palette.tokens,
                    &self.menu_nav,
                    window,
                    cx.entity_id(),
                ))
            }
            AdeRightMenu::RowContext { session, anchor } => {
                let (x, y) = pane_local_xy(&self.ctx, ADE_PANE_SELECTOR, anchor);
                let sid = session.session_id.clone();
                let snap_open = (*session).clone();
                let (s_ren, s_int, s_res) = (sid.clone(), sid.clone(), sid.clone());
                let (s_term, s_close, s_hide, title_ren) =
                    (sid.clone(), sid.clone(), sid.clone(), session.title.clone());
                let (host_sh, cwd_sh, ws_hide) = (
                    session.host.clone(),
                    session.cwd.clone(),
                    session.workspace_id.clone(),
                );
                let matched_workspace = resolve_workspace_canonical(
                    &self.ctx,
                    &session.host,
                    &session.cwd,
                    session.workspace_id.as_ref(),
                );
                let proj_del = resolve_project_label(
                    &self.ctx,
                    &session.host,
                    &session.cwd,
                    session.workspace_name.as_deref(),
                    session.workspace_id.as_ref(),
                );
                let src_path = self
                    .ctx
                    .cached_sessions()
                    .iter()
                    .find(|s| s.id == sid)
                    .and_then(|s| s.source_path.clone());
                let del_overlay = WorkbenchOverlay::DeleteSessionModal {
                    session_id: sid.clone(),
                    title: session.title.clone(),
                    engine: session.engine,
                    project_name: proj_del,
                    source_path: src_path,
                    workspace_id: session.workspace_id.clone(),
                };
                let has_managed_pty = session.terminal_id.is_some() && !session.externally_managed;
                let is_open_webview = !has_managed_pty
                    && !session.externally_managed
                    && session.open_in_center_tab
                    && self.ctx.is_session_using_webview(&sid);
                let is_running = classify_active_tier(&session) == ActiveTier::Running;
                let shell_label = if session.host.is_local() {
                    "Open Project Shell Terminal"
                } else {
                    "Open Remote SSH Terminal"
                };

                let spec = ContextMenuSpec::new(
                    "ade-active-row-menu",
                    x,
                    y,
                    cx.listener(|this, _, _, cx| {
                        this.active_menu = None;
                        cx.notify();
                    }),
                )
                .min_width(216.0)
                .restore_focus(Some(self.focus_handle()))
                .action_with_icon(
                    "ade-row-open",
                    "Open in Main Area",
                    icon::GO_TO_FILE,
                    Some("Enter"),
                    cx.listener(move |this, _, _, cx| {
                        this.active_menu = None;
                        this.open_active_session(&snap_open, true);
                        cx.notify();
                    }),
                )
                .action_with_icon(
                    "ade-row-rename",
                    "Rename Session…",
                    icon::EDIT,
                    Some("F2"),
                    cx.listener(move |this, _, window, cx| {
                        this.active_menu = None;
                        this.start_inline_rename(s_ren.clone(), title_ren.clone(), window, cx);
                    }),
                );

                let mut spec = if has_managed_pty {
                    let mut s = spec;
                    if is_running {
                        s = s.action_with_icon(
                            "ade-row-interrupt",
                            "Interrupt (Ctrl+C)",
                            icon::DEBUG_STOP,
                            None::<&str>,
                            cx.listener(move |this, _, _, cx| {
                                this.active_menu = None;
                                if let Err(err) = this.ctx.interrupt_session(&s_int) {
                                    this.ctx
                                        .set_status_notice(format!("Interrupt failed: {err}"), true);
                                }
                                this.refresh(cx);
                            }),
                        );
                    }
                    s.action_with_icon(
                        "ade-row-restart",
                        "Restart / Resume Session",
                        icon::DEBUG_RESTART,
                        None::<&str>,
                        cx.listener(move |this, _, _, cx| {
                            this.active_menu = None;
                            if let Err(err) = this.ctx.restart_session_pty(&s_res) {
                                this.ctx
                                    .set_status_notice(format!("Restart failed: {err}"), true);
                            }
                            this.refresh(cx);
                        }),
                    )
                    .action_with_icon(
                        "ade-row-terminate",
                        "Terminate Session Process",
                        icon::CLOSE,
                        None::<&str>,
                        cx.listener(move |this, _, _, cx| {
                            this.active_menu = None;
                            if let Err(err) = this.ctx.terminate_session_pty(&s_term) {
                                this.ctx
                                    .set_status_notice(format!("Terminate failed: {err}"), true);
                            }
                            this.refresh(cx);
                        }),
                    )
                } else if is_open_webview {
                    spec.action_with_icon(
                        "ade-row-close-tab",
                        "Close Session Tab",
                        icon::CLOSE,
                        None::<&str>,
                        cx.listener(move |this, _, _, cx| {
                            this.active_menu = None;
                            this.ctx.close_and_dispose_webview_session(&s_close);
                            this.refresh(cx);
                        }),
                    )
                } else {
                    spec
                };

                spec = spec.action_with_icon(
                    "ade-row-shell",
                    shell_label,
                    icon::TERMINAL,
                    None::<&str>,
                    cx.listener(move |this, _, _, cx| {
                        this.active_menu = None;
                        this.ctx.open_session_terminal(&host_sh, &cwd_sh);
                        cx.notify();
                    }),
                );

                if let Some(workspace) = matched_workspace {
                    let ws_target = workspace.id;
                    spec = spec.action_with_icon(
                        "ade-row-diff",
                        "View Project Changes",
                        icon::GIT_COMPARE,
                        None::<&str>,
                        cx.listener(move |this, _, _, cx| {
                            this.active_menu = None;
                            let selected = if this.ctx.focused_workspace_id().is_some() {
                                this.ctx.focused_workspace_id().as_ref() == Some(&ws_target)
                                    || this.ctx.focus_workspace(&ws_target)
                            } else {
                                this.ctx.select_workspace(&ws_target)
                            };
                            if selected {
                                this.ctx.open_diff_tab();
                            } else {
                                this.ctx.set_status_notice(
                                    "The session's project workspace is no longer available.",
                                    true,
                                );
                            }
                            cx.notify();
                        }),
                    );
                }

                spec = spec.separator().action_with_icon(
                    "ade-row-hide",
                    "Hide from Project",
                    icon::EYE_CLOSED,
                    None::<&str>,
                    cx.listener(move |this, _, _, cx| {
                        this.active_menu = None;
                        if let Err(err) = this.ctx.hide_session(&s_hide, ws_hide.clone()) {
                            this.ctx
                                .set_status_notice(format!("Hide session failed: {err}"), true);
                        }
                        this.refresh(cx);
                    }),
                );
                let spec = if session.externally_managed {
                    spec
                } else {
                    spec.danger_with_icon(
                        "ade-row-delete",
                        "Delete Permanently…",
                        icon::TRASH,
                        None::<&str>,
                        cx.listener(move |this, _, _, cx| {
                            this.active_menu = None;
                            this.ctx.open_workbench_overlay(del_overlay.clone());
                            cx.notify();
                        }),
                    )
                };
                Some(render_context_menu(
                    spec,
                    &palette.tokens,
                    &self.menu_nav,
                    window,
                    cx.entity_id(),
                ))
            }
        }
    }
}

impl IdeSessionsLauncherView {
    pub(super) fn render_active_menu(
        &self,
        palette: &ThemePalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        match self.active_menu.clone()? {
            IdeLauncherMenu::EngineLauncher(anchor) => {
                let (x, y) = header_or_cursor_local_xy(
                    &self.ctx,
                    IDE_PANE_SELECTOR,
                    "ide-sessions-new-btn",
                    anchor,
                );
                let (cwd, host, ws_id) = default_launch_target(&self.ctx);
                let project = resolve_project_label(&self.ctx, &host, &cwd, None, ws_id.as_ref());
                let target = resolve_host_alias(&self.ctx, &host)
                    .map_or_else(|| project.clone(), |alias| format!("{project} · {alias}"));
                let spec = ContextMenuSpec::new(
                    "ide-sessions-engine-launch-pop",
                    x,
                    y,
                    cx.listener(|this, _, _, cx| {
                        this.active_menu = None;
                        cx.notify();
                    }),
                )
                .min_width(212.0)
                .restore_focus(Some(self.focus_handle.clone()))
                .header(format!("New session in {target}"));
                let view = cx.entity();
                let spec = engine_launch_menu(spec, palette, move |engine, cx| {
                    view.update(cx, |this, cx| {
                        this.active_menu = None;
                        if let Err(err) = this.ctx.create_and_open_native_session(
                            engine,
                            cwd.clone(),
                            host.clone(),
                            ws_id.clone(),
                        ) {
                            this.ctx
                                .set_status_notice(format!("Failed to start session: {err}"), true);
                        }
                        cx.notify();
                    });
                });
                Some(render_context_menu(
                    spec,
                    &palette.tokens,
                    &self.menu_nav,
                    window,
                    cx.entity_id(),
                ))
            }
            IdeLauncherMenu::HeaderMore(anchor) => {
                let (x, y) = header_or_cursor_local_xy(
                    &self.ctx,
                    IDE_PANE_SELECTOR,
                    "ide-sessions-more-btn",
                    anchor,
                );
                let mut spec = ContextMenuSpec::new(
                    "ide-sessions-header-more",
                    x,
                    y,
                    cx.listener(|this, _, _, cx| {
                        this.active_menu = None;
                        cx.notify();
                    }),
                )
                .min_width(210.0)
                .restore_focus(Some(self.focus_handle()));
                if super::narrow_header(&self.ctx) && self.ctx.current_workspace().is_some() {
                    spec = spec.action_with_icon(
                        "ide-sessions-refresh-compact",
                        "Refresh Project Sessions",
                        icon::REFRESH,
                        None::<&str>,
                        cx.listener(|this, _, _, cx| {
                            this.active_menu = None;
                            this.trigger_rescan();
                            cx.notify();
                        }),
                    );
                }
                spec = if self.show_hidden {
                    spec.action_with_icon(
                        "ide-toggle-hidden",
                        "Show Hidden Sessions",
                        icon::CHECK,
                        None::<&str>,
                        cx.listener(|this, _, _, cx| {
                            this.active_menu = None;
                            this.show_hidden = false;
                            this.list_state.reset(0);
                            this.prev_list_rows.clear();
                            cx.notify();
                        }),
                    )
                } else {
                    spec.action(
                        "ide-toggle-hidden",
                        "Show Hidden Sessions",
                        None::<&str>,
                        cx.listener(|this, _, _, cx| {
                            this.active_menu = None;
                            this.show_hidden = true;
                            this.list_state.reset(0);
                            this.prev_list_rows.clear();
                            cx.notify();
                        }),
                    )
                };
                Some(render_context_menu(
                    spec,
                    &palette.tokens,
                    &self.menu_nav,
                    window,
                    cx.entity_id(),
                ))
            }
            IdeLauncherMenu::RowContext { session, anchor } => {
                let (x, y) = pane_local_xy(&self.ctx, IDE_PANE_SELECTOR, anchor);
                if self.selected_sessions.len() > 1 && self.selected_sessions.contains(&session.id) {
                    let mut ids: Vec<SessionId> = self
                        .visible_session_order
                        .iter()
                        .filter(|id| self.selected_sessions.contains(*id))
                        .cloned()
                        .collect();
                    for id in &self.selected_sessions {
                        if !ids.contains(id) {
                            ids.push(id.clone());
                        }
                    }
                    let count = ids.len();
                    let (ids_open, ids_hide, ids_del) = (ids.clone(), ids.clone(), ids);
                    let ws_hide = session.workspace_id.clone();
                    let ws_del = session.workspace_id.clone();
                    let spec = ContextMenuSpec::new(
                        "ide-session-multi-menu",
                        x,
                        y,
                        cx.listener(|this, _, _, cx| {
                            this.active_menu = None;
                            cx.notify();
                        }),
                    )
                    .min_width(220.0)
                    .restore_focus(Some(self.focus_handle()))
                    .action_with_icon(
                        "ide-multi-open",
                        format!("Open {count} Sessions"),
                        icon::GO_TO_FILE,
                        None::<&str>,
                        cx.listener(move |this, _, _, cx| {
                            this.active_menu = None;
                            for sid in &ids_open {
                                if let Err(err) =
                                    this.ctx.open_or_focus_agent_session_tab(sid.clone())
                                {
                                    this.ctx.set_status_notice(
                                        format!("Failed to open session: {err}"),
                                        true,
                                    );
                                    break;
                                }
                            }
                            cx.notify();
                        }),
                    )
                    .action_with_icon(
                        "ide-multi-hide",
                        format!("Remove / Hide {count} Sessions"),
                        icon::EYE_CLOSED,
                        None::<&str>,
                        cx.listener(move |this, _, _, cx| {
                            this.active_menu = None;
                            match this.ctx.hide_sessions_batch(&ids_hide, ws_hide.clone()) {
                                Ok(n) => {
                                    this.selected_sessions.clear();
                                    this.ctx.set_status_notice(
                                        format!("Hidden {n} session(s)"),
                                        false,
                                    );
                                }
                                Err(err) => {
                                    this.ctx.set_status_notice(
                                        format!("Failed to hide sessions: {err}"),
                                        true,
                                    );
                                }
                            }
                            cx.notify();
                        }),
                    )
                    .separator()
                    .danger_with_icon(
                        "ide-multi-delete",
                        format!("Delete {count} Sessions Permanently…"),
                        icon::TRASH,
                        None::<&str>,
                        cx.listener(move |this, _, _, cx| {
                            this.active_menu = None;
                            this.batch_delete_modal = Some(IdeBatchDeleteModal {
                                session_ids: ids_del.clone(),
                                workspace_id: ws_del.clone(),
                                delete_disk_transcripts: false,
                            });
                            cx.notify();
                        }),
                    );
                    return Some(render_context_menu(
                        spec,
                        &palette.tokens,
                        &self.menu_nav,
                        window,
                        cx.entity_id(),
                    ));
                }

                let sid = session.id.clone();
                let (s_open, s_ren, s_hide) = (sid.clone(), sid.clone(), sid.clone());
                let (host_sh, cwd_sh) = (session.host.clone(), session.cwd.clone());
                let (title_ren, ws_hide, is_hidden) = (
                    session.effective_title().to_owned(),
                    session.workspace_id.clone(),
                    session.hidden,
                );
                let proj_del = resolve_project_label(
                    &self.ctx,
                    &session.host,
                    &session.cwd,
                    None,
                    session.workspace_id.as_ref(),
                );
                let del_overlay = WorkbenchOverlay::DeleteSessionModal {
                    session_id: sid,
                    title: title_ren.clone(),
                    engine: session.engine,
                    project_name: proj_del,
                    source_path: session.source_path.clone(),
                    workspace_id: session.workspace_id.clone(),
                };
                let mut spec = ContextMenuSpec::new(
                    "ide-session-row-menu",
                    x,
                    y,
                    cx.listener(|this, _, _, cx| {
                        this.active_menu = None;
                        cx.notify();
                    }),
                )
                .min_width(208.0)
                .restore_focus(Some(self.focus_handle()))
                .action_with_icon(
                    "ide-row-open",
                    "Open in Main Area",
                    icon::GO_TO_FILE,
                    Some("Enter"),
                    cx.listener(move |this, _, _, cx| {
                        this.active_menu = None;
                        if let Err(err) = this.ctx.open_or_focus_agent_session_tab(s_open.clone()) {
                            this.ctx
                                .set_status_notice(format!("Failed to open session: {err}"), true);
                        }
                        cx.notify();
                    }),
                )
                .action_with_icon(
                    "ide-row-rename",
                    "Rename Session…",
                    icon::EDIT,
                    Some("F2"),
                    cx.listener(move |this, _, window, cx| {
                        this.active_menu = None;
                        this.start_inline_rename(s_ren.clone(), title_ren.clone(), window, cx);
                    }),
                )
                .action_with_icon(
                    "ide-row-shell",
                    if session.host.is_local() {
                        "Open Project Shell Terminal"
                    } else {
                        "Open Remote SSH Terminal"
                    },
                    icon::TERMINAL,
                    None::<&str>,
                    cx.listener(move |this, _, _, cx| {
                        this.active_menu = None;
                        this.ctx.open_session_terminal(&host_sh, &cwd_sh);
                        cx.notify();
                    }),
                );
                spec = if is_hidden {
                    spec.action_with_icon(
                        "ide-row-restore",
                        "Restore to Project",
                        icon::EYE,
                        None::<&str>,
                        cx.listener(move |this, _, _, cx| {
                            this.active_menu = None;
                            if let Err(err) = this.ctx.restore_session(&s_hide) {
                                this.ctx.set_status_notice(
                                    format!("Restore session failed: {err}"),
                                    true,
                                );
                            }
                            cx.notify();
                        }),
                    )
                } else {
                    spec.action_with_icon(
                        "ide-row-hide",
                        "Hide from Project",
                        icon::EYE_CLOSED,
                        None::<&str>,
                        cx.listener(move |this, _, _, cx| {
                            this.active_menu = None;
                            if let Err(err) = this.ctx.hide_session(&s_hide, ws_hide.clone()) {
                                this.ctx.set_status_notice(
                                    format!("Hide session failed: {err}"),
                                    true,
                                );
                            }
                            cx.notify();
                        }),
                    )
                };
                spec = spec.separator().danger_with_icon(
                    "ide-row-delete",
                    "Delete Permanently…",
                    icon::TRASH,
                    None::<&str>,
                    cx.listener(move |this, _, _, cx| {
                        this.active_menu = None;
                        this.ctx.open_workbench_overlay(del_overlay.clone());
                        cx.notify();
                    }),
                );
                Some(render_context_menu(
                    spec,
                    &palette.tokens,
                    &self.menu_nav,
                    window,
                    cx.entity_id(),
                ))
            }
        }
    }

    /// Renders a native confirmation modal dialog for multi-session permanent deletion
    /// (`[UI-P0-05]`), aligned with single-session `DeleteSessionModal` and safe in narrow panes.
    pub(super) fn render_batch_delete_modal(
        &self,
        palette: &ThemePalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        let modal = self.batch_delete_modal.clone()?;
        let count = modal.session_ids.len();
        let checked = modal.delete_disk_transcripts;
        let (ids_hide, ws_hide) = (modal.session_ids.clone(), modal.workspace_id.clone());
        let ids_del = modal.session_ids;

        if !self.modal_nav.focus_handle.is_focused(window) {
            window.focus(&self.modal_nav.focus_handle);
        }

        let theme = palette.tokens;
        let is_dark = palette.is_dark;
        let pane_w = self
            .ctx
            .bounds_registry
            .get_bounds(IDE_PANE_SELECTOR)
            .or_else(|| self.ctx.bounds_registry.get_bounds("right-panel-container"))
            .map_or(280.0, |b| b.width);
        let compact = pane_w < 300.0;
        let max_dialog_h = (f32::from(window.viewport_size().height) - 24.0).max(140.0);

        let backdrop_col = rgba_color(ColorRgba::from_rgba(0, 0, 0, 115));
        let sec_bg = rgba_color(if theme.button_sec_bg.a() == 0 {
            ColorRgba::from_rgb(0x313131)
        } else {
            theme.button_sec_bg
        });
        let sec_hover_bg = rgba_color(if is_dark {
            ColorRgba::from_rgb(0x3C3C3C)
        } else {
            ColorRgba::from_rgb(0xCCCCCC)
        });
        let sec_active_bg = rgba_color(theme.toolbar_active_bg);
        let danger_bg = rgba_color(theme.button_danger_bg);
        let danger_hover_bg = rgba_color(if is_dark {
            ColorRgba::from_rgb(0xD93838)
        } else {
            ColorRgba::from_rgb(0xB92529)
        });
        let cb_hover_bg = palette.list_hover_bg();

        let cb_row = div()
            .id("ide-batch-delete-disk-transcript-cb")
            .debug_selector(|| "ide-batch-delete-disk-transcript-cb".to_owned())
            .relative()
            .px(sp(4.0))
            .py(sp(3.0))
            .rounded(px(4.0))
            .flex()
            .items_start()
            .gap(sp(7.0))
            .cursor_pointer()
            .hover(move |s| s.bg(cb_hover_bg))
            .active(move |s| s.bg(sec_active_bg))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, _, cx| {
                    cx.stop_propagation();
                    if let Some(ref mut m) = this.batch_delete_modal {
                        m.delete_disk_transcripts = !m.delete_disk_transcripts;
                        cx.notify();
                    }
                }),
            )
            .child(
                div()
                    .mt(sp(2.0))
                    .size(sp(14.0))
                    .rounded(px(2.0))
                    .flex_shrink_0()
                    .bg(if checked {
                        rgba_color(theme.button_bg)
                    } else {
                        rgba_color(theme.input_bg)
                    })
                    .border_1()
                    .border_color(if checked {
                        rgba_color(theme.button_bg)
                    } else {
                        rgba_color(theme.input_border)
                    })
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(checked, |el| {
                        el.child(codicon(
                            icon::CHECK,
                            ICON_BADGE_PX,
                            hsla_color(ColorRgba::from_rgb(0xFFFFFF)),
                        ))
                    }),
            )
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .text_size(sp(11.5))
                    .line_height(sp(16.0))
                    .text_color(rgba_color(theme.text_primary))
                    .child("Also delete local CLI session transcript files on disk"),
            )
            .child(bounds_probe(
                self.ctx.bounds_registry.clone(),
                "ide-batch-delete-disk-transcript-cb",
            ));

        let hide_btn = div()
            .id("ide-batch-delete-hide-instead-btn")
            .debug_selector(|| "ide-batch-delete-hide-instead-btn".to_owned())
            .relative()
            .max_w_full()
            .min_w_0()
            .px(sp(10.0))
            .h(sp(26.0))
            .rounded(px(4.0))
            .bg(sec_bg)
            .border_1()
            .border_color(rgba_color(theme.menu_border))
            .flex()
            .items_center()
            .justify_center()
            .whitespace_nowrap()
            .text_size(sp(11.5))
            .text_color(rgba_color(theme.text_primary))
            .cursor_pointer()
            .hover(move |s| s.bg(sec_hover_bg))
            .active(move |s| s.bg(sec_active_bg))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |this, _, window, cx| {
                cx.stop_propagation();
                this.batch_delete_modal = None;
                this.modal_nav.mark_closed();
                match this.ctx.hide_sessions_batch(&ids_hide, ws_hide.clone()) {
                    Ok(n) => {
                        this.selected_sessions.clear();
                        this.ctx
                            .set_status_notice(format!("Hidden {n} session(s)"), false);
                    }
                    Err(err) => {
                        this.ctx
                            .set_status_notice(format!("Failed to hide sessions: {err}"), true);
                    }
                }
                window.focus(&this.focus_handle);
                cx.notify();
            }))
            .child(div().min_w_0().truncate().child("Hide Instead"));

        let cancel_btn = div()
            .id("ide-batch-delete-cancel-btn")
            .debug_selector(|| "ide-batch-delete-cancel-btn".to_owned())
            .relative()
            .max_w_full()
            .min_w_0()
            .px(sp(10.0))
            .h(sp(26.0))
            .rounded(px(4.0))
            .bg(sec_bg)
            .border_1()
            .border_color(rgba_color(theme.menu_border))
            .flex()
            .items_center()
            .justify_center()
            .whitespace_nowrap()
            .text_size(sp(11.5))
            .text_color(rgba_color(theme.text_primary))
            .cursor_pointer()
            .hover(move |s| s.bg(sec_hover_bg))
            .active(move |s| s.bg(sec_active_bg))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(|this, _, window, cx| {
                cx.stop_propagation();
                this.batch_delete_modal = None;
                this.modal_nav.mark_closed();
                window.focus(&this.focus_handle);
                cx.notify();
            }))
            .child(div().min_w_0().truncate().child("Cancel"));

        let confirm_btn = div()
            .id("ide-batch-delete-confirm-btn")
            .debug_selector(|| "ide-batch-delete-confirm-btn".to_owned())
            .relative()
            .max_w_full()
            .min_w_0()
            .px(sp(10.0))
            .h(sp(26.0))
            .rounded(px(4.0))
            .bg(danger_bg)
            .flex()
            .items_center()
            .justify_center()
            .whitespace_nowrap()
            .text_size(sp(11.5))
            .font_weight(FontWeight::MEDIUM)
            .text_color(rgb(0xFFFFFF))
            .cursor_pointer()
            .hover(move |s| s.bg(danger_hover_bg))
            .active(|s| s.opacity(0.88))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |this, _, window, cx| {
                cx.stop_propagation();
                let delete_disk = this
                    .batch_delete_modal
                    .as_ref()
                    .is_some_and(|m| m.delete_disk_transcripts);
                this.batch_delete_modal = None;
                this.modal_nav.mark_closed();
                match this
                    .ctx
                    .delete_sessions_permanently_batch(&ids_del, delete_disk)
                {
                    Ok(n) => {
                        this.selected_sessions.clear();
                        this.ctx
                            .set_status_notice(format!("Deleted {n} session(s)"), false);
                    }
                    Err(err) => {
                        this.ctx
                            .set_status_notice(format!("Failed to delete sessions: {err}"), true);
                    }
                }
                window.focus(&this.focus_handle);
                cx.notify();
            }))
            .child(bounds_probe(
                self.ctx.bounds_registry.clone(),
                "ide-batch-delete-confirm-btn",
            ))
            .child(div().min_w_0().truncate().child(format!("Delete {count} Sessions")));

        let dialog = div()
            .id("ide-session-batch-delete-modal-dialog")
            .debug_selector(|| "ide-session-batch-delete-modal-dialog".to_owned())
            .relative()
            .w(sp(380.0))
            .max_w_full()
            .max_h(px(max_dialog_h))
            .overflow_y_scroll()
            .p(sp(if compact { 12.0 } else { 16.0 }))
            .rounded(px(6.0))
            .bg(rgba_color(theme.menu_bg))
            .border_1()
            .border_color(rgba_color(theme.menu_border))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if is_dark { 0.48 } else { 0.22 }),
                offset: point(px(0.0), px(4.0)),
                blur_radius: px(16.0),
                spread_radius: px(0.0),
            }])
            .font(ui_font())
            .flex()
            .flex_col()
            .gap(sp(8.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(bounds_probe(
                self.ctx.bounds_registry.clone(),
                "ide-session-batch-delete-modal-dialog",
            ))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(sp(7.0))
                    .child(codicon(
                        icon::WARNING,
                        ICON_TOOLBAR_PX,
                        hsla_color(theme.status_waiting),
                    ))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .text_size(sp(13.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_strong))
                            .child(format!("Delete {count} Sessions Permanently?")),
                    ),
            )
            .child(
                div()
                    .text_size(sp(12.0))
                    .line_height(sp(17.0))
                    .text_color(rgba_color(theme.text_primary))
                    .child(format!(
                        "This will stop any running processes among the {count} selected sessions, close their tabs, and permanently remove them from Aexus Code."
                    )),
            )
            .child(cb_row)
            .child(
                div()
                    .pt(sp(4.0))
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .justify_end()
                    .gap(sp(6.0))
                    .child(hide_btn)
                    .child(cancel_btn)
                    .child(confirm_btn),
            );

        Some(
            div()
                .id("ide-session-batch-delete-modal")
                .debug_selector(|| "ide-session-batch-delete-modal-backdrop".to_owned())
                .occlude()
                .track_focus(&self.modal_nav.focus_handle)
                .absolute()
                .inset_0()
                .px(sp(if compact { 8.0 } else { 14.0 }))
                .bg(backdrop_col)
                .flex()
                .items_center()
                .justify_center()
                .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                    cx.stop_propagation();
                    if ev.keystroke.key.as_str() == "escape" {
                        this.batch_delete_modal = None;
                        this.modal_nav.mark_closed();
                        window.focus(&this.focus_handle);
                        cx.notify();
                    }
                }))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, _, window, cx| {
                        cx.stop_propagation();
                        this.batch_delete_modal = None;
                        this.modal_nav.mark_closed();
                        window.focus(&this.focus_handle);
                        cx.notify();
                    }),
                )
                .child(dialog)
                .into_any_element(),
        )
    }
}
