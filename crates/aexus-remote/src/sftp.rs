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

const DEFAULT_EXEC_TIMEOUT_MS: u64 = 30_000;
const DEFAULT_SFTP_OP_TIMEOUT_MS: u64 = 30_000;
const PROBE_TIMEOUT_MS: u64 = 10_000;

/// Returns `true` if `path` looks like a Windows drive-qualified path (`C:/...`, `C:\...`, `/C:/...`).
pub fn is_windows_drive_path(path: &str) -> bool {
    let b = path.as_bytes();
    (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
        || (b.len() >= 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':')
}

/// Normalizes a remote path for OpenSSH SFTP commands.
///
/// - Converts `\` to `/`.
/// - Windows drive paths like `C:/Users/dev` become `/C:/Users/dev` (canonical for Windows OpenSSH SFTP).
/// - Collapses repeated slashes while preserving leading `/`.
pub fn normalize_sftp_path(path: &str, os: OsKind) -> String {
    let replaced = path.trim().replace('\\', "/");
    if replaced.is_empty() {
        return if os == OsKind::Windows {
            "/".to_owned()
        } else {
            ".".to_owned()
        };
    }

    let bytes = replaced.as_bytes();
    let with_leading = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        format!("/{replaced}")
    } else {
        replaced
    };

    collapse_slashes(&with_leading)
}

/// Normalizes a remote path for display / `FileEntry.path` / `ResourceId.path`.
///
/// - On Windows (or drive paths), converts `/C:/Users/dev` -> `C:/Users/dev`.
/// - On POSIX, keeps `/home/user/dev`.
pub fn normalize_display_path(path: &str, os: OsKind) -> String {
    let replaced = collapse_slashes(&path.trim().replace('\\', "/"));
    if os == OsKind::Windows || is_windows_drive_path(&replaced) {
        let bytes = replaced.as_bytes();
        if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':'
        {
            return replaced[1..].to_owned();
        }
    }
    replaced
}

/// Joins a remote directory path and child filename cleanly for POSIX or Windows OpenSSH.
pub fn join_remote_path(base: &str, name: &str, os: OsKind) -> String {
    let clean_base = normalize_display_path(base, os);
    let clean_name = name.trim_matches('/').trim_matches('\\');
    if clean_base.is_empty() || clean_base == "." {
        return clean_name.to_owned();
    }
    if clean_base.ends_with('/') {
        format!("{clean_base}{clean_name}")
    } else {
        format!("{clean_base}/{clean_name}")
    }
}

fn collapse_slashes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_slash = false;
    for ch in input.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
            }
            prev_slash = true;
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    if out.len() > 1 && out.ends_with('/') {
        let bytes = out.as_bytes();
        let is_drive_root = (bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
            || (bytes.len() == 4
                && bytes[0] == b'/'
                && bytes[1].is_ascii_alphabetic()
                && bytes[2] == b':');
        if !is_drive_root {
            out.pop();
        }
    }
    out
}

/// Quotes a path argument for OpenSSH `sftp` batch commands (`"..."` escaping `"` and `\`).
pub fn quote_sftp_arg(arg: &str) -> String {
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    for ch in arg.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

/// Parses OpenSSH `sftp` `ls -la` output lines into [`FileEntry`] items.
///
/// Handles POSIX and Windows OpenSSH `sftp` listings, symlinks (`name -> target`),
/// and filenames containing spaces. Skips `.` and `..` entries.
pub fn parse_sftp_ls_output(output: &str, base_dir: &str, os: OsKind) -> Vec<FileEntry> {
    let mut entries = Vec::new();

    for raw_line in output.lines() {
        let line = raw_line.trim_end();
        if line.is_empty()
            || line.starts_with("sftp>")
            || line.starts_with("total ")
            || line.starts_with("SFTP protocol version")
        {
            continue;
        }

        let Some(entry) = parse_ls_line(line, base_dir, os) else {
            continue;
        };
        if entry.name == "." || entry.name == ".." {
            continue;
        }
        entries.push(entry);
    }

    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
    entries
}

fn parse_ls_line(line: &str, base_dir: &str, os: OsKind) -> Option<FileEntry> {
    // Standard OpenSSH sftp `ls -la` format:
    // drwxr-xr-x    4 ubuntu   ubuntu       4096 Nov 29 10:00 my folder
    // -rw-r--r--    1 0        0             512 Jan  5  2025 Cargo.toml
    // lrwxrwxrwx    1 root     root           11 Nov 29 10:00 link -> target
    let first_char = line.chars().next()?;
    if !matches!(first_char, '-' | 'd' | 'l' | 'b' | 'c' | 'p' | 's') {
        return None;
    }
    let is_dir = first_char == 'd';
    let is_symlink = first_char == 'l';

    // Split into 8 whitespace-delimited columns + remainder as filename:
    // 0: perms, 1: links, 2: owner, 3: group, 4: size, 5: month, 6: day, 7: time_or_year, 8+: name
    let mut cols: Vec<(usize, usize)> = Vec::with_capacity(9);
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && cols.len() < 8 {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if start < i {
            cols.push((start, i));
        }
    }
    if cols.len() < 8 {
        return None;
    }

    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }

    let size = line[cols[4].0..cols[4].1].parse::<u64>().unwrap_or(0);
    let raw_name = &line[i..];
    let name = if is_symlink {
        raw_name
            .split_once(" -> ")
            .map(|(n, _)| n)
            .unwrap_or(raw_name)
            .to_owned()
    } else {
        raw_name.to_owned()
    };

    if name.is_empty() {
        return None;
    }

    Some(FileEntry {
        path: join_remote_path(base_dir, &name, os),
        name,
        is_dir,
        size,
        modified_ms: None,
        git_status: None,
    })
}

