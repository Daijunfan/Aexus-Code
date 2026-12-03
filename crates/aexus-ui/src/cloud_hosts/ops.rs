//! Host operations for `CloudHostsView`: single/batch SSH probing, `~/.ssh/config` import,
//! SSH terminal launching, Open-All-in-Terminal-Grid, host deletion, and remote project mounting.

use std::sync::Arc;

use aexus_contract::{
    HostId, HostSpec, PanelId, ResourceId, TERMINAL_GRID_MAX_CELLS, TerminalGridSpec, TerminalKind,
};
use aexus_terminal::SpawnTerminalRequest;
use gpui::{ClipboardItem, Context, Window};

use super::CloudHostsView;
use super::model::{
    BannerKind, DrawerMode, HostKeyPolicy, StatusBanner, TimedProbe, format_ssh_command_for_host,
};
use crate::state::UiRefreshEvent;

impl CloudHostsView {
    pub(crate) fn sync_host_policy_to_services(&self, host_id: &HostId, policy: HostKeyPolicy) {
        self.ctx
            .remote_service
            .set_host_key_policy(host_id.clone(), policy.to_remote());
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            reg.set_host_key_policy(host_id.clone(), policy.to_terminal());
        }
    }

    pub(crate) fn sync_all_hosts_to_terminal_registry(&self) {
        let hosts = self.ctx.remote_service.list_hosts();
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            for h in hosts {
                let policy = self
                    .host_key_policies
                    .get(&h.id)
                    .copied()
                    .unwrap_or_default();
                reg.register_host_spec(h.clone());
                reg.set_host_key_policy(h.id, policy.to_terminal());
            }
        }
    }

    pub(crate) fn probe_single_host(&mut self, host_id: HostId, cx: &mut Context<Self>) {
        if self.probing_hosts.contains(&host_id) {
            return;
        }
        self.probing_hosts.insert(host_id.clone());
        self.bump_generation();
        cx.notify();

        let ctx = Arc::clone(&self.ctx);
        let remote = Arc::clone(&ctx.remote_service);
        let id_clone = host_id.clone();
        cx.spawn(async move |this, cx| {
            let task = ctx
                .tokio_rt
                .spawn(async move { remote.probe_host(&id_clone).await });
            let result = task.await.ok().and_then(Result::ok);
            let now_ms = chrono::Utc::now().timestamp_millis();
            let _ = this.update(cx, |view, cx| {
                view.probing_hosts.remove(&host_id);
                if let Some(res) = result {
                    let msg = if res.reachable {
                        format!(
                            "{} reachable{}",
                            host_id.as_str(),
                            res.latency_ms
                                .map(|ms| format!(" ({ms} ms)"))
                                .unwrap_or_default()
                        )
                    } else {
                        format!(
                            "{} unreachable: {}",
                            host_id.as_str(),
                            res.error.as_deref().unwrap_or("connection failed")
                        )
                    };
                    let kind = if res.reachable {
                        BannerKind::Success
                    } else {
                        BannerKind::Error
                    };
                    view.probes.insert(
                        host_id.clone(),
                        TimedProbe {
                            result: res,
                            checked_at_ms: now_ms,
                        },
                    );
                    view.persist_probes();
                    view.banner = Some(StatusBanner { kind, message: msg });
                } else {
                    view.banner = Some(StatusBanner {
                        kind: BannerKind::Error,
                        message: format!("Probe failed for {}", host_id.as_str()),
                    });
                }
                view.now_ms = now_ms;
                view.bump_generation();
                view.ctx.notify_ui(UiRefreshEvent::HostsChanged);
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn probe_all_hosts(&mut self, cx: &mut Context<Self>) {
        if self.probing_all {
            return;
        }
        let hosts = self.ctx.remote_service.list_hosts();
        if hosts.is_empty() {
            self.banner = Some(StatusBanner {
                kind: BannerKind::Info,
                message: "No cloud hosts configured yet. Import ~/.ssh/config or add a host."
                    .to_owned(),
            });
            cx.notify();
            return;
        }
        self.probing_all = true;
        for h in &hosts {
            self.probing_hosts.insert(h.id.clone());
        }
        self.bump_generation();
        cx.notify();

        let ctx = Arc::clone(&self.ctx);
        let remote = Arc::clone(&ctx.remote_service);
        cx.spawn(async move |this, cx| {
            let task = ctx.tokio_rt.spawn(async move { remote.probe_all().await });
            let results = task.await.unwrap_or_default();
            let now_ms = chrono::Utc::now().timestamp_millis();
            let _ = this.update(cx, |view, cx| {
                view.probing_all = false;
                view.probing_hosts.clear();
                let mut online = 0usize;
                for res in results {
                    if res.reachable {
                        online += 1;
                    }
                    view.probes.insert(
                        res.host.clone(),
                        TimedProbe {
                            result: res,
                            checked_at_ms: now_ms,
                        },
                    );
                }
                view.persist_probes();
                let total = view.ctx.remote_service.list_hosts().len();
                view.now_ms = now_ms;
                view.banner = Some(StatusBanner {
                    kind: if online > 0 {
                        BannerKind::Success
                    } else {
                        BannerKind::Info
                    },
                    message: format!("Probed {total} host(s): {online} online."),
                });
                view.bump_generation();
                view.ctx.notify_ui(UiRefreshEvent::HostsChanged);
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn import_ssh_config(&mut self, cx: &mut Context<Self>) {
        match self.ctx.remote_service.reload_ssh_config(None) {
            Ok(count) => {
                self.sync_all_hosts_to_terminal_registry();
                self.banner = Some(StatusBanner {
                    kind: BannerKind::Success,
                    message: format!("Synced {count} host(s) from ~/.ssh/config."),
                });
                self.bump_generation();
                self.ctx.notify_ui(UiRefreshEvent::HostsChanged);
            }
            Err(err) => {
                self.banner = Some(StatusBanner {
                    kind: BannerKind::Error,
                    message: format!("Failed to read ~/.ssh/config: {err}"),
                });
            }
        }
        cx.notify();
    }

    pub(crate) fn open_ssh_terminal(
        &mut self,
        host_id: HostId,
        remote_cwd: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = self.ctx.remote_service.get_host(&host_id) else {
            self.banner = Some(StatusBanner {
                kind: BannerKind::Error,
                message: format!("Host '{}' not found.", host_id.as_str()),
            });
            cx.notify();
            return;
        };
        let policy = self
            .host_key_policies
            .get(&host.id)
            .copied()
            .unwrap_or_default();
        let cwd = remote_cwd
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .or_else(|| host.default_dir.clone())
            .or_else(|| {
                self.probes
                    .get(&host.id)
                    .and_then(|tp| tp.result.remote_home.clone())
            });
        let title = if !host.alias.trim().is_empty() {
            host.alias.clone()
        } else {
            host.name.clone()
        };

        let spawn_result = if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            reg.register_host_spec(host.clone());
            reg.set_host_key_policy(host.id.clone(), policy.to_terminal());
            let req = SpawnTerminalRequest {
                host: host.id.clone(),
                cwd,
                title: Some(format!("SSH: {title}")),
                cols: 100,
                rows: 28,
                cell_index: Some(0),
                ssh_host_key_policy: Some(policy.to_terminal()),
                kind: TerminalKind::Shell,
                ..SpawnTerminalRequest::default()
            };
            reg.spawn(req)
        } else {
            return;
        };

        match spawn_result {
            Ok(_) => {
                if let Ok(mut active) = self.ctx.active_host.write() {
                    *active = host.id.clone();
                }
                self.ctx.set_panel_open(PanelId::Bottom, true);
                self.ctx.request_terminal_focus();
                self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
                self.banner = Some(StatusBanner {
                    kind: BannerKind::Success,
                    message: format!("Opened SSH terminal for {title}."),
                });
            }
            Err(err) => {
                self.banner = Some(StatusBanner {
                    kind: BannerKind::Error,
                    message: format!("Failed to open SSH terminal for {title}: {err}"),
                });
            }
        }
        cx.notify();
    }

    pub(crate) fn open_all_cloud_hosts_in_terminal_grid(&mut self, cx: &mut Context<Self>) {
        self.ensure_fleet_snapshot_fresh();
        let hosts: Vec<HostSpec> = self
            .cached_fleet
            .as_ref()
            .map(|f| {
                if f.visible_hosts.is_empty() {
                    f.all_hosts.clone()
                } else {
                    f.visible_hosts.to_vec()
                }
            })
            .unwrap_or_else(|| self.ctx.remote_service.list_hosts());

        if hosts.is_empty() {
            self.banner = Some(StatusBanner {
                kind: BannerKind::Info,
                message: "No cloud hosts available to open in Terminal Grid.".to_owned(),
            });
            cx.notify();
            return;
        }

        let target_hosts: Vec<HostSpec> = hosts.into_iter().take(TERMINAL_GRID_MAX_CELLS).collect();
        let (rows, cols) = TerminalGridSpec::optimal_dims(target_hosts.len());

        let mut launched = 0usize;
        let mut errors = 0usize;
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            if let Err(err) = reg.set_grid(rows, cols) {
                self.banner = Some(StatusBanner {
                    kind: BannerKind::Error,
                    message: format!("Failed to configure {rows}x{cols} terminal grid: {err}"),
                });
                cx.notify();
                return;
            }
            let existing_shells = reg.list_shells();
            for (cell_idx, host) in target_hosts.iter().enumerate() {
                let policy = self
                    .host_key_policies
                    .get(&host.id)
                    .copied()
                    .unwrap_or_default();
                reg.register_host_spec(host.clone());
                reg.set_host_key_policy(host.id.clone(), policy.to_terminal());

                if let Some(existing) = existing_shells
                    .iter()
                    .find(|s| s.running && s.host == host.id)
                    && reg.assign_cell(cell_idx, &existing.id).is_ok()
                {
                    launched += 1;
                    continue;
                }
                let label = if !host.alias.trim().is_empty() {
                    host.alias.clone()
                } else {
                    host.name.clone()
                };
                let req = SpawnTerminalRequest {
                    host: host.id.clone(),
                    cwd: host.default_dir.clone(),
                    title: Some(format!("SSH: {label}")),
                    cols: 80,
                    rows: 24,
                    cell_index: Some(cell_idx),
                    ssh_host_key_policy: Some(policy.to_terminal()),
                    kind: TerminalKind::Shell,
                    ..SpawnTerminalRequest::default()
                };
                match reg.spawn(req) {
                    Ok(_) => launched += 1,
                    Err(_) => errors += 1,
                }
            }
        }

        self.ctx.set_panel_open(PanelId::Bottom, true);
        self.ctx.request_terminal_focus();
        self.ctx.notify_ui(UiRefreshEvent::TerminalChanged);
        self.banner = Some(StatusBanner {
            kind: if errors == 0 {
                BannerKind::Success
            } else {
                BannerKind::Info
            },
            message: format!(
                "Opened {launched} cloud host(s) in {rows}×{cols} Terminal Grid{}.",
                if errors > 0 {
                    format!(" ({errors} failed)")
                } else {
                    String::new()
                }
            ),
        });
        cx.notify();
    }

    pub(crate) fn request_delete_host(&mut self, host_id: HostId, cx: &mut Context<Self>) {
        self.context_menu = None;
        self.confirm_delete_host = Some(host_id);
        cx.notify();
    }

    pub(crate) fn confirm_delete_host_now(&mut self, host_id: HostId, cx: &mut Context<Self>) {
        self.confirm_delete_host = None;
        self.modal_nav.mark_closed();
        let removed = self.ctx.remote_service.remove_host(&host_id);
        let _ = self.ctx.store.delete_cloud_host_async(&host_id);
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            reg.remove_host_spec(&host_id);
            reg.remove_host_key_policy(&host_id);
        }
        self.probes.remove(&host_id);
        self.distro_overrides.remove(&host_id);
        self.host_key_policies.remove(&host_id);
        self.persist_probes();
        self.persist_distro_overrides();
        self.persist_host_key_policies();
        if self.selected_host_id.as_ref() == Some(&host_id) {
            self.selected_host_id = None;
        }
        if self.browse.as_ref().is_some_and(|b| b.host_id == host_id) {
            self.browse = None;
        }
        if matches!(&self.drawer, Some(d) if matches!(&d.mode, DrawerMode::Edit { host_id: id, .. } if id == &host_id))
        {
            self.drawer = None;
        }
        let label = removed
            .map(|h| if !h.alias.is_empty() { h.alias } else { h.name })
            .unwrap_or_else(|| host_id.as_str().to_owned());
        self.banner = Some(StatusBanner {
            kind: BannerKind::Info,
            message: format!("Removed cloud host '{label}'."),
        });
        self.bump_generation();
        self.ctx.notify_ui(UiRefreshEvent::HostsChanged);
        cx.notify();
    }

    pub(crate) fn copy_ssh_command(&mut self, host_id: &HostId, cx: &mut Context<Self>) {
        if let Some(host) = self.ctx.remote_service.get_host(host_id) {
            let policy = self
                .host_key_policies
                .get(host_id)
                .copied()
                .unwrap_or_default();
            let cmd = format_ssh_command_for_host(&host, policy);
            cx.write_to_clipboard(ClipboardItem::new_string(cmd.clone()));
            self.banner = Some(StatusBanner {
                kind: BannerKind::Info,
                message: format!("Copied: {cmd}"),
            });
            cx.notify();
        }
    }

    pub(crate) fn copy_host_endpoint(&mut self, host: &HostSpec, cx: &mut Context<Self>) {
        let user_prefix = host
            .user
            .as_deref()
            .filter(|u| !u.trim().is_empty())
            .map(|u| format!("{u}@"))
            .unwrap_or_default();
        let port_suffix = if host.port != 22 {
            format!(":{}", host.port)
        } else {
            String::new()
        };
        let endpoint = format!("{user_prefix}{}{port_suffix}", host.hostname);
        cx.write_to_clipboard(ClipboardItem::new_string(endpoint.clone()));
        self.banner = Some(StatusBanner {
            kind: BannerKind::Info,
            message: format!("Copied endpoint: {endpoint}"),
        });
        cx.notify();
    }

    pub(crate) fn add_remote_project_folder(
        &mut self,
        host_id: HostId,
        remote_path: &str,
        cx: &mut Context<Self>,
    ) {
        let trimmed = remote_path.trim();
        let effective = if trimmed.is_empty() { "~" } else { trimmed };
        match self
            .ctx
            .open_remote_workspace_folder(host_id.clone(), effective, None)
        {
            Ok(_) => {
                self.banner = Some(StatusBanner {
                    kind: BannerKind::Success,
                    message: format!(
                        "Added remote project {}:{} to workspace.",
                        host_id.as_str(),
                        effective
                    ),
                });
                self.bump_generation();
            }
            Err(err) => {
                self.banner = Some(StatusBanner {
                    kind: BannerKind::Error,
                    message: format!("Failed to add remote project: {err}"),
                });
            }
        }
        cx.notify();
    }

    pub(crate) fn open_remote_file_in_editor(
        &mut self,
        host_id: HostId,
        remote_path: String,
        cx: &mut Context<Self>,
    ) {
        self.ctx
            .open_remote_resource_at_line(ResourceId::remote(host_id, remote_path), None, None);
        cx.notify();
    }

    pub(crate) fn open_add_project_for_host(
        &mut self,
        host_id: HostId,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        self.selected_host_id = Some(host_id.clone());
        let initial_dir = self.initial_browse_dir(&host_id);
        self.open_sftp_browser(host_id, Some(initial_dir), window, cx);
    }
}
