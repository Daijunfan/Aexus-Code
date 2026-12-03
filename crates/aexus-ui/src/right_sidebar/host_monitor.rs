//! Host selection and independent remote activity sampling for ADE Active Sessions.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use aexus_contract::{ActiveSessionSnapshot, HostId, HostSpec};
use aexus_session::discovery::local::DiscoveredSession;
use aexus_session::discovery::remote::discover_remote_active_codex;
use gpui::prelude::*;
use gpui::{AnyElement, Context, MouseButton, SharedString, Task, Window, div, px, size};

use super::ade_active_sessions::{AdeActiveSessionsView, AdeRightMenu};
use super::{bounds_probe, resolve_host_alias};
use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::components::{ContextMenuItem, ContextMenuSpec, render_context_menu};
use crate::state::{FocusTarget, UiRefreshEvent, WorkbenchContext};
use crate::theme::{ICON_ROW_PX, ThemePalette, hsla_color, rgba_color, sp, zoom_from_window};

const HOSTS_PREF: &str = "aexus.ade.activeSessions.monitoredHosts";
const HOSTS_BUTTON: &str = "ade-active-hosts-btn";
const PANE: &str = "ade-right-active-sessions";

pub(super) struct RemoteHostWatch {
    spec: HostSpec,
    result: Option<Result<Vec<DiscoveredSession>, String>>,
    _task: Task<()>,
}

fn local_label() -> &'static str {
    if cfg!(target_os = "macos") {
        "Mac"
    } else {
        "Local"
    }
}

fn canonical_host(ctx: &WorkbenchContext, id: &HostId) -> HostId {
    if id.is_local() {
        id.clone()
    } else {
        ctx.remote_service
            .get_host(id)
            .map_or_else(|| id.clone(), |spec| spec.id)
    }
}

pub(super) fn load_host_selection(ctx: &WorkbenchContext) -> Option<HashSet<HostId>> {
    ctx.store
        .get_pref::<Vec<HostId>>(HOSTS_PREF)
        .ok()
        .flatten()
        .map(|hosts| hosts.into_iter().collect())
}

impl AdeActiveSessionsView {
    pub(super) fn monitored_sessions(&self) -> Vec<ActiveSessionSnapshot> {
        let mut sessions = self.ctx.list_active_sessions();
        sessions.retain(|s| {
            self.monitored_hosts
                .contains(&canonical_host(&self.ctx, &s.host))
        });
        sessions
    }

    pub(super) fn sync_remote_host_watches(&mut self, cx: &mut Context<Self>) {
        let selected = if self.automatic_host_selection {
            let mut hosts = HashSet::from([HostId::local()]);
            if let Some(host) = self.ctx.remote_service.get_host(&HostId::new("bupt208")) {
                hosts.insert(host.id);
            }
            hosts.extend(self.ctx.workspaces().into_iter().map(|workspace| workspace.root.host));
            hosts
        } else {
            std::mem::take(&mut self.monitored_hosts)
        };
        self.monitored_hosts = selected
            .into_iter()
            .map(|id| canonical_host(&self.ctx, &id))
            .collect();
        let specs: HashMap<_, _> = self
            .monitored_hosts
            .iter()
            .filter(|id| !id.is_local())
            .filter_map(|id| self.ctx.remote_service.get_host(id))
            .map(|spec| (spec.id.clone(), spec))
            .collect();
        let mut activity_changed = false;
        self.remote_host_watches.retain(|id, watch| {
            let keep = specs.get(id) == Some(&watch.spec);
            if !keep {
                activity_changed |= self.ctx.session_manager.clear_remote_codex_activity(id);
            }
            keep
        });
        for (id, spec) in specs {
            if self.remote_host_watches.contains_key(&id) {
                continue;
            }
            self.ctx.session_manager.register_host_spec(spec.clone());
            let remote = Arc::new(spec.clone());
            let runtime = self.ctx.tokio_rt.clone();
            let task = cx.spawn(async move |view, cx| {
                loop {
                    let host = Arc::clone(&remote);
                    let result = runtime
                        .spawn(async move { discover_remote_active_codex(&host).await })
                        .await
                        .unwrap_or_else(|err| Err(err.to_string()));
                    let retry = if result.is_ok() {
                        Duration::from_secs(2)
                    } else {
                        Duration::from_secs(6)
                    };
                    if view
                        .update(cx, |this, cx| {
                            let Some(watch) = this.remote_host_watches.get_mut(&remote.id) else {
                                return;
                            };
                            if watch.result.as_ref() == Some(&result) {
                                return;
                            }
                            let changed = match &result {
                                Ok(sessions) => this.ctx.block_on_rt(
                                    this.ctx
                                        .session_manager
                                        .update_remote_codex_activity(&remote.id, sessions.clone()),
                                ),
                                Err(_) => this
                                    .ctx
                                    .session_manager
                                    .clear_remote_codex_activity(&remote.id),
                            };
                            watch.result = Some(result);
                            if changed {
                                this.sessions = this.monitored_sessions();
                                this.notify_remote_activity();
                            }
                            cx.notify();
                        })
                        .is_err()
                    {
                        break;
                    }
                    cx.background_executor().timer(retry).await;
                }
            });
            self.remote_host_watches.insert(
                id,
                RemoteHostWatch {
                    spec,
                    result: None,
                    _task: task,
                },
            );
        }
        if activity_changed {
            self.notify_remote_activity();
        }
    }

