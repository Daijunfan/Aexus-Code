use std::collections::HashMap;
use std::path::Path;

use aexus_contract::{HostId, HostSource, IpcCommand, ResourceId};
use aexus_remote::SshHostKeyPolicy as RemoteKeyPolicy;
use aexus_terminal::SshHostKeyPolicy as TerminalKeyPolicy;
use serde_json::{Value, json};

use super::{AexusRuntime, RuntimeUiEvent, to_json};

pub(crate) fn parse_host_key_policy_pair(
    raw: &str,
) -> Result<(RemoteKeyPolicy, TerminalKeyPolicy, &'static str), String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "accept-new" | "accept_new" | "acceptnew" => Ok((
            RemoteKeyPolicy::AcceptNew,
            TerminalKeyPolicy::AcceptNew,
            "accept-new",
        )),
        "strict" | "yes" => Ok((
            RemoteKeyPolicy::Strict,
            TerminalKeyPolicy::Strict,
            "strict",
        )),
        "off" | "no" => Ok((RemoteKeyPolicy::Off, TerminalKeyPolicy::Off, "off")),
        "inherit" | "default" => Ok((
            RemoteKeyPolicy::Inherit,
            TerminalKeyPolicy::Inherit,
            "inherit",
        )),
        _ => Err(format!(
            "invalid SSH host key policy '{raw}' (expected accept-new, strict, off, or inherit)"
        )),
    }
}

fn parse_copy_endpoint(raw: &str) -> Result<ResourceId, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("copy endpoint cannot be empty".to_owned());
    }
    if trimmed.starts_with("aexus-ssh://") || trimmed.starts_with("file://") {
        return ResourceId::from_uri(trimmed)
            .map_err(|e| format!("invalid resource URI '{trimmed}': {e}"));
    }
    if let Some((host, path)) = trimmed.split_once(':')
        && !host.is_empty()
        && host.len() > 1
        && !host.contains('/')
        && !host.contains('\\')
        && !path.is_empty()
    {
        return Ok(ResourceId::remote(HostId::new(host), path));
    }
    Ok(ResourceId::local(trimmed))
}

