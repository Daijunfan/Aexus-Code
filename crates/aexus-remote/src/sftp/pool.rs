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

/// Persistent `sftp -b -` child process pipeline for a single remote host.
struct SftpWorker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    stderr_buf: Arc<StdMutex<Vec<String>>>,
}

impl SftpWorker {
    async fn spawn(builder: &ControlMasterBuilder, host: &HostSpec) -> RemoteResult<Self> {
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
            let mut line = String::new();
            let mut saw_version_echo = false;

            loop {
                line.clear();
                let n = self.stdout.read_line(&mut line).await?;
                if n == 0 {
                    return Err(RemoteError::SftpProtocol(
                        "persistent sftp process exited unexpectedly".to_owned(),
                    ));
                }
                let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                if trimmed == "sftp> version" {
                    saw_version_echo = true;
                    continue;
                }
                if saw_version_echo && trimmed.starts_with("SFTP protocol version") {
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
        }
    }

    pub fn builder(&self) -> &ControlMasterBuilder {
        &self.builder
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

        for attempt in 0..2 {
            let needs_spawn = match guard.as_mut() {
                Some(worker) => !worker.is_alive(),
                None => true,
            };
            if needs_spawn {
                *guard = Some(SftpWorker::spawn(&self.builder, host).await?);
            }

            let worker = guard.as_mut().expect("worker just spawned");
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
                }
                Err(err) => {
                    if let Some(old) = guard.take() {
                        old.close().await;
                    }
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
        if stdout.trim().is_empty() && !stderr.trim().is_empty() {
            return Err(RemoteError::SftpProtocol(stderr));
        }
        Ok(parse_sftp_ls_output(&stdout, remote_path, host.os))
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
    pub async fn copy_remote_to_local(
        &self,
        src_host: &HostSpec,
        remote_src: &str,
        local_dst: &Path,
    ) -> RemoteResult<()> {
        validate_sftp_path(remote_src)?;
        validate_sftp_path(&local_dst.to_string_lossy())?;
        if let Some(parent) = local_dst.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let sftp_src = normalize_sftp_path(remote_src, src_host.os);
        let cmd = format!(
            "get {} {}",
            quote_sftp_arg(&sftp_src),
            quote_sftp_arg(&local_dst.to_string_lossy())
        );
        let (_stdout, stderr) = self.run_sftp_command(src_host, &cmd).await?;
        if !local_dst.exists() && !stderr.is_empty() {
            return Err(RemoteError::SftpProtocol(stderr));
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
                let s = normalize_display_path(remote_src, OsKind::Windows);
                let d = normalize_display_path(remote_dst, OsKind::Windows);
                format!(
                    "cmd /c copy /Y \"{}\" \"{}\"",
                    s.replace('"', ""),
                    d.replace('"', "")
                )
            } else {
                format!(
                    "cp -r {} {}",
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

    /// Executes a non-interactive command over the host's **batch** SSH ControlMaster socket.
    pub async fn exec(
        &self,
        host: &HostSpec,
        command: &str,
        cwd: Option<&str>,
        timeout_ms: Option<u64>,
    ) -> RemoteResult<RemoteExecResult> {
        self.builder
            .ensure_ctl_dir(host, TransportChannel::Batch)?;

        let effective_cmd = match cwd.and_then(|d| ControlMasterBuilder::format_remote_cd_prefix(host.os, d)) {
            Some(cd) => format!("{cd} && {command}"),
            None => command.to_owned(),
        };

        let args = self.builder.build_ssh_exec_args(host, &effective_cmd);
        let timeout = timeout_ms.unwrap_or(DEFAULT_EXEC_TIMEOUT_MS);
        let started = Instant::now();

        let output_fut = Command::new(&self.builder.config().ssh_binary)
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .output();

        let output = tokio::time::timeout(Duration::from_millis(timeout), output_fut)
            .await
            .map_err(|_| RemoteError::Timeout {
                operation: format!("ssh exec on {}", host.alias),
                timeout_ms: timeout,
            })??;

        let duration_ms = started.elapsed().as_millis() as u64;
        Ok(RemoteExecResult {
            exit_code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            duration_ms,
        })
    }

    /// Probes host reachability, measures RTT latency in milliseconds, detects remote OS,
    /// and resolves remote `$HOME` / `%USERPROFILE%`.
    pub async fn probe_host(&self, host: &HostSpec) -> HostProbeResult {
        let posix_probe = "printf 'AEXUS_UNAME=%s\\nAEXUS_HOME=%s\\n' \"$(uname -a 2>/dev/null || echo unknown)\" \"${HOME:-}\"; [ -r /etc/os-release ] && grep -E '^(ID|PRETTY_NAME)=' /etc/os-release 2>/dev/null || true";
        let windows_probe = "cmd /c \"echo AEXUS_OS=windows& echo AEXUS_HOME=%USERPROFILE%\"";

        let first_cmd = if host.os == OsKind::Windows {
            windows_probe
        } else {
            posix_probe
        };

        let started = Instant::now();
        match self.exec(host, first_cmd, None, Some(PROBE_TIMEOUT_MS)).await {
            Ok(res) if res.exit_code == 0 => {
                let latency_ms = started.elapsed().as_millis() as u64;
                let (os_detected, remote_home) = parse_probe_output(&res.stdout);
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
            Ok(res) if host.os == OsKind::Unknown => {
                let retry_started = Instant::now();
                match self
                    .exec(host, windows_probe, None, Some(PROBE_TIMEOUT_MS))
                    .await
                {
                    Ok(win_res) if win_res.exit_code == 0 => {
                        let latency_ms = retry_started.elapsed().as_millis() as u64;
                        let (os_detected, remote_home) = parse_probe_output(&win_res.stdout);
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

fn sftp_stderr_is_fatal(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("no such file")
        || lower.contains("permission denied")
        || lower.contains("failure")
        || lower.contains("couldn't")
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

    fn path_string(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}
