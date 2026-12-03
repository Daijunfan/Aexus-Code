//! Persistent per-host SFTP worker pool plus SSH batch `exec` and host `probe` operations.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use aexus_contract::{FileEntry, HostId, HostProbeResult, HostSpec, OsKind, RemoteExecResult};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

use crate::control_master::{ControlMasterBuilder, TransportChannel, shell_quote_posix};
use crate::error::{RemoteError, RemoteResult};

use super::paths::{
    normalize_display_path, normalize_sftp_path, parse_probe_output, parse_sftp_ls_output,
    quote_sftp_arg, validate_sftp_path,
};

const DEFAULT_EXEC_TIMEOUT_MS: u64 = 30_000;
const DEFAULT_SFTP_OP_TIMEOUT_MS: u64 = 30_000;
const PROBE_TIMEOUT_MS: u64 = 10_000;
const MAX_SFTP_STDOUT_BYTES: usize = 16 * 1024 * 1024;

fn host_worker_fingerprint(host: &HostSpec) -> String {
    format!(
        "{}|{}|{}|{:?}|{:?}|{:?}|{:?}",
        host.alias.trim().to_ascii_lowercase(),
        host.hostname.trim(),
        host.port,
        host.user.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        host.identity_file
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        host.proxy_jump
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        host.os,
    )
}

/// Persistent `sftp -b -` child process pipeline for a single remote host.
struct SftpWorker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    stderr_buf: Arc<StdMutex<Vec<String>>>,
    fingerprint: String,
    spawn_epoch: u64,
}

impl SftpWorker {
    async fn spawn(
        builder: &ControlMasterBuilder,
        host: &HostSpec,
        spawn_epoch: u64,
    ) -> RemoteResult<Self> {
        builder.ensure_ctl_dir(host, TransportChannel::Batch)?;
        let args = builder.build_sftp_args(host);

        let mut cmd = Command::new(&builder.config().sftp_binary);
        cmd.args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|err| {
            RemoteError::SftpProtocol(format!(
                "failed to spawn `{}` for host `{}`: {err}",
                builder.config().sftp_binary,
                host.alias
            ))
        })?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| RemoteError::SftpProtocol("failed to capture sftp stdin".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| RemoteError::SftpProtocol("failed to capture sftp stdout".into()))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| RemoteError::SftpProtocol("failed to capture sftp stderr".into()))?;

        let stderr_buf = Arc::new(StdMutex::new(Vec::<String>::new()));
        let stderr_clone = Arc::clone(&stderr_buf);
        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr);
            let mut line = String::new();
            while let Ok(n) = reader.read_line(&mut line).await {
                if n == 0 {
                    break;
                }
                let trimmed = line.trim().to_owned();
                if !trimmed.is_empty()
                    && let Ok(mut guard) = stderr_clone.lock()
                {
                    if guard.len() >= 128 {
                        guard.remove(0);
                    }
                    guard.push(trimmed);
                }
                line.clear();
            }
        });

        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            stderr_buf,
            fingerprint: host_worker_fingerprint(host),
            spawn_epoch,
        })
    }

    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn drain_stderr(&self) -> String {
        if let Ok(mut guard) = self.stderr_buf.lock() {
            let joined = guard.join("\n");
            guard.clear();
            joined
        } else {
            String::new()
        }
    }

    async fn run_command(
        &mut self,
        command: &str,
        timeout_ms: u64,
    ) -> RemoteResult<(String, String)> {
        let _ = self.drain_stderr();

        let payload = format!("-{command}\nversion\n");
        self.stdin.write_all(payload.as_bytes()).await?;
        self.stdin.flush().await?;

        let read_fut = async {
            let mut out_lines = Vec::new();
            let mut total_bytes = 0usize;
            let mut line = String::new();

            loop {
                line.clear();
                let n = self.stdout.read_line(&mut line).await?;
                if n == 0 {
                    return Err(RemoteError::SftpProtocol(
                        "persistent sftp process exited unexpectedly".to_owned(),
                    ));
                }
                total_bytes = total_bytes.saturating_add(n);
                if total_bytes > MAX_SFTP_STDOUT_BYTES {
                    return Err(RemoteError::SftpProtocol(format!(
                        "sftp output for `{command}` exceeded {MAX_SFTP_STDOUT_BYTES} bytes"
                    )));
                }
                let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                if trimmed == "sftp> version" || trimmed.trim_start() == "sftp> version" {
                    continue;
                }
                if trimmed.starts_with("SFTP protocol version") {
                    break;
                }
                if trimmed.starts_with("sftp> -") {
                    continue;
                }
                out_lines.push(trimmed.to_owned());
            }

            Ok(out_lines.join("\n"))
        };

        let stdout = tokio::time::timeout(Duration::from_millis(timeout_ms), read_fut)
            .await
            .map_err(|_| RemoteError::Timeout {
                operation: command.to_owned(),
                timeout_ms,
            })??;

        tokio::task::yield_now().await;
        tokio::task::yield_now().await;
        let stderr = self.drain_stderr();
        Ok((stdout, stderr))
    }

    async fn close(mut self) {
        let _ = self.stdin.write_all(b"bye\n").await;
        let _ = self.stdin.flush().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), self.child.wait()).await;
        let _ = self.child.kill().await;
    }
}

