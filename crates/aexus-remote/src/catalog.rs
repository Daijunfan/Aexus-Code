use std::collections::HashSet;
use std::path::Path;

use aexus_contract::{HostId, HostSource, HostSpec, OsKind, ResourceId};

use crate::error::{RemoteError, RemoteResult};
use crate::ssh_config::load_ssh_config_hosts;

/// Unified catalog of remote cloud hosts combining user/imported [`HostSpec`]s
/// with entries parsed from `~/.ssh/config`.
///
/// Deduplication rule: hosts are deduplicated by alias (case-insensitive),
/// with `User` > `LegacyImport` > `SshConfig` priority.
#[derive(Debug, Clone, Default)]
pub struct HostCatalog {
    user_hosts: Vec<HostSpec>,
    ssh_config_hosts: Vec<HostSpec>,
}

impl HostCatalog {
    pub fn new() -> Self {
        Self::default()
    }

    /// Creates a catalog from explicit user/imported hosts and parsed SSH config hosts.
    pub fn from_hosts(user_hosts: Vec<HostSpec>, ssh_config_hosts: Vec<HostSpec>) -> Self {
        Self {
            user_hosts,
            ssh_config_hosts,
        }
    }

    /// Loads `~/.ssh/config` (or a custom path) and combines it with `user_hosts`.
    pub fn load_with_ssh_config(
        user_hosts: Vec<HostSpec>,
        ssh_config_path: Option<&Path>,
    ) -> RemoteResult<Self> {
        let ssh_config_hosts = load_ssh_config_hosts(ssh_config_path)?;
        Ok(Self {
            user_hosts,
            ssh_config_hosts,
        })
    }

    /// Inserts or updates a user-managed host (matched by `id` or `alias`).
    pub fn upsert_host(&mut self, spec: HostSpec) {
        if let Some(existing) = self
            .user_hosts
            .iter_mut()
            .find(|h| h.id == spec.id || h.alias.eq_ignore_ascii_case(&spec.alias))
        {
            *existing = spec;
        } else {
            self.user_hosts.push(spec);
        }
    }

    /// Removes a host by `HostId` (or case-insensitive alias) from user hosts and in-memory SSH config hosts.
    pub fn remove_host(&mut self, host_id: &HostId) -> Option<HostSpec> {
        if let Some(idx) = self.user_hosts.iter().position(|h| {
            &h.id == host_id || h.alias.eq_ignore_ascii_case(host_id.as_str())
        }) {
            let removed = self.user_hosts.remove(idx);
            self.ssh_config_hosts.retain(|h| {
                &h.id != host_id && !h.alias.eq_ignore_ascii_case(&removed.alias)
            });
            return Some(removed);
        }
        if let Some(idx) = self.ssh_config_hosts.iter().position(|h| {
            &h.id == host_id || h.alias.eq_ignore_ascii_case(host_id.as_str())
        }) {
            return Some(self.ssh_config_hosts.remove(idx));
        }
        None
    }

    /// Returns `true` if two `HostSpec` values refer to the same SSH connection endpoint
    /// (`id`, `alias`, `hostname`, `port`, `user`, `identity_file`, and `proxy_jump`).
    pub fn connection_identity_matches(a: &HostSpec, b: &HostSpec) -> bool {
        a.id == b.id
            && a.alias.eq_ignore_ascii_case(&b.alias)
            && a.hostname.trim() == b.hostname.trim()
            && a.port == b.port
            && a.user.as_deref().map(str::trim) == b.user.as_deref().map(str::trim)
            && a.identity_file.as_deref().map(str::trim)
                == b.identity_file.as_deref().map(str::trim)
            && a.proxy_jump.as_deref().map(str::trim) == b.proxy_jump.as_deref().map(str::trim)
    }

    /// Alias for [`Self::connection_identity_matches`].
    pub fn same_connection_identity(a: &HostSpec, b: &HostSpec) -> bool {
        Self::connection_identity_matches(a, b)
    }

    /// Updates `os` in-place on the currently active catalog entry matching `snapshot` ONLY if:
    /// 1. The host still exists as the active unshadowed entry in the catalog (never resurrects a deleted host),
    /// 2. Its active connection identity still matches `snapshot` (never applies stale probe results
    ///    after an endpoint edit), and
    /// 3. Its current `os` is still `OsKind::Unknown` (never overwrites user-selected OS or other fields,
    ///    and never promotes `HostSource::SshConfig` entries into `user_hosts`).
    pub fn update_detected_os_if_matching(
        &mut self,
        snapshot: &HostSpec,
        detected: OsKind,
    ) -> bool {
        if detected == OsKind::Unknown {
            return false;
        }

        let can_refine = |current: OsKind| -> bool {
            current == OsKind::Unknown
                || (current == OsKind::Linux && detected != OsKind::Linux)
        };

        if let Some(entry) = self
            .user_hosts
            .iter_mut()
            .filter(|h| h.source == HostSource::User)
            .find(|h| h.id == snapshot.id)
        {
            if Self::connection_identity_matches(entry, snapshot) && can_refine(entry.os) {
                entry.os = detected;
                return true;
            }
            return false;
        }
        if !snapshot.alias.trim().is_empty()
            && self
                .user_hosts
                .iter()
                .filter(|h| h.source == HostSource::User)
                .any(|h| h.alias.eq_ignore_ascii_case(&snapshot.alias))
        {
            return false;
        }

        if let Some(entry) = self
            .user_hosts
            .iter_mut()
            .filter(|h| h.source != HostSource::User)
            .find(|h| h.id == snapshot.id)
        {
            if Self::connection_identity_matches(entry, snapshot) && can_refine(entry.os) {
                entry.os = detected;
                return true;
            }
            return false;
        }
        if !snapshot.alias.trim().is_empty()
            && self
                .user_hosts
                .iter()
                .filter(|h| h.source != HostSource::User)
                .any(|h| h.alias.eq_ignore_ascii_case(&snapshot.alias))
        {
            return false;
        }

        if let Some(entry) = self
            .ssh_config_hosts
            .iter_mut()
            .find(|h| h.id == snapshot.id)
            && Self::connection_identity_matches(entry, snapshot)
            && can_refine(entry.os)
        {
            entry.os = detected;
            return true;
        }

        false
    }

