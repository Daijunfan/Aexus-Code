//! Host selection and non-destructive 8-engine remote activity sampling for ADE Active Sessions.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, EngineKind, HostId, HostSpec, SessionId,
    SessionState, SessionSummary,
};
use aexus_session::{RemoteLiveSessionActivity, discover_remote_live_sessions};
use gpui::prelude::*;
use gpui::{AnyElement, Context, MouseButton, SharedString, Task, Window, div, px, size};

use super::ade_active_sessions::{AdeActiveSessionsView, AdeRightMenu};
use super::{
    bounds_probe, canonical_host_id, extract_external_key_from_id, resolve_host_alias,
    resolve_host_spec,
};
use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::components::{ContextMenuItem, ContextMenuSpec, render_context_menu};
use crate::state::{FocusTarget, UiRefreshEvent, WorkbenchContext};
use crate::theme::{ICON_ROW_PX, ThemePalette, hsla_color, rgba_color, sp, zoom_from_window};

const HOSTS_PREF: &str = "aexus.ade.activeSessions.monitoredHosts";
const HOSTS_BUTTON: &str = "ade-active-hosts-btn";
const PANE: &str = "ade-right-active-sessions";

pub(super) struct RemoteHostWatch {
    spec: HostSpec,
    result: Option<Result<Vec<RemoteLiveSessionActivity>, String>>,
    fail_count: u8,
    _task: Task<()>,
}

fn local_label() -> &'static str {
    if cfg!(target_os = "macos") {
        "Mac"
    } else {
        "Local"
    }
}

pub(super) fn load_host_selection(ctx: &WorkbenchContext) -> Option<HashSet<HostId>> {
    ctx.store
        .get_pref::<Option<Vec<HostId>>>(HOSTS_PREF)
        .ok()
        .flatten()
        .flatten()
        .map(|hosts| {
            hosts
                .into_iter()
                .map(|id| canonical_host_id(ctx, &id))
                .collect()
        })
}

fn compute_automatic_hosts(ctx: &WorkbenchContext) -> HashSet<HostId> {
    let mut hosts = HashSet::from([HostId::local()]);
    if let Some(bupt) = resolve_host_spec(ctx, &HostId::new("bupt208")) {
        hosts.insert(bupt.id);
    }
    for ws in ctx.workspaces() {
        hosts.insert(canonical_host_id(ctx, &ws.root.host));
    }
    if let Ok(reg) = ctx.terminal_registry.read() {
        for term in &reg.registry_snapshot().terminals {
            if term.running && !term.host.is_local() {
                hosts.insert(canonical_host_id(ctx, &term.host));
            }
        }
    }
    for (probe, _) in ctx.remote_service.latest_probes() {
        if probe.reachable && !probe.host.is_local() {
            hosts.insert(canonical_host_id(ctx, &probe.host));
        }
    }
    for sess in ctx.cached_sessions().iter() {
        if (sess.state == SessionState::Running || ctx.session_manager.external_session_running(sess))
            && !sess.host.is_local()
        {
            hosts.insert(canonical_host_id(ctx, &sess.host));
        }
    }
    for snap in ctx.list_active_sessions() {
        if snap.activity != ActiveSessionActivity::Exited && !snap.host.is_local() {
            hosts.insert(canonical_host_id(ctx, &snap.host));
        }
    }
    hosts
}