type WorkerSlot = Arc<Mutex<Option<SftpWorker>>>;
type WorkerMap = Arc<RwLock<HashMap<HostId, WorkerSlot>>>;

/// Pool of persistent per-host SFTP workers plus SSH batch `exec` and host `probe` operations.
#[derive(Clone)]
pub struct SftpPool {
    builder: ControlMasterBuilder,
    workers: WorkerMap,
    host_epochs: Arc<StdMutex<HashMap<HostId, u64>>>,
}

impl Default for SftpPool {
    fn default() -> Self {
        Self::new(ControlMasterBuilder::default())
    }
}

impl SftpPool {
    pub fn new(builder: ControlMasterBuilder) -> Self {
        Self {
            builder,
            workers: Arc::new(RwLock::new(HashMap::new())),
            host_epochs: Arc::new(StdMutex::new(HashMap::new())),
        }
    }

    pub fn builder(&self) -> &ControlMasterBuilder {
        &self.builder
    }

    fn current_host_epoch(&self, host_id: &HostId) -> u64 {
        self.host_epochs
            .lock()
            .ok()
            .and_then(|g| g.get(host_id).copied())
            .unwrap_or(0)
    }

    /// Synchronously marks any existing persistent SFTP worker and batch ControlMaster socket for
    /// `host_id` stale (safe to call from non-async `upsert_host` / `remove_host`), while also
    /// scheduling graceful async worker & mux teardown when a Tokio runtime is active.
    pub fn invalidate_host(&self, host_id: &HostId, old_spec: Option<&HostSpec>) {
        if let Ok(mut guard) = self.host_epochs.lock() {
            let next = guard.get(host_id).copied().unwrap_or(0).saturating_add(1);
            guard.insert(host_id.clone(), next);
            if let Some(spec) = old_spec
                && &spec.id != host_id
            {
                let next_canon = guard.get(&spec.id).copied().unwrap_or(0).saturating_add(1);
                guard.insert(spec.id.clone(), next_canon);
            }
        }

        if let Some(spec) = old_spec {
            self.builder.unlink_control_sockets_sync(spec);
        }

        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            let pool = self.clone();
            let id_owned = host_id.clone();
            let spec_owned = old_spec.cloned();
            rt.spawn(async move {
                pool.close_host(&id_owned).await;
                if let Some(spec) = spec_owned {
                    if spec.id != id_owned {
                        pool.close_host(&spec.id).await;
                    }
                    pool.builder
                        .reset_control_socket(&spec, TransportChannel::Batch)
                        .await;
                }
            });
        }
    }

    /// Gracefully exits and unlinks a dead or half-open OpenSSH ControlMaster socket.
    pub async fn evict_control_master(&self, host: &HostSpec, channel: TransportChannel) {
        self.builder.reset_control_socket(host, channel).await;
    }

    async fn worker_slot(&self, host_id: &HostId) -> Arc<Mutex<Option<SftpWorker>>> {
        {
            let guard = self.workers.read().await;
            if let Some(slot) = guard.get(host_id) {
                return Arc::clone(slot);
            }
        }
        let mut guard = self.workers.write().await;
        Arc::clone(
            guard
                .entry(host_id.clone())
                .or_insert_with(|| Arc::new(Mutex::new(None))),
        )
    }

    async fn run_sftp_command(&self, host: &HostSpec, command: &str) -> RemoteResult<(String, String)> {
        let slot = self.worker_slot(&host.id).await;
        let mut guard = slot.lock().await;
        let expected_fp = host_worker_fingerprint(host);

        for attempt in 0..2 {
            let epoch = self.current_host_epoch(&host.id);
            let stale_worker = match guard.as_mut() {
                Some(worker) => {
                    !(worker.is_alive()
                        && worker.spawn_epoch == epoch
                        && worker.fingerprint == expected_fp)
                }
                None => false,
            };
            if stale_worker
                && let Some(old) = guard.take()
            {
                old.close().await;
            }

            if guard.is_none() {
                match SftpWorker::spawn(&self.builder, host, epoch).await {
                    Ok(spawned) => *guard = Some(spawned),
                    Err(_err) if attempt == 0 => {
                        self.builder
                            .reset_control_socket(host, TransportChannel::Batch)
                            .await;
                        continue;
                    }
                    Err(err) => return Err(err),
                }
            }

            let worker = guard.as_mut().expect("worker present");
            match worker.run_command(command, DEFAULT_SFTP_OP_TIMEOUT_MS).await {
                Ok(res) => return Ok(res),
                Err(err) if attempt == 0 => {
                    tracing::debug!(
                        host = %host.alias,
                        error = %err,
                        "reconnecting persistent sftp worker after transport error"
                    );
                    if let Some(old) = guard.take() {
                        old.close().await;
                    }
                    self.builder
                        .reset_control_socket(host, TransportChannel::Batch)
                        .await;
                }
                Err(err) => {
                    if let Some(old) = guard.take() {
                        old.close().await;
                    }
                    self.builder
                        .reset_control_socket(host, TransportChannel::Batch)
                        .await;
                    return Err(err);
                }
            }
        }

        Err(RemoteError::SftpProtocol(format!(
            "failed to execute sftp command on `{}`",
            host.alias
        )))
    }

    /// Lists entries in a remote directory using the persistent SFTP worker.
    pub async fn ls(&self, host: &HostSpec, remote_path: &str) -> RemoteResult<Vec<FileEntry>> {
        validate_sftp_path(remote_path)?;
        let sftp_path = normalize_sftp_path(remote_path, host.os);
        let cmd = format!("ls -la {}", quote_sftp_arg(&sftp_path));
        let (stdout, stderr) = self.run_sftp_command(host, &cmd).await?;
        let entries = parse_sftp_ls_output(&stdout, remote_path, host.os);
        if entries.is_empty()
            && !stderr.trim().is_empty()
            && (stdout.trim().is_empty() || sftp_stderr_is_fatal(&stderr))
        {
            return Err(RemoteError::SftpProtocol(stderr));
        }
        Ok(entries)
    }

    /// Reads raw bytes from a remote file via the persistent SFTP worker.
    pub async fn read_bytes(&self, host: &HostSpec, remote_path: &str) -> RemoteResult<Vec<u8>> {
        validate_sftp_path(remote_path)?;
        let sftp_path = normalize_sftp_path(remote_path, host.os);
        let tmp_file = TempFileGuard::new("get");
        let cmd = format!(
            "get {} {}",
            quote_sftp_arg(&sftp_path),
            quote_sftp_arg(&tmp_file.path_string())
        );

        let (_stdout, stderr) = self.run_sftp_command(host, &cmd).await?;
        if !tmp_file.path.exists() || sftp_stderr_is_fatal(&stderr) {
            return Err(RemoteError::SftpProtocol(if stderr.is_empty() {
                format!("failed to download remote file `{remote_path}`")
            } else {
                stderr
            }));
        }

        let bytes = tokio::fs::read(&tmp_file.path).await?;
        Ok(bytes)
    }

    /// Reads a UTF-8 text file from a remote host.
    pub async fn read_text(&self, host: &HostSpec, remote_path: &str) -> RemoteResult<String> {
        let bytes = self.read_bytes(host, remote_path).await?;
        Ok(String::from_utf8(bytes)?)
    }

    /// Writes raw bytes to a remote file via the persistent SFTP worker.
    pub async fn write_bytes(
        &self,
        host: &HostSpec,
        remote_path: &str,
        data: &[u8],
    ) -> RemoteResult<()> {
        validate_sftp_path(remote_path)?;
        let sftp_path = normalize_sftp_path(remote_path, host.os);
        let tmp_file = TempFileGuard::new("put");
        tokio::fs::write(&tmp_file.path, data).await?;

        let cmd = format!(
            "put {} {}",
            quote_sftp_arg(&tmp_file.path_string()),
            quote_sftp_arg(&sftp_path)
        );
        let (_stdout, stderr) = self.run_sftp_command(host, &cmd).await?;
        if sftp_stderr_is_fatal(&stderr) {
            return Err(RemoteError::SftpProtocol(stderr));
        }
        Ok(())
    }

    /// Writes UTF-8 text to a remote file via the persistent SFTP worker.
    pub async fn write_text(
        &self,
        host: &HostSpec,
        remote_path: &str,
        content: &str,
    ) -> RemoteResult<()> {
        self.write_bytes(host, remote_path, content.as_bytes()).await
    }

    /// Copies a local file to a remote host via the persistent SFTP worker.
    pub async fn copy_local_to_remote(
        &self,
        local_src: &Path,
        dst_host: &HostSpec,
        remote_dst: &str,
    ) -> RemoteResult<()> {
        validate_sftp_path(&local_src.to_string_lossy())?;
        validate_sftp_path(remote_dst)?;
        let sftp_dst = normalize_sftp_path(remote_dst, dst_host.os);
        let cmd = format!(
            "put {} {}",
            quote_sftp_arg(&local_src.to_string_lossy()),
            quote_sftp_arg(&sftp_dst)
        );
        let (_stdout, stderr) = self.run_sftp_command(dst_host, &cmd).await?;
        if sftp_stderr_is_fatal(&stderr) {
            return Err(RemoteError::SftpProtocol(stderr));
        }
        Ok(())
    }

    /// Copies a remote file to a local path via the persistent SFTP worker.
    ///
    /// Stages into a temporary file first and atomically renames into `local_dst` so failed
    /// downloads never silently preserve or truncate a pre-existing local file.
    pub async fn copy_remote_to_local(
        &self,
        src_host: &HostSpec,
        remote_src: &str,
        local_dst: &Path,
    ) -> RemoteResult<()> {
        validate_sftp_path(remote_src)?;
        validate_sftp_path(&local_dst.to_string_lossy())?;
        if let Some(parent) = local_dst.parent()
            && !parent.as_os_str().is_empty()
        {
            tokio::fs::create_dir_all(parent).await?;
        }
        let stage_file = TempFileGuard::new_near(local_dst, "dl");
        validate_sftp_path(&stage_file.path_string())?;

        let sftp_src = normalize_sftp_path(remote_src, src_host.os);
        let cmd = format!(
            "get {} {}",
            quote_sftp_arg(&sftp_src),
            quote_sftp_arg(&stage_file.path_string())
        );
        let (_stdout, stderr) = self.run_sftp_command(src_host, &cmd).await?;
        if !stage_file.path.exists() || sftp_stderr_is_fatal(&stderr) {
            return Err(RemoteError::SftpProtocol(if stderr.is_empty() {
                format!("failed to download remote file `{remote_src}`")
            } else {
                stderr
            }));
        }

        if tokio::fs::rename(&stage_file.path, local_dst).await.is_err() {
            tokio::fs::copy(&stage_file.path, local_dst).await?;
            let _ = tokio::fs::remove_file(&stage_file.path).await;
        }
        Ok(())
    }

    /// Copies a file between two remote locations (same host via remote `cp`/cmd, or
    /// cross-host streamed via local temporary staging file).
    pub async fn copy_remote_to_remote(
        &self,
        src_host: &HostSpec,
        remote_src: &str,
        dst_host: &HostSpec,
        remote_dst: &str,
    ) -> RemoteResult<()> {
        if src_host.id == dst_host.id {
            let cmd = if src_host.os == OsKind::Windows {
                let s = normalize_display_path(remote_src, OsKind::Windows)
                    .replace(['"', '\r', '\n', '\0'], "");
                let d = normalize_display_path(remote_dst, OsKind::Windows)
                    .replace(['"', '\r', '\n', '\0'], "");
                format!("cmd /c copy /Y \"{s}\" \"{d}\"")
            } else {
                format!(
                    "cp -r -- {} {}",
                    shell_quote_posix(remote_src),
                    shell_quote_posix(remote_dst)
                )
            };
            let res = self.exec(src_host, &cmd, None, None).await?;
            if res.exit_code != 0 {
                return Err(RemoteError::CommandFailed {
                    command: cmd,
                    exit_code: res.exit_code,
                    stderr: res.stderr,
                });
            }
            return Ok(());
        }

        let tmp_file = TempFileGuard::new("xcp");
        self.copy_remote_to_local(src_host, remote_src, &tmp_file.path)
            .await?;
        self.copy_local_to_remote(&tmp_file.path, dst_host, remote_dst)
            .await?;
        Ok(())
    }

    /// Executes a non-interactive command over the host's **batch** SSH ControlMaster socket,
    /// automatically evicting and retrying once if an existing ControlMaster socket is wedged or broken.
    pub async fn exec(
        &self,
        host: &HostSpec,
        command: &str,
        cwd: Option<&str>,
        timeout_ms: Option<u64>,
    ) -> RemoteResult<RemoteExecResult> {
        let effective_cmd =
            match cwd.and_then(|d| ControlMasterBuilder::format_remote_cd_prefix(host.os, d)) {
                Some(cd) => format!("{cd} && {command}"),
                None => command.to_owned(),
            };

        let timeout = timeout_ms.unwrap_or(DEFAULT_EXEC_TIMEOUT_MS);
        let total_budget = Duration::from_millis(timeout);
        let overall_started = Instant::now();
        let mut attempt = 0u8;

        loop {
            self.builder
                .ensure_ctl_dir(host, TransportChannel::Batch)?;
            let remaining = total_budget.saturating_sub(overall_started.elapsed());
            if remaining.is_zero() {
                self.builder
                    .reset_control_socket(host, TransportChannel::Batch)
                    .await;
                return Err(RemoteError::Timeout {
                    operation: format!("ssh exec on {}", host.alias),
                    timeout_ms: timeout,
                });
            }

            let args = self.builder.build_ssh_exec_args(host, &effective_cmd);
            let started = Instant::now();

            let output_fut = Command::new(&self.builder.config().ssh_binary)
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true)
                .output();

            match tokio::time::timeout(remaining, output_fut).await {
                Ok(Ok(output)) => {
                    let duration_ms = started.elapsed().as_millis() as u64;
                    let exit_code = output.status.code().unwrap_or(-1);
                    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
                    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();

                    if attempt == 0
                        && exit_code == 255
                        && ssh_stderr_indicates_mux_failure(&stderr)
                    {
                        attempt = 1;
                        tracing::debug!(
                            host = %host.alias,
                            stderr = %stderr,
                            "resetting stale batch ControlMaster socket and retrying ssh exec"
                        );
                        self.builder
                            .reset_control_socket(host, TransportChannel::Batch)
                            .await;
                        continue;
                    }

                    return Ok(RemoteExecResult {
                        exit_code,
                        stdout,
                        stderr,
                        duration_ms,
                    });
                }
                Ok(Err(io_err)) => return Err(RemoteError::Io(io_err)),
                Err(_) => {
                    self.builder
                        .reset_control_socket(host, TransportChannel::Batch)
                        .await;
                    return Err(RemoteError::Timeout {
                        operation: format!("ssh exec on {}", host.alias),
                        timeout_ms: timeout,
                    });
                }
            }
        }
    }

    /// Probes host reachability, measures RTT latency in milliseconds, detects remote OS,
    /// and resolves remote `$HOME` / `%USERPROFILE%` across POSIX shells (`sh`/`bash`/`zsh`/`fish`/`csh`)
    /// and Windows OpenSSH (`cmd.exe` & `PowerShell` DefaultShell).
    pub async fn probe_host(&self, host: &HostSpec) -> HostProbeResult {
        let posix_probe = "sh -c 'printf \"AEXUS_UNAME=%s\\nAEXUS_HOME=%s\\n\" \"$(uname -a 2>/dev/null || echo unknown)\" \"${HOME:-}\"; [ -r /etc/os-release ] && grep -E \"^(ID|PRETTY_NAME)=\" /etc/os-release 2>/dev/null || true'";
        let windows_probe = "cmd.exe /d /c \"echo AEXUS_OS=windows&echo AEXUS_HOME=%USERPROFILE%\"";
        let windows_ps_probe = "powershell -NoProfile -NonInteractive -Command \"Write-Output 'AEXUS_OS=windows'; Write-Output ('AEXUS_HOME=' + $env:USERPROFILE)\"";

        let first_cmd = if host.os == OsKind::Windows {
            windows_probe
        } else {
            posix_probe
        };

        let started = Instant::now();
        match self.exec(host, first_cmd, None, Some(PROBE_TIMEOUT_MS)).await {
            Ok(res) if res.exit_code == 0 => {
                let latency_ms = started.elapsed().as_millis() as u64;
                let (os_detected, mut remote_home) = parse_probe_output(&res.stdout);
                if host.os == OsKind::Windows
                    && remote_home.is_none()
                    && let Ok(ps_res) = self
                        .exec(host, windows_ps_probe, None, Some(PROBE_TIMEOUT_MS))
                        .await
                    && ps_res.exit_code == 0
                {
                    let (_, ps_home) = parse_probe_output(&ps_res.stdout);
                    remote_home = ps_home;
                }
                HostProbeResult {
                    host: host.id.clone(),
                    reachable: true,
                    latency_ms: Some(latency_ms),
                    os_detected: os_detected
                        .or_else(|| (host.os != OsKind::Unknown).then_some(host.os)),
                    remote_home,
                    error: None,
                }
            }
            Ok(res) if host.os == OsKind::Windows => {
                let retry_started = Instant::now();
                match self
                    .exec(host, windows_ps_probe, None, Some(PROBE_TIMEOUT_MS))
                    .await
                {
                    Ok(ps_res) if ps_res.exit_code == 0 => {
                        let latency_ms = retry_started.elapsed().as_millis() as u64;
                        let (os_detected, remote_home) = parse_probe_output(&ps_res.stdout);
                        HostProbeResult {
                            host: host.id.clone(),
                            reachable: true,
                            latency_ms: Some(latency_ms),
                            os_detected: os_detected.or(Some(OsKind::Windows)),
                            remote_home,
                            error: None,
                        }
                    }
                    _ => unreachable_probe(host, res.exit_code, &res.stderr),
                }
            }
            Ok(res) if host.os == OsKind::Unknown => {
                let retry_started = Instant::now();
                match self
                    .exec(host, windows_probe, None, Some(PROBE_TIMEOUT_MS))
                    .await
                {
                    Ok(win_res) if win_res.exit_code == 0 => {
                        let latency_ms = retry_started.elapsed().as_millis() as u64;
                        let (os_detected, mut remote_home) = parse_probe_output(&win_res.stdout);
                        if remote_home.is_none()
                            && let Ok(ps_res) = self
                                .exec(host, windows_ps_probe, None, Some(PROBE_TIMEOUT_MS))
                                .await
                            && ps_res.exit_code == 0
                        {
                            let (_, ps_home) = parse_probe_output(&ps_res.stdout);
                            remote_home = ps_home;
                        }
                        HostProbeResult {
                            host: host.id.clone(),
                            reachable: true,
                            latency_ms: Some(latency_ms),
                            os_detected: os_detected.or(Some(OsKind::Windows)),
                            remote_home,
                            error: None,
                        }
                    }
                    _ => unreachable_probe(host, res.exit_code, &res.stderr),
                }
            }
            Ok(res) => unreachable_probe(host, res.exit_code, &res.stderr),
            Err(err) => HostProbeResult {
                host: host.id.clone(),
                reachable: false,
                latency_ms: None,
                os_detected: None,
                remote_home: None,
                error: Some(err.to_string()),
            },
        }
    }

    /// Closes the persistent SFTP worker for a single host.
    pub async fn close_host(&self, host_id: &HostId) {
        let slot = {
            let mut guard = self.workers.write().await;
            guard.remove(host_id)
        };
        if let Some(slot) = slot {
            let mut worker_guard = slot.lock().await;
            if let Some(worker) = worker_guard.take() {
                worker.close().await;
            }
        }
    }

    /// Closes all persistent SFTP workers in the pool.
    pub async fn close_all(&self) {
        let slots: Vec<Arc<Mutex<Option<SftpWorker>>>> = {
            let mut guard = self.workers.write().await;
            guard.drain().map(|(_, v)| v).collect()
        };
        for slot in slots {
            let mut worker_guard = slot.lock().await;
            if let Some(worker) = worker_guard.take() {
                worker.close().await;
            }
        }
    }
}

