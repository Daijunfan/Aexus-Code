//! Add / Edit / Duplicate Cloud Host drawer state, inputs, quick-paste parser, save & test ops.

use std::sync::Arc;

use aexus_contract::{HostId, HostSource, HostSpec};
use aexus_remote::{LinuxDistroFlavor, parse_ssh_command_str, sanitize_ssh_alias};
use gpui::prelude::*;
use gpui::{Context, Entity, PathPromptOptions, Window};

use super::CloudHostsView;
use super::model::{
    BannerKind, DrawerMode, HostDrawerState, HostKeyPolicy, OsPlatformChoice, StatusBanner,
    TimedProbe, validate_drawer_draft,
};
use crate::components::{NativeTextInput, TextInputOptions};
use crate::state::{UiRefreshEvent, WorkbenchContext};

/// Persistent `NativeTextInput` entities backing every text field of the Host Drawer.
pub(crate) struct DrawerInputs {
    pub quick_paste: Entity<NativeTextInput>,
    pub name: Entity<NativeTextInput>,
    pub alias: Entity<NativeTextInput>,
    pub hostname: Entity<NativeTextInput>,
    pub user: Entity<NativeTextInput>,
    pub port: Entity<NativeTextInput>,
    pub identity_file: Entity<NativeTextInput>,
    pub proxy_jump: Entity<NativeTextInput>,
    pub default_dir: Entity<NativeTextInput>,
}

impl DrawerInputs {
    pub fn new(ctx: &Arc<WorkbenchContext>, cx: &mut Context<CloudHostsView>) -> Self {
        let mk = |id: &'static str,
                  placeholder: &'static str,
                  mono: bool,
                  cx: &mut Context<CloudHostsView>| {
            let theme = ctx.theme();
            let c = Arc::clone(ctx);
            cx.new(|cx| {
                NativeTextInput::new(
                    TextInputOptions::new(id)
                        .placeholder(placeholder)
                        .monospace(mono)
                        .height_px(26.0)
                        .radius_px(4.0)
                        .bubble_escape(true),
                    theme,
                    cx,
                )
                .with_theme_provider(Arc::new(move || c.theme()))
            })
        };
        Self {
            quick_paste: mk(
                "drawer-quick-paste",
                "Paste: ssh -p 2222 -i ~/.ssh/id_ed25519 user@host",
                true,
                cx,
            ),
            name: mk("drawer-name", "Display Name (e.g. Prod GPU 01)", false, cx),
            alias: mk("drawer-alias", "ssh-alias (optional)", true, cx),
            hostname: mk("drawer-hostname", "203.0.113.10 or server.dev", true, cx),
            user: mk("drawer-user", "ubuntu / root", true, cx),
            port: mk("drawer-port", "22", true, cx),
            identity_file: mk("drawer-identity", "~/.ssh/id_ed25519", true, cx),
            proxy_jump: mk("drawer-proxy-jump", "bastion.dev or jump1,jump2", true, cx),
            default_dir: mk("drawer-default-dir", "/srv/projects", true, cx),
        }
    }

    pub fn ordered(&self) -> [&Entity<NativeTextInput>; 9] {
        [
            &self.quick_paste,
            &self.name,
            &self.alias,
            &self.hostname,
            &self.user,
            &self.port,
            &self.identity_file,
            &self.proxy_jump,
            &self.default_dir,
        ]
    }
}