impl AdeActiveSessionsView {
    /// Returns live active sessions filtered by monitored hosts, enriched with external PID
    /// fallback from `SessionManager`, and deduplicated across native + `ext:` session twins.
    pub(super) fn monitored_sessions(&self) -> Vec<ActiveSessionSnapshot> {
        let raw = self.ctx.list_active_sessions();
        let catalog = self.ctx.cached_sessions();
        let catalog_map: HashMap<&SessionId, &SessionSummary> =
            catalog.iter().map(|s| (&s.id, s)).collect();

        let mut deduped: Vec<ActiveSessionSnapshot> = Vec::with_capacity(raw.len());
        let mut ext_index: HashMap<(HostId, EngineKind, String), usize> = HashMap::new();

        for mut snap in raw {
            let canon_host = canonical_host_id(&self.ctx, &snap.host);
            let keep_host = if self.automatic_host_selection {
                snap.activity != ActiveSessionActivity::Exited
                    || self.monitored_hosts.contains(&canon_host)
            } else {
                self.monitored_hosts.contains(&canon_host)
            };
            if !keep_host {
                continue;
            }

            let summary = catalog_map.get(&snap.session_id).copied();
            if snap.pid.is_none() {
                snap.pid = summary
                    .and_then(|s| s.pid)
                    .or_else(|| summary.and_then(|s| self.ctx.session_manager.external_session_pid(s)));
            }
            if snap.title.trim().is_empty()
                && let Some(s) = summary
            {
                snap.title = s.effective_title().to_owned();
            }

            let ext_key = extract_external_key_from_id(
                &snap.session_id,
                summary.and_then(|s| s.external_session_id.as_deref()),
            );
            if let Some(ext_id) = ext_key {
                let key = (canon_host, snap.engine, ext_id);
                if let Some(&prev_idx) = ext_index.get(&key) {
                    let prev = &mut deduped[prev_idx];
                    if snap.activity.sort_priority() < prev.activity.sort_priority() {
                        prev.activity = snap.activity;
                    }
                    if prev.pid.is_none() {
                        prev.pid = snap.pid;
                    }
                    if prev.terminal_id.is_none() {
                        prev.terminal_id = snap.terminal_id.take();
                    }
                    prev.open_in_center_tab |= snap.open_in_center_tab;
                    prev.is_focused |= snap.is_focused;
                    prev.unread_output |= snap.unread_output;
                    prev.last_activity_at_ms =
                        prev.last_activity_at_ms.max(snap.last_activity_at_ms);
                    continue;
                }
                ext_index.insert(key, deduped.len());
            }
            deduped.push(snap);
        }
        deduped
    }