fn unreachable_probe(host: &HostSpec, exit_code: i32, stderr: &str) -> HostProbeResult {
    HostProbeResult {
        host: host.id.clone(),
        reachable: false,
        latency_ms: None,
        os_detected: None,
        remote_home: None,
        error: Some(if stderr.trim().is_empty() {
            format!("probe exited with status {exit_code}")
        } else {
            stderr.trim().to_owned()
        }),
    }
}

fn ssh_stderr_indicates_mux_failure(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("mux_client")
        || lower.contains("controlsocket")
        || lower.contains("control socket")
        || lower.contains("master running")
        || lower.contains("master failed")
        || lower.contains("broken pipe")
        || lower.contains("connection reset")
        || lower.contains("connection closed")
}

fn sftp_stderr_is_fatal(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("no such file")
        || lower.contains("not found")
        || lower.contains("permission denied")
        || lower.contains("failure")
        || lower.contains("couldn't")
        || lower.contains("can't ")
        || lower.contains("cannot ")
        || lower.contains("not a directory")
        || lower.contains("is a directory")
        || lower.contains("bad message")
        || lower.contains("read-only file system")
        || lower.contains("no space left")
        || lower.contains("broken pipe")
        || lower.contains("connection reset")
        || lower.contains("connection closed")
}

struct TempFileGuard {
    path: PathBuf,
}

impl TempFileGuard {
    fn new(tag: &str) -> Self {
        let filename = format!("aexus-sftp-{tag}-{}.tmp", Uuid::new_v4());
        Self {
            path: std::env::temp_dir().join(filename),
        }
    }

    fn new_near(target: &Path, tag: &str) -> Self {
        let filename = format!(".aexus-sftp-{tag}-{}.tmp", Uuid::new_v4());
        if let Some(parent) = target.parent()
            && !parent.as_os_str().is_empty()
            && parent.is_dir()
        {
            return Self {
                path: parent.join(filename),
            };
        }
        Self::new(tag)
    }

    fn path_string(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}