impl CloudHostsView {
    pub(crate) fn populate_drawer_inputs(
        &mut self,
        host: Option<&HostSpec>,
        duplicate: bool,
        cx: &mut Context<Self>,
    ) {
        self.drawer_inputs
            .quick_paste
            .update(cx, |i, cx| i.clear(cx));
        let set = |ent: &Entity<NativeTextInput>, val: String, cx: &mut Context<Self>| {
            ent.update(cx, |i, cx| i.set_text(val, cx));
        };
        if let Some(h) = host {
            let name = if duplicate {
                format!("{} (Copy)", h.name)
            } else {
                h.name.clone()
            };
            let alias = if duplicate {
                format!("{}-copy", h.alias)
            } else {
                h.alias.clone()
            };
            set(&self.drawer_inputs.name, name, cx);
            set(&self.drawer_inputs.alias, alias, cx);
            set(&self.drawer_inputs.hostname, h.hostname.clone(), cx);
            set(
                &self.drawer_inputs.user,
                h.user.clone().unwrap_or_default(),
                cx,
            );
            set(&self.drawer_inputs.port, h.port.to_string(), cx);
            set(
                &self.drawer_inputs.identity_file,
                h.identity_file.clone().unwrap_or_default(),
                cx,
            );
            set(
                &self.drawer_inputs.proxy_jump,
                h.proxy_jump.clone().unwrap_or_default(),
                cx,
            );
            set(
                &self.drawer_inputs.default_dir,
                h.default_dir.clone().unwrap_or_default(),
                cx,
            );
        } else {
            for ent in [
                &self.drawer_inputs.name,
                &self.drawer_inputs.alias,
                &self.drawer_inputs.hostname,
                &self.drawer_inputs.user,
                &self.drawer_inputs.identity_file,
                &self.drawer_inputs.proxy_jump,
                &self.drawer_inputs.default_dir,
            ] {
                ent.update(cx, |i, cx| i.clear(cx));
            }
            set(&self.drawer_inputs.port, "22".to_owned(), cx);
        }
    }

    pub(crate) fn open_edit_host_drawer(
        &mut self,
        host_id: HostId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = self.ctx.remote_service.get_host(&host_id) else {
            return;
        };
        let distro_ov = self.distro_overrides.get(&host_id).copied();
        let policy = self
            .host_key_policies
            .get(&host_id)
            .copied()
            .unwrap_or_default();
        self.populate_drawer_inputs(Some(&host), false, cx);
        self.drawer = Some(HostDrawerState::from_host(
            DrawerMode::Edit {
                host_id,
                source: host.source,
            },
            &host,
            distro_ov,
            policy,
        ));
        self.context_menu = None;
        self.toolbar_menu = None;
        self.drawer_inputs.hostname.read(cx).focus(window);
        cx.notify();
    }

    pub(crate) fn open_duplicate_host_drawer(
        &mut self,
        host_id: HostId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(host) = self.ctx.remote_service.get_host(&host_id) else {
            return;
        };
        let distro_ov = self.distro_overrides.get(&host_id).copied();
        let policy = self
            .host_key_policies
            .get(&host_id)
            .copied()
            .unwrap_or_default();
        self.populate_drawer_inputs(Some(&host), true, cx);
        self.drawer = Some(HostDrawerState::from_host(
            DrawerMode::Duplicate {
                from_alias: host.alias.clone(),
            },
            &host,
            distro_ov,
            policy,
        ));
        self.context_menu = None;
        self.toolbar_menu = None;
        self.drawer_inputs.name.read(cx).focus(window);
        cx.notify();
    }

