use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};

use aexus_contract::{FileEntry, HostId, HostProbeResult, HostSpec, RemoteExecResult, ResourceId};

use crate::cache::{CacheLookup, RemoteCache};
use crate::catalog::HostCatalog;
use crate::control_master::{ControlMasterBuilder, ControlMasterConfig, SshHostKeyPolicy};
use crate::error::{RemoteError, RemoteResult};
use crate::sftp::SftpPool;

fn unix_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// High-level facade combining [`HostCatalog`], [`SftpPool`], and [`RemoteCache`] (SWR)
/// for `aexus-cli`, `aexus-ui`, and `aexus-terminal`.
#[derive(Clone)]
pub struct RemoteService {
    catalog: Arc<RwLock<HostCatalog>>,
    pool: Arc<SftpPool>,
    cache: Arc<RemoteCache>,
    latest_probes: Arc<RwLock<HashMap<HostId, (HostProbeResult, i64)>>>,
}

impl Default for RemoteService {
    fn default() -> Self {
        Self::new(
            HostCatalog::default(),
            ControlMasterConfig::default(),
            RemoteCache::default(),
        )
    }
}

impl RemoteService {
    pub fn new(
        catalog: HostCatalog,
        control_config: ControlMasterConfig,
        cache: RemoteCache,
    ) -> Self {
        Self {
            catalog: Arc::new(RwLock::new(catalog)),
            pool: Arc::new(SftpPool::new(ControlMasterBuilder::new(control_config))),
            cache: Arc::new(cache),
            latest_probes: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// Loads `~/.ssh/config` and combines with `user_hosts` into a ready-to-use `RemoteService`.
    pub fn load_with_ssh_config(
        user_hosts: Vec<HostSpec>,
        ssh_config_path: Option<&Path>,
    ) -> RemoteResult<Self> {
        let catalog = HostCatalog::load_with_ssh_config(user_hosts, ssh_config_path)?;
        Ok(Self::new(
            catalog,
            ControlMasterConfig::default(),
            RemoteCache::default(),
        ))
    }

    pub fn pool(&self) -> &SftpPool {
        &self.pool
    }

    pub fn cache(&self) -> &RemoteCache {
        &self.cache
    }

    pub fn builder(&self) -> &ControlMasterBuilder {
        self.pool.builder()
    }

    // --- Host Catalog Operations ---

    pub fn list_hosts(&self) -> Vec<HostSpec> {
        self.catalog
            .read()
            .expect("HostCatalog lock poisoned")
            .list()
    }

    pub fn get_host(&self, host_id: &HostId) -> Option<HostSpec> {
        self.catalog
            .read()
            .expect("HostCatalog lock poisoned")
            .get(host_id)
    }

    pub fn resolve_host(&self, query: &str) -> Option<HostSpec> {
        self.catalog
            .read()
            .expect("HostCatalog lock poisoned")
            .resolve(query)
    }

    pub fn resolve_uri_host(&self, resource: &ResourceId) -> RemoteResult<HostSpec> {
        self.catalog
            .read()
            .expect("HostCatalog lock poisoned")
            .resolve_uri_host(resource)
    }

    pub fn upsert_host(&self, spec: HostSpec) {
        self.catalog
            .write()
            .expect("HostCatalog lock poisoned")
            .upsert_host(spec);
    }

    pub fn remove_host(&self, host_id: &HostId) -> Option<HostSpec> {
        self.pool.builder().remove_host_key_policy(host_id);
        if let Ok(mut probes) = self.latest_probes.write() {
            probes.remove(host_id);
        }
        self.catalog
            .write()
            .expect("HostCatalog lock poisoned")
            .remove_host(host_id)
    }

    /// Registers or updates a per-host `StrictHostKeyChecking` policy on the underlying transport.
    pub fn set_host_key_policy(&self, host_id: HostId, policy: SshHostKeyPolicy) {
        self.pool.builder().set_host_key_policy(host_id, policy);
    }

    /// Removes a per-host `StrictHostKeyChecking` policy from the underlying transport.
    pub fn remove_host_key_policy(&self, host_id: &HostId) {
        self.pool.builder().remove_host_key_policy(host_id);
    }

    /// Returns all probe results recorded in this process with their `(result, checked_at_ms)` timestamps.
    pub fn latest_probes(&self) -> Vec<(HostProbeResult, i64)> {
        self.latest_probes
            .read()
            .map(|g| g.values().cloned().collect())
            .unwrap_or_default()
    }

    /// Records or updates a probe result in the shared in-memory probe map.
    pub fn record_probe_result(&self, result: HostProbeResult, checked_at_ms: i64) {
        if let Ok(mut guard) = self.latest_probes.write() {
            guard.insert(result.host.clone(), (result, checked_at_ms));
        }
    }

    pub fn reload_ssh_config(&self, path: Option<&Path>) -> RemoteResult<usize> {
        self.catalog
            .write()
            .expect("HostCatalog lock poisoned")
            .reload_ssh_config(path)
    }

    // --- Transport Argument Builders (for aexus-terminal & CLI) ---

    /// Builds `ssh` args for an interactive terminal PTY using the host's **interactive** ControlMaster socket.
    pub fn interactive_ssh_args(
        &self,
        host_id: &HostId,
        remote_cwd: Option<&str>,
    ) -> RemoteResult<Vec<String>> {
        let host = self
            .get_host(host_id)
            .ok_or_else(|| RemoteError::HostNotFound(host_id.as_str().to_owned()))?;
        Ok(self.pool.builder().build_ssh_interactive_args(&host, remote_cwd))
    }

    /// Builds forced-PTY `ssh -tt` args using the host's **interactive** ControlMaster socket,
    /// supporting an optional remote command (e.g. native coding agent CLI).
    pub fn interactive_pty_ssh_args(
        &self,
        host_id: &HostId,
        remote_cwd: Option<&str>,
        remote_command: Option<&str>,
    ) -> RemoteResult<Vec<String>> {
        let host = self
            .get_host(host_id)
            .ok_or_else(|| RemoteError::HostNotFound(host_id.as_str().to_owned()))?;
        Ok(self
            .pool
            .builder()
            .build_ssh_pty_args(&host, remote_cwd, remote_command))
    }

    /// Builds `ssh` args for a batch command using the host's **batch** ControlMaster socket.
    pub fn batch_ssh_args(
        &self,
        host_id: &HostId,
        remote_command: &str,
    ) -> RemoteResult<Vec<String>> {
        let host = self
            .get_host(host_id)
            .ok_or_else(|| RemoteError::HostNotFound(host_id.as_str().to_owned()))?;
        Ok(self
            .pool
            .builder()
            .build_ssh_exec_args(&host, remote_command))
    }

    // --- Remote File Operations with SWR Caching ---

    /// Lists a remote directory (`aexus-ssh://<host>/<path>`) with 2s fresh / 10s SWR caching.
    pub async fn ls(&self, resource: &ResourceId) -> RemoteResult<Vec<FileEntry>> {
        let host = self.resolve_uri_host(resource)?;
        match self.cache.dirs.get(&host.id, &resource.path) {
            CacheLookup::Fresh(entries) => return Ok(entries.to_vec()),
            CacheLookup::Stale(entries) => {
                // Return stale immediately and revalidate asynchronously.
                let pool = Arc::clone(&self.pool);
                let cache = Arc::clone(&self.cache);
                let host_clone = host.clone();
                let path_clone = resource.path.clone();
                tokio::spawn(async move {
                    if let Ok(fresh) = pool.ls(&host_clone, &path_clone).await {
                        cache.dirs.insert(&host_clone.id, &path_clone, Arc::from(fresh));
                    }
                });
                return Ok(entries.to_vec());
            }
            CacheLookup::Miss => {}
        }

        let entries = self.pool.ls(&host, &resource.path).await?;
        self.cache
            .dirs
            .insert(&host.id, &resource.path, Arc::from(entries.as_slice()));
        Ok(entries)
    }

    /// Lists a remote directory bypassing the SWR cache and updating it with fresh results.
    pub async fn ls_fresh(&self, resource: &ResourceId) -> RemoteResult<Vec<FileEntry>> {
        let host = self.resolve_uri_host(resource)?;
        let entries = self.pool.ls(&host, &resource.path).await?;
        self.cache
            .dirs
            .insert(&host.id, &resource.path, Arc::from(entries.as_slice()));
        Ok(entries)
    }

    /// Reads remote file bytes with 2s fresh / 10s SWR caching.
    pub async fn read_bytes(&self, resource: &ResourceId) -> RemoteResult<Vec<u8>> {
        let host = self.resolve_uri_host(resource)?;
        match self.cache.files.get(&host.id, &resource.path) {
            CacheLookup::Fresh(bytes) => return Ok(bytes.to_vec()),
            CacheLookup::Stale(bytes) => {
                let pool = Arc::clone(&self.pool);
                let cache = Arc::clone(&self.cache);
                let host_clone = host.clone();
                let path_clone = resource.path.clone();
                tokio::spawn(async move {
                    if let Ok(fresh) = pool.read_bytes(&host_clone, &path_clone).await {
                        cache.files.insert(&host_clone.id, &path_clone, Arc::from(fresh));
                    }
                });
                return Ok(bytes.to_vec());
            }
            CacheLookup::Miss => {}
        }

        let bytes = self.pool.read_bytes(&host, &resource.path).await?;
        self.cache
            .files
            .insert(&host.id, &resource.path, Arc::from(bytes.as_slice()));
        Ok(bytes)
    }

    /// Reads a remote UTF-8 text file with SWR caching.
    pub async fn read_text(&self, resource: &ResourceId) -> RemoteResult<String> {
        let bytes = self.read_bytes(resource).await?;
        Ok(String::from_utf8(bytes)?)
    }

    /// Writes bytes to a remote file and automatically invalidates the path + bumps host generation.
    pub async fn write_bytes(&self, resource: &ResourceId, data: &[u8]) -> RemoteResult<()> {
        let host = self.resolve_uri_host(resource)?;
        self.pool.write_bytes(&host, &resource.path, data).await?;
        self.cache.on_mutation(&host.id, &resource.path);
        Ok(())
    }

    /// Writes UTF-8 text to a remote file and automatically invalidates the path + bumps host generation.
    pub async fn write_text(&self, resource: &ResourceId, content: &str) -> RemoteResult<()> {
        self.write_bytes(resource, content.as_bytes()).await
    }

    /// Copies between local and remote resources:
    /// - `local -> remote`
    /// - `remote -> local`
    /// - `remote -> remote` (same host or cross host)
    ///
    /// Automatically invalidates cache and bumps host generation for any remote destination.
    pub async fn copy(&self, src: &ResourceId, dst: &ResourceId) -> RemoteResult<()> {
        match (src.is_local(), dst.is_local()) {
            (true, true) => Err(RemoteError::LocalResourceUnsupported(format!(
                "both source ({}) and destination ({}) are local",
                src.to_uri(),
                dst.to_uri()
            ))),
            (true, false) => {
                let dst_host = self.resolve_uri_host(dst)?;
                self.pool
                    .copy_local_to_remote(Path::new(&src.path), &dst_host, &dst.path)
                    .await?;
                self.cache.on_mutation(&dst_host.id, &dst.path);
                Ok(())
            }
            (false, true) => {
                let src_host = self.resolve_uri_host(src)?;
                self.pool
                    .copy_remote_to_local(&src_host, &src.path, Path::new(&dst.path))
                    .await
            }
            (false, false) => {
                let src_host = self.resolve_uri_host(src)?;
                let dst_host = self.resolve_uri_host(dst)?;
                self.pool
                    .copy_remote_to_remote(&src_host, &src.path, &dst_host, &dst.path)
                    .await?;
                self.cache.on_mutation(&dst_host.id, &dst.path);
                Ok(())
            }
        }
    }

    // --- Remote Execution & Probing ---

    pub async fn exec(
        &self,
        host_id: &HostId,
        command: &str,
        cwd: Option<&str>,
        timeout_ms: Option<u64>,
    ) -> RemoteResult<RemoteExecResult> {
        let host = self
            .get_host(host_id)
            .ok_or_else(|| RemoteError::HostNotFound(host_id.as_str().to_owned()))?;
        self.pool.exec(&host, command, cwd, timeout_ms).await
    }

    pub async fn probe_host(&self, host_id: &HostId) -> RemoteResult<HostProbeResult> {
        let host = self
            .get_host(host_id)
            .ok_or_else(|| RemoteError::HostNotFound(host_id.as_str().to_owned()))?;
        let res = self.pool.probe_host(&host).await;
        let now_ms = unix_now_ms();
        self.record_probe_result(res.clone(), now_ms);
        if let Some(detected) = res.os_detected
            && host.os == aexus_contract::OsKind::Unknown
        {
            let mut updated = host;
            updated.os = detected;
            self.upsert_host(updated);
        }
        Ok(res)
    }

    /// Probes all hosts in the catalog concurrently with bounded concurrency (`6` in flight)
    /// so large SSH fleets never exhaust local file descriptors or spawn a process storm.
    pub async fn probe_all(&self) -> Vec<HostProbeResult> {
        const MAX_CONCURRENT_PROBES: usize = 6;
        let hosts = self.list_hosts();
        let sem = Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_PROBES));
        let mut handles = Vec::with_capacity(hosts.len());
        for host in hosts {
            let pool = Arc::clone(&self.pool);
            let sem_clone = Arc::clone(&sem);
            handles.push(tokio::spawn(async move {
                let _permit = sem_clone.acquire_owned().await.ok();
                let res = pool.probe_host(&host).await;
                (host, res)
            }));
        }
        let now_ms = unix_now_ms();
        let mut results = Vec::with_capacity(handles.len());
        for handle in handles {
            if let Ok((host, res)) = handle.await {
                self.record_probe_result(res.clone(), now_ms);
                if let Some(detected) = res.os_detected
                    && host.os == aexus_contract::OsKind::Unknown
                {
                    let mut updated = host;
                    updated.os = detected;
                    self.upsert_host(updated);
                }
                results.push(res);
            }
        }
        results
    }

    // --- Cache & Pool Lifecycle ---

    pub fn invalidate_path(&self, host_id: &HostId, path: &str) {
        self.cache.invalidate_path(host_id, path);
    }

    pub fn bump_host_generation(&self, host_id: &HostId) -> u64 {
        self.cache.bump_host_generation(host_id)
    }

    pub async fn shutdown(&self) {
        self.pool.close_all().await;
    }
}