    /// Replaces the SSH config-sourced host list (e.g. after reloading `~/.ssh/config`),
    /// preserving any runtime-probed `OsKind` when the host's connection identity is unchanged.
    pub fn replace_ssh_config_hosts(&mut self, mut hosts: Vec<HostSpec>) {
        for next in &mut hosts {
            if next.os == OsKind::Unknown
                && let Some(prev) = self
                    .ssh_config_hosts
                    .iter()
                    .find(|p| p.alias.eq_ignore_ascii_case(&next.alias))
                && prev.os != OsKind::Unknown
                && Self::connection_identity_matches(prev, next)
            {
                next.os = prev.os;
            }
        }
        self.ssh_config_hosts = hosts;
    }

    /// Reloads SSH config hosts from disk (`~/.ssh/config` or custom path).
    pub fn reload_ssh_config(&mut self, path: Option<&Path>) -> RemoteResult<usize> {
        let hosts = load_ssh_config_hosts(path)?;
        let count = hosts.len();
        self.replace_ssh_config_hosts(hosts);
        Ok(count)
    }

    /// Returns all merged hosts, deduplicated by alias with user/imported hosts taking priority.
    pub fn list(&self) -> Vec<HostSpec> {
        let mut merged = Vec::with_capacity(self.user_hosts.len() + self.ssh_config_hosts.len());
        let mut seen_aliases: HashSet<String> = HashSet::new();

        // First pass: User hosts
        for host in self
            .user_hosts
            .iter()
            .filter(|h| h.source == HostSource::User)
        {
            if seen_aliases.insert(host.alias.to_ascii_lowercase()) {
                merged.push(host.clone());
            }
        }

        // Second pass: LegacyImport / other non-User hosts in user_hosts
        for host in self
            .user_hosts
            .iter()
            .filter(|h| h.source != HostSource::User)
        {
            if seen_aliases.insert(host.alias.to_ascii_lowercase()) {
                merged.push(host.clone());
            }
        }

        // Third pass: ~/.ssh/config hosts not shadowed by user hosts
        for host in &self.ssh_config_hosts {
            if seen_aliases.insert(host.alias.to_ascii_lowercase()) {
                merged.push(host.clone());
            }
        }

        merged
    }

    pub fn len(&self) -> usize {
        self.list().len()
    }

    pub fn is_empty(&self) -> bool {
        self.user_hosts.is_empty() && self.ssh_config_hosts.is_empty()
    }

    /// Looks up a host by exact [`HostId`], falling back to [`Self::resolve`].
    pub fn get(&self, host_id: &HostId) -> Option<HostSpec> {
        self.resolve(host_id.as_str())
    }

    /// Resolves a host by (in order):
    /// 1. Exact `id` match
    /// 2. Exact `alias` match
    /// 3. Case-insensitive `alias` match
    /// 4. Exact `hostname` match
    /// 5. Case-insensitive `name` match
    ///
    /// Preserves `User` > `LegacyImport` > `SshConfig` precedence without cloning the catalog.
    pub fn resolve(&self, query: &str) -> Option<HostSpec> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return None;
        }
        let ordered = || {
            self.user_hosts
                .iter()
                .filter(|h| h.source == HostSource::User)
                .chain(self.user_hosts.iter().filter(|h| h.source != HostSource::User))
                .chain(self.ssh_config_hosts.iter())
        };

        if let Some(h) = ordered().find(|h| h.id.as_str() == trimmed) {
            return Some(h.clone());
        }
        if let Some(h) = ordered().find(|h| h.alias == trimmed) {
            return Some(h.clone());
        }
        if let Some(h) = ordered().find(|h| h.alias.eq_ignore_ascii_case(trimmed)) {
            return Some(h.clone());
        }
        if let Some(h) = ordered().find(|h| h.hostname == trimmed) {
            return Some(h.clone());
        }
        if let Some(h) = ordered().find(|h| h.name.eq_ignore_ascii_case(trimmed)) {
            return Some(h.clone());
        }
        None
    }

    /// Resolves the [`HostSpec`] targeted by an `aexus-ssh://<host>/<path>` [`ResourceId`].
    ///
    /// Returns [`RemoteError::LocalResourceUnsupported`] if `resource` is local (`file://`).
    pub fn resolve_uri_host(&self, resource: &ResourceId) -> RemoteResult<HostSpec> {
        if resource.is_local() {
            return Err(RemoteError::LocalResourceUnsupported(resource.to_uri()));
        }
        self.resolve(resource.host.as_str())
            .ok_or_else(|| RemoteError::HostNotFound(resource.host.as_str().to_owned()))
    }
}