    pub(crate) fn close_drawer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.drawer = None;
        window.focus(&self.focus_handle);
        cx.notify();
    }

    pub(crate) fn cycle_drawer_focus(
        &self,
        reverse: bool,
        window: &mut Window,
        cx: &Context<Self>,
    ) -> bool {
        if self.drawer.is_none() {
            return false;
        }
        let inputs = self.drawer_inputs.ordered();
        let cur = inputs.iter().position(|e| e.read(cx).is_focused(window));
        let next = match cur {
            Some(idx) if reverse => (idx + inputs.len() - 1) % inputs.len(),
            Some(idx) => (idx + 1) % inputs.len(),
            None => 0,
        };
        inputs[next].read(cx).focus(window);
        true
    }

    pub(crate) fn apply_quick_paste(&mut self, cx: &mut Context<Self>) {
        let raw = self.drawer_inputs.quick_paste.read(cx).text().to_owned();
        let Some(parsed) = parse_ssh_command_str(&raw) else {
            if let Some(d) = self.drawer.as_mut() {
                d.quick_paste_feedback = Some(
                    "Could not parse SSH command. Expected e.g. ssh user@host -p 2222".to_owned(),
                );
            }
            cx.notify();
            return;
        };
        if let Some(name) = parsed.name {
            self.drawer_inputs
                .name
                .update(cx, |i, cx| i.set_text(name, cx));
        }
        if let Some(alias) = parsed.alias {
            self.drawer_inputs
                .alias
                .update(cx, |i, cx| i.set_text(alias, cx));
        }
        if let Some(host) = parsed.hostname {
            self.drawer_inputs
                .hostname
                .update(cx, |i, cx| i.set_text(host, cx));
        }
        if let Some(user) = parsed.user {
            self.drawer_inputs
                .user
                .update(cx, |i, cx| i.set_text(user, cx));
        }
        if let Some(port) = parsed.port {
            self.drawer_inputs
                .port
                .update(cx, |i, cx| i.set_text(port.to_string(), cx));
        }
        if let Some(id_file) = parsed.identity_file {
            self.drawer_inputs
                .identity_file
                .update(cx, |i, cx| i.set_text(id_file, cx));
        }
        if let Some(jump) = parsed.proxy_jump {
            self.drawer_inputs
                .proxy_jump
                .update(cx, |i, cx| i.set_text(jump, cx));
        }
        if let Some(d) = self.drawer.as_mut() {
            if let Some(os) = parsed.os {
                d.os_platform = OsPlatformChoice::from_os_kind(os);
            }
            if let Some(ref pol) = parsed.strict_host_key_checking {
                d.host_key_policy = HostKeyPolicy::from_ssh_value(pol);
            }
            d.validation = Default::default();
            d.quick_paste_feedback = Some("Parsed SSH CLI fields into form.".to_owned());
        }
        cx.notify();
    }

    pub(crate) fn pick_identity_file(&mut self, cx: &mut Context<Self>) {
        let prompt = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("Select SSH Private Key".into()),
        });
        cx.spawn(async move |this, cx| {
            if let Ok(Ok(Some(paths))) = prompt.await
                && let Some(first) = paths.into_iter().next()
            {
                let text = first.to_string_lossy().into_owned();
                let _ = this.update(cx, |view, cx| {
                    view.drawer_inputs
                        .identity_file
                        .update(cx, |i, cx| i.set_text(text, cx));
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn build_host_spec_from_drawer(
        &self,
        cx: &Context<Self>,
    ) -> Result<(HostSpec, HostKeyPolicy, LinuxDistroFlavor), ()> {
        let Some(drawer) = self.drawer.as_ref() else {
            return Err(());
        };
        let hostname = self
            .drawer_inputs
            .hostname
            .read(cx)
            .text()
            .trim()
            .to_owned();
        let port_raw = self.drawer_inputs.port.read(cx).text().trim().to_owned();
        let alias_raw = self.drawer_inputs.alias.read(cx).text().trim().to_owned();
        let errs = validate_drawer_draft(&hostname, &port_raw, &alias_raw);
        if !errs.is_empty() {
            return Err(());
        }
        let port = if port_raw.is_empty() {
            22
        } else {
            port_raw.parse::<u16>().unwrap_or(22)
        };
        let alias = if alias_raw.is_empty() {
            sanitize_ssh_alias(&hostname)
        } else {
            alias_raw
        };
        let name_raw = self.drawer_inputs.name.read(cx).text().trim().to_owned();
        let name = if name_raw.is_empty() {
            alias.clone()
        } else {
            name_raw
        };
        let opt_field = |e: &Entity<NativeTextInput>| {
            let s = e.read(cx).text().trim().to_owned();
            if s.is_empty() { None } else { Some(s) }
        };
        let (id, source) = match &drawer.mode {
            DrawerMode::Edit { host_id, source } => (host_id.clone(), *source),
            DrawerMode::Create | DrawerMode::Duplicate { .. } => {
                (HostId::new(alias.clone()), HostSource::User)
            }
        };
        let spec = HostSpec {
            id,
            alias,
            name,
            hostname,
            port,
            user: opt_field(&self.drawer_inputs.user),
            identity_file: opt_field(&self.drawer_inputs.identity_file),
            os: drawer.effective_os_kind(),
            default_dir: opt_field(&self.drawer_inputs.default_dir),
            source,
            proxy_jump: opt_field(&self.drawer_inputs.proxy_jump),
        };
        Ok((spec, drawer.host_key_policy, drawer.distro))
    }

    pub(crate) fn save_drawer_host(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let hostname = self
            .drawer_inputs
            .hostname
            .read(cx)
            .text()
            .trim()
            .to_owned();
        let port_raw = self.drawer_inputs.port.read(cx).text().trim().to_owned();
        let alias_raw = self.drawer_inputs.alias.read(cx).text().trim().to_owned();
        let errs = validate_drawer_draft(&hostname, &port_raw, &alias_raw);
        if !errs.is_empty() {
            if let Some(d) = self.drawer.as_mut() {
                d.validation = errs;
            }
            cx.notify();
            return;
        }
        let Ok((spec, policy, distro)) = self.build_host_spec_from_drawer(cx) else {
            return;
        };
        let host_id = spec.id.clone();
        let label = spec.alias.clone();

        self.ctx.remote_service.upsert_host(spec.clone());
        let _ = self.ctx.store.upsert_cloud_host_async(&spec);
        if let Ok(mut reg) = self.ctx.terminal_registry.write() {
            reg.register_host_spec(spec);
        }
        self.host_key_policies.insert(host_id.clone(), policy);
        self.sync_host_policy_to_services(&host_id, policy);
        self.persist_host_key_policies();

        if self
            .drawer
            .as_ref()
            .is_some_and(|d| d.os_platform == OsPlatformChoice::Linux)
        {
            self.distro_overrides.insert(host_id.clone(), distro);
        } else {
            self.distro_overrides.remove(&host_id);
        }
        self.persist_distro_overrides();

        self.selected_host_id = Some(host_id);
        self.drawer = None;
        self.banner = Some(StatusBanner {
            kind: BannerKind::Success,
            message: format!("Saved cloud host '{label}'."),
        });
        self.bump_generation();
        self.ctx.notify_ui(UiRefreshEvent::HostsChanged);
        window.focus(&self.focus_handle);
        cx.notify();
    }

    pub(crate) fn test_drawer_connection(&mut self, cx: &mut Context<Self>) {
        let hostname = self
            .drawer_inputs
            .hostname
            .read(cx)
            .text()
            .trim()
            .to_owned();
        let port_raw = self.drawer_inputs.port.read(cx).text().trim().to_owned();
        let alias_raw = self.drawer_inputs.alias.read(cx).text().trim().to_owned();
        let errs = validate_drawer_draft(&hostname, &port_raw, &alias_raw);
        if !errs.is_empty() {
            if let Some(d) = self.drawer.as_mut() {
                d.validation = errs;
            }
            cx.notify();
            return;
        }
        let Ok((spec, policy, _)) = self.build_host_spec_from_drawer(cx) else {
            return;
        };
        if let Some(d) = self.drawer.as_mut() {
            d.test_probing = true;
            d.test_result = None;
        }
        cx.notify();

        let ctx = Arc::clone(&self.ctx);
        let probe_id = spec.id.clone();
        ctx.remote_service
            .set_host_key_policy(probe_id.clone(), policy.to_remote());
        let remote = Arc::clone(&ctx.remote_service);
        cx.spawn(async move |this, cx| {
            let task = ctx
                .tokio_rt
                .spawn(async move { remote.pool().probe_host(&spec).await });
            let result = task.await.ok();
            let now_ms = chrono::Utc::now().timestamp_millis();
            let _ = this.update(cx, |view, cx| {
                if let Some(d) = view.drawer.as_mut() {
                    d.test_probing = false;
                    d.test_result = result.clone();
                }
                if let Some(res) = result
                    && view.ctx.remote_service.get_host(&probe_id).is_some()
                {
                    view.probes.insert(
                        probe_id,
                        TimedProbe {
                            result: res,
                            checked_at_ms: now_ms,
                        },
                    );
                    view.persist_probes();
                    view.bump_generation();
                }
                cx.notify();
            });
        })
        .detach();
    }
}