/// Parses the output of our single-roundtrip SSH probe into `(Option<OsKind>, Option<String>)`.
pub fn parse_probe_output(stdout: &str) -> (Option<OsKind>, Option<String>) {
    let mut uname_line = String::new();
    let mut os_release_hints = String::new();
    let mut explicit_os: Option<OsKind> = None;
    let mut remote_home: Option<String> = None;

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if let Some(val) = line.strip_prefix("AEXUS_OS=") {
            let detected = OsKind::detect_from_hint(val);
            if detected != OsKind::Unknown {
                explicit_os = Some(detected);
            }
        } else if let Some(val) = line.strip_prefix("AEXUS_UNAME=") {
            uname_line = val.to_owned();
        } else if let Some(val) = line.strip_prefix("AEXUS_HOME=") {
            let trimmed = val.trim();
            if !trimmed.is_empty() && trimmed != "%USERPROFILE%" {
                remote_home = Some(trimmed.replace('\\', "/"));
            }
        } else if line.starts_with("ID=") || line.starts_with("PRETTY_NAME=") {
            os_release_hints.push(' ');
            os_release_hints.push_str(line);
        }
    }

    let os_detected = explicit_os.or_else(|| {
        let combined = format!("{os_release_hints} {uname_line}");
        let detected = OsKind::detect_from_hint(&combined);
        if detected != OsKind::Unknown {
            Some(detected)
        } else {
            None
        }
    });

    (os_detected, remote_home)
}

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

    /// Sends a single SFTP command prefixed with `-` (so errors do not abort the persistent session)
    /// followed by `version` as a deterministic end-of-command fence.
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
        let sftp_path = normalize_sftp_path(remote_path, host.os);
        let tmp_file = TempFileGuard::new("get");
        let cmd = format!(
            "get {} {}",
            quote_sftp_arg(&sftp_path),
            quote_sftp_arg(&tmp_file.path_string())
        );

        let (_stdout, stderr) = self.run_sftp_command(host, &cmd).await?;
        if !tmp_file.path.exists() {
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

    /// Copies a file between two remote locations (same host via remote `cp`/PowerShell, or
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

        // Cross-host copy via local temp file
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

        let effective_cmd = match cwd.map(str::trim).filter(|c| !c.is_empty()) {
            Some(dir) if host.os == OsKind::Windows => {
                let win_dir = normalize_display_path(dir, OsKind::Windows);
                format!("cd /d \"{}\" && {}", win_dir.replace('"', ""), command)
            }
            Some(dir) => format!("cd {} && {}", shell_quote_posix(dir), command),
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
                    os_detected: os_detected.or_else(|| {
                        (host.os != OsKind::Unknown).then_some(host.os)
                    }),
                    remote_home,
                    error: None,
                }
            }
            Ok(res) if host.os == OsKind::Unknown => {
                // Retry with Windows OpenSSH probe if POSIX printf failed on a Windows host.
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
                    _ => HostProbeResult {
                        host: host.id.clone(),
                        reachable: false,
                        latency_ms: None,
                        os_detected: None,
                        remote_home: None,
                        error: Some(if res.stderr.trim().is_empty() {
                            format!("probe exited with status {}", res.exit_code)
                        } else {
                            res.stderr.trim().to_owned()
                        }),
                    },
                }
            }
            Ok(res) => HostProbeResult {
                host: host.id.clone(),
                reachable: false,
                latency_ms: None,
                os_detected: None,
                remote_home: None,
                error: Some(if res.stderr.trim().is_empty() {
                    format!("probe exited with status {}", res.exit_code)
                } else {
                    res.stderr.trim().to_owned()
                }),
            },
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

fn sftp_stderr_is_fatal(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("no such file")
        || lower.contains("permission denied")
        || lower.contains("failure")
        || lower.contains("couldn't")
        || lower.contains("cannot ")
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
