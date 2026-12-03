//! Context menus and engine filter/launcher popovers for [`AdeActiveSessionsView`] and
//! [`IdeSessionsLauncherView`] (`C-2`, `C-4`, `C-9`).

use aexus_contract::SessionId;
use gpui::{AnyElement, Context, Window};

use crate::assets::icon;
use crate::components::{ContextMenuSpec, render_context_menu};
use crate::state::WorkbenchOverlay;
use crate::theme::ThemePalette;

use super::ade_active_sessions::{AdeActiveSessionsView, AdeRightMenu};
use super::ide_sessions_launcher::{IdeLauncherMenu, IdeSessionsLauncherView};
use super::{
    ActiveTier, default_launch_target, engine_launch_menu,
    resolve_host_alias, resolve_project_label,
};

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
                let (cwd, host, ws_id) = default_launch_target(&self.ctx);
                let project = resolve_project_label(&self.ctx, &host, &cwd, None, ws_id.as_ref());
                let target = resolve_host_alias(&self.ctx, &host)
                    .map_or_else(|| project.clone(), |alias| format!("{project} · {alias}"));
                let spec = ContextMenuSpec::new(
                    "ade-active-engine-launcher",
                    f32::from(anchor.x),
                    f32::from(anchor.y),
                    cx.listener(|this, _, _, cx| { this.active_menu = None; cx.notify(); }),
                )
                .min_width(212.0)
                .restore_focus(Some(self.focus_handle()))
                .header(format!("New session in {target}"));
                let view = cx.entity();
                let spec = engine_launch_menu(spec, palette, move |engine, cx| {
                    view.update(cx, |this, cx| {
                        this.active_menu = None;
                        if let Err(err) = this.ctx.create_and_open_native_session(
                            engine, cwd.clone(), host.clone(), ws_id.clone(),
                        ) {
                            this.ctx.set_status_notice(format!("Failed to start session: {err}"), true);
                        }
                        this.refresh(cx);
                    });
                });
                Some(render_context_menu(spec, &palette.tokens, &self.menu_nav, window, cx.entity_id()))
            }
            AdeRightMenu::HeaderMore(anchor) => {
                let mut spec = ContextMenuSpec::new(
                    "ade-active-header-more",
                    f32::from(anchor.x),
                    f32::from(anchor.y),
                    cx.listener(|this, _, _, cx| {
                        this.active_menu = None;
                        cx.notify();
                    }),
                )
                .restore_focus(Some(self.focus_handle()));
                if super::narrow_header(&self.ctx) {
                    let (icon, label) = self.group_action();
                    spec = spec.action_with_icon(
                        "ade-active-group-compact",
                        label,
                        icon,
                        None::<&str>,
                        cx.listener(|this, _, _, cx| {
                            this.active_menu = None;
                            this.toggle_group_mode(cx);
                        }),
                    ).separator();
                }
                let spec = spec.action_with_icon(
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
                let sid = session.session_id.clone();
                let (s_open, s_ren, s_int, s_res) =
                    (sid.clone(), sid.clone(), sid.clone(), sid.clone());
                let (s_term, s_hide, title_ren) =
                    (sid.clone(), sid.clone(), session.title.clone());
                let (host_sh, cwd_sh, ws_hide) = (
                    session.host.clone(),
                    session.cwd.clone(),
                    session.workspace_id.clone(),
                );
                let (host_diff, cwd_diff, ws_diff) = (
                    session.host.clone(),
                    session.cwd.clone(),
                    session.workspace_id.clone(),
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
                    session_id: sid,
                    title: session.title.clone(),
                    engine: session.engine,
                    project_name: proj_del,
                    source_path: src_path,
                    workspace_id: session.workspace_id.clone(),
                };
                let spec = ContextMenuSpec::new(
                    "ade-active-row-menu",
                    f32::from(anchor.x),
                    f32::from(anchor.y),
                    cx.listener(|this, _, _, cx| {
                        this.active_menu = None;
                        cx.notify();
                    }),
                )
                .min_width(216.0)
                .restore_focus(Some(self.focus_handle()));
                let spec = if session.externally_managed && !session.host.is_local() {
                    spec
                } else {
                    spec.action_with_icon(
                    "ade-row-open",
                    "Open in Main Area",
                    icon::GO_TO_FILE,
                    None::<&str>,
                    cx.listener(move |this, _, _, cx| {
                        this.active_menu = None;
                        if let Err(err) = this.ctx.open_or_focus_agent_session_tab(s_open.clone()) {
                            this.ctx.set_status_notice(format!("Failed to open session: {err}"), true);
                        }
                        cx.notify();
                    }),
                    )
                };
                let spec = spec.action_with_icon(
                    "ade-row-rename",
                    "Rename Session…",
                    icon::EDIT,
                    None::<&str>,
                    cx.listener(move |this, _, window, cx| {
                        this.active_menu = None;
                        this.start_inline_rename(s_ren.clone(), title_ren.clone(), window, cx);
                    }),
                );
                let spec = if session.externally_managed {
                    spec
                } else {
                    spec
                        .action_with_icon(
                            "ade-row-interrupt",
                            "Interrupt (Ctrl+C)",
                            icon::DEBUG_STOP,
                            None::<&str>,
                            cx.listener(move |this, _, _, cx| {
                                this.active_menu = None;
                                if let Err(err) = this.ctx.interrupt_session(&s_int) {
                                    this.ctx.set_status_notice(format!("Interrupt failed: {err}"), true);
                                }
                                this.refresh(cx);
                            }),
                        )
                        .action_with_icon(
                            "ade-row-restart",
                            "Restart / Resume Session",
                            icon::DEBUG_RESTART,
                            None::<&str>,
                            cx.listener(move |this, _, _, cx| {
                                this.active_menu = None;
                                if let Err(err) = this.ctx.restart_session_pty(&s_res) {
                                    this.ctx.set_status_notice(format!("Restart failed: {err}"), true);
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
                                    this.ctx.set_status_notice(format!("Terminate failed: {err}"), true);
                                }
                                this.refresh(cx);
                            }),
                        )
                };
                let spec = spec
                .action_with_icon(
                    "ade-row-shell",
                    "Open Project Shell Terminal",
                    icon::TERMINAL,
                    None::<&str>,
                    cx.listener(move |this, _, _, cx| {
                        this.active_menu = None;
                        this.ctx.open_session_terminal(&host_sh, &cwd_sh);
                        cx.notify();
                    }),
                )
                .action_with_icon(
                    "ade-row-diff",
                    "View Project Changes",
                    icon::GIT_COMPARE,
                    None::<&str>,
                    cx.listener(move |this, _, _, cx| {
                        this.active_menu = None;
                        if let Some(workspace) = this.ctx.resolve_workspace_for_session(
                            &host_diff, &cwd_diff, ws_diff.as_ref(),
                        ) {
                            let selected = if this.ctx.focused_workspace_id().is_some() {
                                this.ctx.focused_workspace_id().as_ref() == Some(&workspace.id)
                                    || this.ctx.focus_workspace(&workspace.id)
                            } else {
                                this.ctx.select_workspace(&workspace.id)
                            };
                            if selected {
                                this.ctx.open_diff_tab();
                            } else {
                                this.ctx.set_status_notice("The session's project workspace is no longer available.", true);
                            }
                        } else {
                            this.ctx.set_status_notice("This session has no associated project workspace.", true);
                        }
                        cx.notify();
                    }),
                )
                .separator()
                .action_with_icon(
                    "ade-row-hide",
                    "Hide from Project",
                    icon::EYE_CLOSED,
                    None::<&str>,
                    cx.listener(move |this, _, _, cx| {
                        this.active_menu = None;
                        if let Err(err) = this.ctx.hide_session(&s_hide, ws_hide.clone()) {
                            this.ctx.set_status_notice(format!("Hide session failed: {err}"), true);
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
                let (cwd, host, ws_id) = default_launch_target(&self.ctx);
                let project = resolve_project_label(&self.ctx, &host, &cwd, None, ws_id.as_ref());
                let target = resolve_host_alias(&self.ctx, &host)
                    .map_or_else(|| project.clone(), |alias| format!("{project} · {alias}"));
                let spec = ContextMenuSpec::new(
                    "ide-sessions-engine-launch-pop",
                    f32::from(anchor.x),
                    f32::from(anchor.y),
                    cx.listener(|this, _, _, cx| { this.active_menu = None; cx.notify(); }),
                )
                .min_width(212.0)
                .restore_focus(Some(self.focus_handle.clone()))
                .header(format!("New session in {target}"));
                let view = cx.entity();
                let spec = engine_launch_menu(spec, palette, move |engine, cx| {
                    view.update(cx, |this, cx| {
                        this.active_menu = None;
                        if let Err(err) = this.ctx.create_and_open_native_session(
                            engine, cwd.clone(), host.clone(), ws_id.clone(),
                        ) {
                            this.ctx.set_status_notice(format!("Failed to start session: {err}"), true);
                        }
                        cx.notify();
                    });
                });
                Some(render_context_menu(spec, &palette.tokens, &self.menu_nav, window, cx.entity_id()))
            }
            IdeLauncherMenu::HeaderMore(anchor) => {
                let mut spec = ContextMenuSpec::new(
                    "ide-sessions-header-more",
                    f32::from(anchor.x),
                    f32::from(anchor.y),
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
                            this.list_structure_sig = 0;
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
                            this.list_structure_sig = 0;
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
                    let spec = ContextMenuSpec::new(
                        "ide-session-multi-menu",
                        f32::from(anchor.x),
                        f32::from(anchor.y),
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
                            match this.ctx.delete_sessions_permanently_batch(&ids_del, true) {
                                Ok(n) => {
                                    this.selected_sessions.clear();
                                    this.ctx.set_status_notice(
                                        format!("Deleted {n} session(s)"),
                                        false,
                                    );
                                }
                                Err(err) => {
                                    this.ctx.set_status_notice(
                                        format!("Failed to delete sessions: {err}"),
                                        true,
                                    );
                                }
                            }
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
                    f32::from(anchor.x),
                    f32::from(anchor.y),
                    cx.listener(|this, _, _, cx| {
                        this.active_menu = None;
                        cx.notify();
                    }),
                )
                .min_width(204.0)
                .restore_focus(Some(self.focus_handle()))
                .action_with_icon(
                    "ide-row-open",
                    "Open in Main Area",
                    icon::GO_TO_FILE,
                    None::<&str>,
                    cx.listener(move |this, _, _, cx| {
                        this.active_menu = None;
                        if let Err(err) = this.ctx.open_or_focus_agent_session_tab(s_open.clone()) {
                            this.ctx.set_status_notice(format!("Failed to open session: {err}"), true);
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
                                this.ctx.set_status_notice(format!("Restore session failed: {err}"), true);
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
                                this.ctx.set_status_notice(format!("Hide session failed: {err}"), true);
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
}