    pub(super) fn sync_remote_host_watches(&mut self, cx: &mut Context<Self>) {
        let selected = if self.automatic_host_selection {
            compute_automatic_hosts(&self.ctx)
        } else {
            let mut manual: HashSet<HostId> = std::mem::take(&mut self.monitored_hosts)
                .into_iter()
                .map(|id| canonical_host_id(&self.ctx, &id))
                .collect();
            // Prune obsolete deleted UUIDs while keeping configured hosts & local.
            let configured: HashSet<HostId> = manual
                .iter()
                .filter(|id| id.is_local() || resolve_host_spec(&self.ctx, id).is_some())
                .cloned()
                .collect();
            if !configured.is_empty() {
                manual = configured;
            }
            manual
        };
        self.monitored_hosts = selected
            .into_iter()
            .map(|id| canonical_host_id(&self.ctx, &id))
            .collect();

        let specs: HashMap<HostId, HostSpec> = self
            .monitored_hosts
            .iter()
            .filter(|id| !id.is_local())
            .filter_map(|id| resolve_host_spec(&self.ctx, id))
            .map(|spec| (spec.id.clone(), spec))
            .collect();

        let mut activity_changed = false;
        self.remote_host_watches.retain(|id, watch| {
            let keep = specs.get(id) == Some(&watch.spec);
            // Only clear shared `SessionManager` remote activity if the host itself was deleted;
            // unchecking a host filter in ADE UI must NEVER wipe backend live state used by
            // Left Sidebar, IDE Launcher, or Status Bar!
            if !keep && resolve_host_spec(&self.ctx, id).is_none() {
                activity_changed |= self.ctx.session_manager.clear_remote_external_activity(id);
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
                        .spawn(async move {
                            match tokio::time::timeout(
                                Duration::from_secs(10),
                                discover_remote_live_sessions(&host),
                            )
                            .await
                            {
                                Ok(res) => res,
                                Err(_) => Err("remote live poll timed out".to_owned()),
                            }
                        })
                        .await
                        .unwrap_or_else(|err| Err(err.to_string()));
                    let mut retry = Duration::from_millis(1500);
                    if view
                        .update(cx, |this, cx| {
                            let Some(watch) = this.remote_host_watches.get_mut(&remote.id) else {
                                return;
                            };
                            let changed = match &result {
                                Ok(live_items) => {
                                    watch.fail_count = 0;
                                    let prev_same = watch.result.as_ref() == Some(&result);
                                    let sm_changed = this.ctx.block_on_rt(
                                        this.ctx.session_manager.update_remote_live_activity(
                                            &remote.id,
                                            live_items.clone(),
                                        ),
                                    );
                                    watch.result = Some(result);
                                    sm_changed || !prev_same
                                }
                                Err(_) => {
                                    // Never clear `SessionManager` live activity on transient SSH
                                    // poll timeouts — backend discovery_sync owns authoritative
                                    // remote state and transient hiccups must not flicker sessions!
                                    watch.fail_count = watch.fail_count.saturating_add(1);
                                    if watch.fail_count >= 3 {
                                        retry = Duration::from_secs(6);
                                        watch.result = Some(result);
                                    } else {
                                        retry = Duration::from_secs(3);
                                    }
                                    false
                                }
                            };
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
                    fail_count: 0,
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

    pub(super) fn enable_automatic_hosts(&mut self, cx: &mut Context<Self>) {
        self.automatic_host_selection = true;
        self.monitored_hosts = compute_automatic_hosts(&self.ctx);
        let _ = self
            .ctx
            .store
            .set_pref_async(HOSTS_PREF, &None::<Vec<HostId>>);
        self.list_state.reset(0);
        self.prev_list_rows.clear();
        self.refresh(cx);
    }

    pub(super) fn toggle_monitored_host(&mut self, id: HostId, cx: &mut Context<Self>) {
        let canon = canonical_host_id(&self.ctx, &id);
        self.automatic_host_selection = false;
        if !self.monitored_hosts.remove(&canon) {
            self.monitored_hosts.insert(canon);
        }
        let mut saved: Vec<_> = self.monitored_hosts.iter().cloned().collect();
        saved.sort_unstable();
        if let Err(err) = self.ctx.store.set_pref_async(HOSTS_PREF, &saved) {
            self.ctx
                .set_status_notice(format!("Could not save monitored hosts: {err}"), true);
        }
        self.list_state.reset(0);
        self.prev_list_rows.clear();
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
                let canon = canonical_host_id(&self.ctx, id);
                let reason = match self.remote_host_watches.get(&canon) {
                    Some(watch) => match watch.result.as_ref() {
                        Some(Err(reason)) => reason.as_str(),
                        _ => return None,
                    },
                    None if resolve_host_spec(&self.ctx, &canon).is_some() => return None,
                    None => "Host is not configured",
                };
                Some(format!("{} · {reason}", self.monitored_host_label(&canon)))
            })
            .collect();
        let tip = if issues.is_empty() {
            if self.automatic_host_selection {
                "Monitoring active hosts automatically (click to customize)".to_owned()
            } else {
                "Choose hosts to monitor".to_owned()
            }
        } else {
            issues.join("\n")
        };
        let token = palette.tokens;
        let suppress_tips = self.suppress_tooltips();

        div()
            .w_full()
            .flex_shrink_0()
            .px(sp(8.0))
            .pb(sp(4.0))
            .child(
                div()
                    .id(HOSTS_BUTTON)
                    .debug_selector(|| HOSTS_BUTTON.to_owned())
                    .relative()
                    .w_full()
                    .h(sp(24.0))
                    .px(sp(6.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .cursor_pointer()
                    .hover(move |style| style.bg(rgba_color(token.toolbar_hover_bg)))
                    .active(move |style| style.bg(rgba_color(token.toolbar_active_bg)))
                    .when(!suppress_tips, |el| {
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
                            .text_size(sp(12.0))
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
        .min_width(228.0)
        .max_width(Some(296.0))
        .restore_focus(Some(self.focus_handle()));
        if let Some(pane) = pane {
            spec = spec.constrain_to_pane(size(
                px(pane.width),
                px(pane.height.min(360.0 * zoom_from_window(window))),
            ));
        }

        spec = spec
            .item(ContextMenuItem::Toggle {
                id: "ade-monitor-host-auto".into(),
                label: "Auto-Detect Active Hosts".into(),
                checked: self.automatic_host_selection,
                detail: None,
                on_click: Rc::new(cx.listener(|this, _, _, cx| {
                    this.enable_automatic_hosts(cx);
                })),
            })
            .separator();

        let mut choices: Vec<(HostId, String)> = self
            .ctx
            .remote_service
            .list_hosts()
            .into_iter()
            .map(|h| {
                let label = resolve_host_alias(&self.ctx, &h.id)
                    .unwrap_or_else(|| h.id.as_str().to_owned());
                (h.id, label)
            })
            .collect();
        let known_ids: HashSet<HostId> = choices.iter().map(|(id, _)| id.clone()).collect();
        choices.extend(
            self.monitored_hosts
                .iter()
                .filter(|id| !id.is_local() && !known_ids.contains(*id) && resolve_host_spec(&self.ctx, id).is_none())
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
                    Some(Ok(live)) if !live.is_empty() => format!("{} live", live.len()),
                    Some(Ok(_)) => "Live".to_owned(),
                    Some(Err(_)) => "Unavailable".to_owned(),
                    None if self.remote_host_watches.contains_key(&id) => "Checking…".to_owned(),
                    None => "Not configured".to_owned(),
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