impl AexusRuntime {
    pub(super) async fn exec_host(&self, cmd: IpcCommand) -> Result<Value, String> {
        match cmd {
            IpcCommand::HostList => {
                let hosts = self.remote.list_hosts();
                to_json(&hosts)
            }

            IpcCommand::HostGet { host_id } => {
                let host = self.resolve_host_id_or_alias(&host_id)?;
                to_json(&host)
            }

            IpcCommand::HostAdd { spec } => {
                self.remote.upsert_host(spec.clone());
                self.store
                    .upsert_cloud_host(&spec)
                    .map_err(|e| e.to_string())?;
                self.terminals
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .register_host_spec(spec.clone());
                self.sessions.register_host_spec(spec.clone());
                self.emit(RuntimeUiEvent::HostsChanged);
                to_json(&spec)
            }

            IpcCommand::HostUpdate { spec } => {
                let endpoint_changed = self
                    .sessions
                    .lookup_host_spec(&spec.id)
                    .is_some_and(|prev| prev != spec);
                let cleared_remote_live = endpoint_changed
                    && self.sessions.clear_remote_codex_activity(&spec.id);
                self.remote.upsert_host(spec.clone());
                self.store
                    .upsert_cloud_host(&spec)
                    .map_err(|e| e.to_string())?;
                self.terminals
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .register_host_spec(spec.clone());
                self.sessions.register_host_spec(spec.clone());
                self.emit(RuntimeUiEvent::HostsChanged);
                if cleared_remote_live {
                    self.emit(RuntimeUiEvent::SessionChanged);
                }
                to_json(&spec)
            }

            IpcCommand::HostRemove { host_id } => {
                let resolved = self.resolve_host_id_or_alias(&host_id)?;
                let removed = self.remote.remove_host(&resolved.id);
                let _ = self.store.delete_cloud_host(&resolved.id);
                {
                    let mut term_reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    term_reg.remove_host_spec(&resolved.id);
                    term_reg.remove_host_key_policy(&resolved.id);
                }
                let cleared_remote_live = self.sessions.clear_remote_codex_activity(&resolved.id);
                self.sessions.remove_host_spec(&resolved.id);
                self.emit(RuntimeUiEvent::HostsChanged);
                if cleared_remote_live {
                    self.emit(RuntimeUiEvent::SessionChanged);
                }
                to_json(&removed)
            }

            IpcCommand::HostImportSshConfig { path } => {
                let imported_count = self
                    .remote
                    .reload_ssh_config(path.as_deref().map(Path::new))
                    .map_err(|e| e.to_string())?;
                let all_hosts = self.remote.list_hosts();
                let _ = self.store.upsert_cloud_hosts_batch(&all_hosts);
                {
                    let mut term_reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    for h in &all_hosts {
                        term_reg.register_host_spec(h.clone());
                        self.sessions.register_host_spec(h.clone());
                    }
                }
                self.emit(RuntimeUiEvent::HostsChanged);
                Ok(json!({
                    "imported_count": imported_count,
                    "total_hosts": all_hosts.len(),
                }))
            }

            IpcCommand::HostProbe { host_id } => {
                let resolved = self.resolve_host_id_or_alias(&host_id)?;
                let result = self
                    .remote
                    .probe_host(&resolved.id)
                    .await
                    .map_err(|e| e.to_string())?;
                // Only sync if the host still exists in catalog (never resurrecting a deleted host).
                if let Some(fresh_spec) = self.remote.get_host(&resolved.id) {
                    self.terminals
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .register_host_spec(fresh_spec.clone());
                    self.sessions.register_host_spec(fresh_spec.clone());
                    if fresh_spec.source == HostSource::User {
                        let _ = self.store.upsert_cloud_host(&fresh_spec);
                    }
                }
                self.emit(RuntimeUiEvent::HostsChanged);
                to_json(&result)
            }

            IpcCommand::HostProbeAll => {
                let results = self.remote.probe_all().await;
                let current_hosts = self.remote.list_hosts();
                {
                    let mut term_reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                    for spec in &current_hosts {
                        term_reg.register_host_spec(spec.clone());
                        self.sessions.register_host_spec(spec.clone());
                        if spec.source == HostSource::User {
                            let _ = self.store.upsert_cloud_host(spec);
                        }
                    }
                }
                self.emit(RuntimeUiEvent::HostsChanged);
                to_json(&results)
            }

            IpcCommand::HostExec {
                host_id,
                command,
                cwd,
                timeout_ms,
            } => {
                let resolved = self.resolve_host_id_or_alias(&host_id)?;
                let result = self
                    .remote
                    .exec(&resolved.id, &command, cwd.as_deref(), timeout_ms)
                    .await
                    .map_err(|e| e.to_string())?;
                to_json(&result)
            }

            IpcCommand::HostListFiles { host, path, fresh } => {
                let resolved = self.resolve_host_id_or_alias(&host)?;
                let resource = ResourceId::remote(resolved.id, path);
                let entries = if fresh {
                    self.remote.ls_fresh(&resource).await
                } else {
                    self.remote.ls(&resource).await
                }
                .map_err(|e| e.to_string())?;
                to_json(&entries)
            }

            IpcCommand::HostReadFile { host, path } => {
                let resolved = self.resolve_host_id_or_alias(&host)?;
                let resource = ResourceId::remote(resolved.id, path);
                let content = self
                    .remote
                    .read_text(&resource)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(json!({
                    "resource": resource,
                    "content": content,
                }))
            }

            IpcCommand::HostWriteFile {
                host,
                path,
                content,
            } => {
                let resolved = self.resolve_host_id_or_alias(&host)?;
                let resource = ResourceId::remote(resolved.id, path);
                self.remote
                    .write_text(&resource, &content)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(json!({
                    "resource": resource,
                    "bytes_written": content.len(),
                }))
            }

            IpcCommand::HostCopy { src, dst } => {
                let mut src_res = parse_copy_endpoint(&src)?;
                let mut dst_res = parse_copy_endpoint(&dst)?;
                if !src_res.is_local() {
                    let h = self.resolve_host_id_or_alias(&src_res.host)?;
                    src_res = ResourceId::remote(h.id, src_res.path);
                }
                if !dst_res.is_local() {
                    let h = self.resolve_host_id_or_alias(&dst_res.host)?;
                    dst_res = ResourceId::remote(h.id, dst_res.path);
                }
                self.remote
                    .copy(&src_res, &dst_res)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(json!({
                    "copied": true,
                    "src": src_res,
                    "dst": dst_res,
                }))
            }

            IpcCommand::HostSetKeyPolicy { host, policy } => {
                let resolved = self.resolve_host_id_or_alias(&host)?;
                let (remote_pol, term_pol, canonical) = parse_host_key_policy_pair(&policy)?;
                self.remote.set_host_key_policy(resolved.id.clone(), remote_pol);
                self.terminals
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .set_host_key_policy(resolved.id.clone(), term_pol);
                let mut policy_map: HashMap<String, String> = self
                    .store
                    .get_pref("aexus.remote.hostKeyPolicies")
                    .ok()
                    .flatten()
                    .unwrap_or_default();
                policy_map.insert(resolved.id.as_str().to_owned(), canonical.to_owned());
                let _ = self
                    .store
                    .set_pref("aexus.remote.hostKeyPolicies", &policy_map);
                self.emit(RuntimeUiEvent::HostsChanged);
                Ok(json!({
                    "host_id": resolved.id,
                    "policy": canonical,
                }))
            }

            other => Err(format!("unhandled host command: {other:?}")),
        }
    }
}