    fn notify_remote_activity(&self) {
        self.ctx.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        let ctx = Arc::clone(&self.ctx);
        self.ctx.tokio_rt.spawn(async move {
            ctx.refresh_cached_sessions_async().await;
            ctx.notify_ui(UiRefreshEvent::SessionChanged);
        });
    }

    pub(super) fn toggle_monitored_host(&mut self, id: HostId, cx: &mut Context<Self>) {
        self.automatic_host_selection = false;
        if !self.monitored_hosts.remove(&id) {
            self.monitored_hosts.insert(id);
        }
        let mut saved: Vec<_> = self.monitored_hosts.iter().cloned().collect();
        saved.sort_unstable();
        if let Err(err) = self.ctx.store.set_pref_async(HOSTS_PREF, &saved) {
            self.ctx
                .set_status_notice(format!("Could not save monitored hosts: {err}"), true);
        }
        self.list_state.reset(0);
        self.list_structure_sig = 0;
        self.refresh(cx);
    }

    pub(super) fn monitored_host_label(&self, id: &HostId) -> String {
        resolve_host_alias(&self.ctx, id).unwrap_or_else(|| local_label().to_owned())
    }

    pub(super) fn render_monitored_hosts_bar(
        &self,
        palette: &ThemePalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let selected = &self.monitored_hosts;
        let mut labels: Vec<_> = selected
            .iter()
            .map(|id| (id.is_local(), self.monitored_host_label(id)))
            .collect();
        labels.sort_unstable_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let caption = match labels.len() {
            0 => "Select hosts".to_owned(),
            1 | 2 => labels
                .iter()
                .map(|(_, label)| label.as_str())
                .collect::<Vec<_>>()
                .join(", "),
            n => format!("{n} hosts"),
        };
        let issues: Vec<_> = selected
            .iter()
            .filter(|id| !id.is_local())
            .filter_map(|id| {
                let reason = match self.remote_host_watches.get(id) {
                    Some(watch) => match watch.result.as_ref() {
                        Some(Err(reason)) => reason.as_str(),
                        _ => return None,
                    },
                    None => "Host is not configured",
                };
                Some(format!("{} · {reason}", self.monitored_host_label(id)))
            })
            .collect();
        let tip = if issues.is_empty() {
            "Choose hosts to monitor".to_owned()
        } else {
            issues.join("\n")
        };
        let token = palette.tokens;

        div()
            .w_full()
            .flex_shrink_0()
            .px(sp(8.0))
            .pb(sp(4.0))
            .child(
                div()
                    .id(HOSTS_BUTTON)
                    .relative()
                    .w_full()
                    .h(sp(24.0))
                    .px(sp(6.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .cursor_pointer()
                    .hover(|style| style.bg(rgba_color(token.toolbar_hover_bg)))
                    .when(self.active_menu.is_none(), |el| {
                        el.tooltip(chrome_tooltip_live(tip, None, self.ctx.clone()))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.active_menu = Some(AdeRightMenu::MonitoredHosts);
                            window.focus(&this.focus_handle());
                            this.ctx.set_focused_target(FocusTarget::RightSidebar);
                            cx.notify();
                        }),
                    )
                    .child(codicon(
                        icon::SERVER,
                        ICON_ROW_PX,
                        hsla_color(token.text_secondary),
                    ))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .text_size(sp(11.5))
                            .text_color(rgba_color(token.text_secondary))
                            .child(caption),
                    )
                    .when(!issues.is_empty(), |el| {
                        el.child(codicon(
                            icon::WARNING,
                            12.0,
                            hsla_color(token.status_waiting),
                        ))
                    })
                    .child(codicon(
                        icon::CHEVRON_DOWN,
                        12.0,
                        hsla_color(token.text_muted),
                    ))
                    .child(bounds_probe(self.ctx.bounds_registry.clone(), HOSTS_BUTTON)),
            )
            .into_any_element()
    }

    pub(super) fn render_monitored_hosts_menu(
        &self,
        palette: &ThemePalette,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let pane = self.ctx.bounds_registry.get_bounds(PANE);
        let trigger = self.ctx.bounds_registry.get_bounds(HOSTS_BUTTON);
        let (x, y) = match (pane, trigger) {
            (Some(pane), Some(trigger)) => (
                trigger.x - pane.x,
                trigger.y + trigger.height - pane.y + 2.0,
            ),
            _ => (8.0, 61.0),
        };
        let mut spec = ContextMenuSpec::new(
            "ade-monitored-hosts",
            x,
            y,
            cx.listener(|this, _, _, cx| {
                this.active_menu = None;
                cx.notify();
            }),
        )
        .min_width(222.0)
        .max_width(Some(290.0))
        .restore_focus(Some(self.focus_handle()));
        if let Some(pane) = pane {
            spec = spec.constrain_to_pane(size(
                px(pane.width),
                px(pane.height.min(360.0 * zoom_from_window(window))),
            ));
        }

        let mut choices: Vec<_> = self
            .ctx
            .remote_service
            .list_hosts()
            .into_iter()
            .map(|spec| {
                let label = spec.alias.clone();
                (spec.id, label)
            })
            .collect();
        choices.extend(
            self.monitored_hosts
                .iter()
                .filter(|id| !id.is_local() && self.ctx.remote_service.get_host(id).is_none())
                .map(|id| (id.clone(), id.as_str().to_owned())),
        );
        choices.sort_unstable_by(|a, b| a.1.to_lowercase().cmp(&b.1.to_lowercase()));
        choices.insert(
            0,
            (
                HostId::local(),
                if cfg!(target_os = "macos") {
                    "Local Mac"
                } else {
                    "Local computer"
                }
                .to_owned(),
            ),
        );
        for (id, label) in choices {
            let checked = self.monitored_hosts.contains(&id);
            let status = if checked && !id.is_local() {
                let label = match self
                    .remote_host_watches
                    .get(&id)
                    .and_then(|watch| watch.result.as_ref())
                {
                    Some(Ok(_)) => "Live",
                    Some(Err(_)) => "Unavailable",
                    None if self.remote_host_watches.contains_key(&id) => "Checking…",
                    None => "Not configured",
                };
                Some(SharedString::from(label))
            } else {
                None
            };
            spec = spec.item(ContextMenuItem::Toggle {
                id: format!("ade-monitor-host-{}", id.as_str()).into(),
                label: label.into(),
                checked,
                detail: status,
                on_click: Rc::new(
                    cx.listener(move |this, _, _, cx| this.toggle_monitored_host(id.clone(), cx)),
                ),
            });
        }
        render_context_menu(
            spec,
            &palette.tokens,
            &self.menu_nav,
            window,
            cx.entity_id(),
        )
    }
}
