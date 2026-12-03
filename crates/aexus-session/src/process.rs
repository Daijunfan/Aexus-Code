use std::collections::HashMap;
use std::io;
use std::sync::{Arc, RwLock as StdRwLock};
use std::time::{Duration, Instant};

use aexus_contract::{HostId, HostSpec};
use tokio::process::{Child, Command};

/// Instance-scoped SSH `HostSpec` registry shared by a `SessionManager` and its `NativeCliRuntime`.
///
/// Eliminates process-global state so isolated runtimes and tests never leak host specs across instances.
pub type HostSpecMap = Arc<StdRwLock<HashMap<HostId, HostSpec>>>;

/// Creates an empty instance-scoped `HostSpecMap`.
pub fn new_host_spec_map() -> HostSpecMap {
    Arc::new(StdRwLock::new(HashMap::new()))
}

/// Inserts or updates a `HostSpec` in an instance-scoped `HostSpecMap`.
pub fn insert_host_spec(specs: &HostSpecMap, spec: HostSpec) {
    if let Ok(mut guard) = specs.write() {
        guard.insert(spec.id.clone(), spec);
    }
}

/// Removes a `HostSpec` from an instance-scoped `HostSpecMap`.
pub fn remove_host_spec_from(specs: &HostSpecMap, host_id: &HostId) {
    if let Ok(mut guard) = specs.write() {
        guard.remove(host_id);
    }
}

/// Looks up a `HostSpec` by exact `HostId`, or case-insensitively by alias, hostname, or display name.
pub fn lookup_host_spec(specs: &HostSpecMap, host: &HostId) -> Option<HostSpec> {
    let guard = specs.read().ok()?;
    let query = host.as_str().trim();
    guard.get(host).cloned().or_else(|| {
        guard
            .values()
            .find(|s| {
                s.alias.eq_ignore_ascii_case(query)
                    || s.hostname == query
                    || s.name.eq_ignore_ascii_case(query)
            })
            .cloned()
    })
}

/// Encodes a PowerShell script as UTF-16LE Base64 suitable for `powershell -EncodedCommand`.
pub fn encode_powershell_utf16le_base64(script: &str) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn apply_ssh_host_spec_target(cmd: &mut Command, host: &HostId, spec: Option<&HostSpec>) -> String {
    let Some(spec) = spec else {
        return host.as_str().to_owned();
    };
    if spec.port != 22 && spec.port > 0 {
        cmd.args(["-p", &spec.port.to_string()]);
    }
    if let Some(identity) = spec
        .identity_file
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        let expanded = expand_local_tilde(identity);
        cmd.args(["-i", &expanded]);
    }
    if let Some(jump) = spec.proxy_jump.as_deref().filter(|s| !s.trim().is_empty()) {
        cmd.args(["-J", jump.trim()]);
    }
    let host_part = if !spec.hostname.trim().is_empty() {
        spec.hostname.trim()
    } else if !spec.alias.trim().is_empty() {
        spec.alias.trim()
    } else {
        host.as_str()
    };
    if let Some(user) = spec.user.as_deref().filter(|u| !u.trim().is_empty()) {
        format!("{}@{}", user.trim(), host_part)
    } else {
        host_part.to_owned()
    }
}

#[cfg(unix)]
fn ssh_control_path_option() -> &'static str {
    static CTL_OPT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    CTL_OPT.get_or_init(|| {
        if let Some(home) = dirs::home_dir() {
            let ctl_dir = home.join(".aexus-code").join("ssh-ctl");
            let prefix = ctl_dir.to_string_lossy();
            // Unix domain socket sun_path limit is 104 bytes on macOS; `%C` expands to 40 chars.
            if prefix.len() <= 56 && std::fs::create_dir_all(&ctl_dir).is_ok() {
                use std::os::unix::fs::PermissionsExt as _;
                let _ = std::fs::set_permissions(&ctl_dir, std::fs::Permissions::from_mode(0o700));
                return format!("ControlPath={prefix}/s-%C");
            }
        }
        "ControlPath=/tmp/aexus-s-%C".to_owned()
    })
}

/// Builds a non-interactive multiplexed `ssh` command targeting `host` using an optional `HostSpec`.
pub fn build_ssh_exec_command_with_spec(
    host: &HostId,
    spec: Option<&HostSpec>,
    remote_command: &str,
    connect_timeout_secs: u64,
) -> Command {
    let mut cmd = Command::new("ssh");
    cmd.args([
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        &format!("ConnectTimeout={connect_timeout_secs}"),
    ]);
    #[cfg(unix)]
    {
        // Reuse an authenticated SSH ControlMaster socket in a private 0700 directory.
        cmd.args([
            "-o",
            "ControlMaster=auto",
            "-o",
            ssh_control_path_option(),
            "-o",
            "ControlPersist=90s",
        ]);
    }

    let target = apply_ssh_host_spec_target(&mut cmd, host, spec);
    cmd.args(["--", &target, remote_command]);
    cmd
}

/// Compatibility helper for building a non-interactive `ssh` command without an explicit `HostSpec`
/// (relies on `~/.ssh/config` for `host`).
pub fn build_ssh_exec_command(
    host: &HostId,
    remote_command: &str,
    connect_timeout_secs: u64,
) -> Command {
    build_ssh_exec_command_with_spec(host, None, remote_command, connect_timeout_secs)
}

/// Builds a non-interactive SSH local port-forwarding command (`127.0.0.1:local_port -> 127.0.0.1:remote_port`).
pub(crate) fn build_ssh_local_forward_command(
    host: &HostId,
    spec: Option<&HostSpec>,
    local_port: u16,
    remote_port: u16,
) -> Command {
    let mut cmd = Command::new("ssh");
    cmd.args([
        "-N",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ConnectTimeout=10",
        "-L",
        &format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}"),
    ]);
    #[cfg(unix)]
    {
        cmd.args([
            "-o",
            "ControlMaster=auto",
            "-o",
            ssh_control_path_option(),
            "-o",
            "ControlPersist=90s",
        ]);
    }
    let target = apply_ssh_host_spec_target(&mut cmd, host, spec);
    cmd.args(["--", &target]);
    cmd
}

fn expand_local_tilde(path: &str) -> String {
    let trimmed = path.trim();
    if let Some(sub) = trimmed.strip_prefix("~/")
        && let Some(home) = dirs::home_dir()
    {
        return home.join(sub).to_string_lossy().into_owned();
    }
    trimmed.to_owned()
}

/// Default grace period between `SIGTERM` and `SIGKILL` when terminating a process group.
pub const DEFAULT_KILL_GRACE: Duration = Duration::from_millis(400);

/// Handle to a child process spawned in its own OS process group.
pub struct ProcessGroupHandle {
    pub child: Child,
    pub pid: u32,
    pub pgid: u32,
}

impl ProcessGroupHandle {
    /// Sends a soft interrupt (`SIGINT` to `-pgid` on Unix).
    pub fn soft_interrupt(&self) -> io::Result<()> {
        soft_interrupt_pg(self.pgid)
    }

    /// Sends `SIGTERM` to the immediate child PID only (without killing child subshells).
    pub fn soft_interrupt_pid(&self) -> io::Result<()> {
        soft_interrupt_pid(self.pid)
    }

    /// Terminates the entire process group (`SIGTERM` -> grace -> `SIGKILL`) and reaps the child.
    pub async fn kill_group(&mut self, grace: Duration) -> io::Result<()> {
        #[cfg(unix)]
        {
            if let Ok(pgid_i32) = libc::pid_t::try_from(self.pgid)
                && pgid_i32 > 1
            {
                let neg_pgid = -pgid_i32;
                // SAFETY: `pgid_i32 > 1`, so `neg_pgid < -1` (never `-1` broadcast).
                let rc = unsafe { libc::kill(neg_pgid, libc::SIGTERM) };
                if rc != 0 {
                    let err = io::Error::last_os_error();
                    if err.raw_os_error() == Some(libc::EPERM) {
                        let _ = self.child.start_kill();
                    } else if err.raw_os_error() != Some(libc::ESRCH) {
                        return Err(err);
                    }
                }

                let deadline = Instant::now() + grace;
                while Instant::now() < deadline {
                    if let Ok(Some(_)) = self.child.try_wait() {
                        // Leader exited; sweep any lingering subprocesses in `-pgid` with SIGKILL.
                        unsafe {
                            libc::kill(neg_pgid, libc::SIGKILL);
                        }
                        return Ok(());
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }

                // Grace elapsed: escalate to SIGKILL on `-pgid` and reap.
                unsafe {
                    libc::kill(neg_pgid, libc::SIGKILL);
                }
            }
            let _ = self.child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(200), self.child.wait()).await;
            Ok(())
        }
        #[cfg(not(unix))]
        {
            let res = kill_process_group(self.pgid, grace).await;
            let _ = self.child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(200), self.child.wait()).await;
            res
        }
    }
}

impl Drop for ProcessGroupHandle {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            if matches!(self.child.try_wait(), Ok(None)) {
                if let Ok(pgid_i32) = libc::pid_t::try_from(self.pgid)
                    && pgid_i32 > 1
                {
                    // SAFETY: `pgid_i32 > 1` guarantees `-pgid_i32 < -1`.
                    unsafe {
                        let rc = libc::kill(-pgid_i32, libc::SIGKILL);
                        if rc != 0
                            && io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
                            && let Ok(pid_i32) = libc::pid_t::try_from(self.pid)
                            && pid_i32 > 1
                        {
                            libc::kill(pid_i32, libc::SIGKILL);
                        }
                    }
                }
                let _ = self.child.start_kill();
            }
        }
        #[cfg(not(unix))]
        {
            let _ = self.child.start_kill();
        }
    }
}

/// Spawns `cmd` in its own process group so child subprocesses never leak on kill.
///
/// - Unix: calls `setpgid(0, 0)` in `pre_exec`, making the child the process group leader (`pgid == pid`).
/// - Windows: sets `CREATE_NEW_PROCESS_GROUP` (`0x0000_0200`).
pub fn spawn_in_process_group(cmd: &mut Command) -> io::Result<ProcessGroupHandle> {
    cmd.kill_on_drop(true);

    #[cfg(unix)]
    {
        // SAFETY: `libc::setpgid(0, 0)` is async-signal-safe and called between fork and exec.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setpgid(0, 0) != 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    #[cfg(windows)]
    {
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW);
    }

    let child = cmd.spawn()?;
    let pid = child.id().unwrap_or(0);
    Ok(ProcessGroupHandle {
        child,
        pid,
        pgid: pid,
    })
}

/// Sends a soft interrupt to the process group (`SIGINT` on Unix, ctrl-break fallback on Windows).
pub fn soft_interrupt_pg(pgid: u32) -> io::Result<()> {
    if pgid <= 1 {
        return Ok(());
    }
    #[cfg(unix)]
    {
        let Ok(pgid_i32) = libc::pid_t::try_from(pgid) else {
            return Ok(());
        };
        // SAFETY: `pgid_i32 > 1` prevents `libc::kill(-1, ...)` broadcast.
        let rc = unsafe {
            let r = libc::kill(-pgid_i32, libc::SIGINT);
            if r != 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) {
                libc::kill(pgid_i32, libc::SIGINT)
            } else {
                r
            }
        };
        if rc == 0 {
            Ok(())
        } else {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ESRCH) {
                Ok(())
            } else {
                Err(err)
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pgid;
        Ok(())
    }
}

/// Sends `SIGTERM` to an immediate PID only (used for Claude Code `interruptTurn` so detached subshells survive).
pub fn soft_interrupt_pid(pid: u32) -> io::Result<()> {
    if pid <= 1 {
        return Ok(());
    }
    #[cfg(unix)]
    {
        let Ok(pid_i32) = libc::pid_t::try_from(pid) else {
            return Ok(());
        };
        // SAFETY: `pid_i32 > 1` targets a single non-init process.
        let rc = unsafe { libc::kill(pid_i32, libc::SIGTERM) };
        if rc == 0 {
            Ok(())
        } else {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ESRCH) {
                Ok(())
            } else {
                Err(err)
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        Ok(())
    }
}

/// Terminates an entire process group:
/// - Unix: `SIGTERM` to `-pgid` -> wait up to `grace` (default 400ms) -> `SIGKILL` to `-pgid`.
/// - Windows: `taskkill /PID <pgid> /T /F` fallback.
pub async fn kill_process_group(pgid: u32, grace: Duration) -> io::Result<()> {
    if pgid <= 1 {
        return Ok(());
    }

    #[cfg(unix)]
    {
        let Ok(pos_pid) = libc::pid_t::try_from(pgid) else {
            return Ok(());
        };
        let neg_pgid = -pos_pid;
        // SAFETY: sending SIGTERM to process group `-pgid` (falling back to `pos_pid` if EPERM in a sandbox).
        let (target, rc) = unsafe {
            let rc = libc::kill(neg_pgid, libc::SIGTERM);
            if rc != 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) {
                (pos_pid, libc::kill(pos_pid, libc::SIGTERM))
            } else {
                (neg_pgid, rc)
            }
        };
        if rc != 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ESRCH) {
                return Ok(());
            }
            return Err(err);
        }

        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            // SAFETY: signal 0 probes whether any process remains in the group/pid.
            let alive = unsafe { libc::kill(target, 0) };
            if alive != 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() == Some(libc::ESRCH) {
                    return Ok(());
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        // SAFETY: grace elapsed; escalate to SIGKILL.
        let rc = unsafe { libc::kill(target, libc::SIGKILL) };
        if rc != 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::ESRCH) {
                return Err(err);
            }
        }
        Ok(())
    }

    #[cfg(windows)]
    {
        let _ = grace;
        let _ = Command::new("taskkill")
            .args(["/PID", &pgid.to_string(), "/T", "/F"])
            .status()
            .await;
        Ok(())
    }
}

/// POSIX single-quote shell escaping for remote SSH command composition.
pub fn shell_quote(arg: &str) -> String {
    if !arg.is_empty()
        && arg.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'/' | b'.' | b'_' | b'-' | b':' | b'=' | b'@' | b'+')
        })
    {
        return arg.to_owned();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('\'');
    for ch in arg.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// Builds a `tokio::process::Command` that runs either locally (with augmented PATH,
/// configured HTTP proxy + loopback bypass, and `CLAUDECODE` env isolation) or over `ssh`
/// when `host != "local"` (resolving optional instance-scoped `HostSpec` port/user/identity/jump).
pub fn build_host_command_with_spec(
    host: &HostId,
    spec: Option<&HostSpec>,
    cwd: &str,
    program: &str,
    args: &[String],
    env_vars: &[(String, String)],
    augmented_path: Option<&str>,
) -> Command {
    if host.is_local() {
        let mut cmd = Command::new(program);
        cmd.args(args);
        if !cwd.is_empty() {
            cmd.current_dir(cwd);
        }
        // Prevent nested Claude Code guard failure if parent shell exported CLAUDECODE=1
        cmd.env_remove("CLAUDECODE");
        if let Some(path) = augmented_path {
            cmd.env("PATH", path);
        }
        for (pk, pv) in crate::discovery::subprocess_proxy_env() {
            cmd.env(pk, pv);
        }
        for (k, v) in env_vars {
            cmd.env(k, v);
        }
        return cmd;
    }

    // Remote host execution via SSH (expand leading `~` via `$HOME` instead of single-quoting it)
    let mut remote_parts = Vec::new();
    let trimmed_cwd = cwd.trim();
    if trimmed_cwd == "~" {
        remote_parts.push("cd \"$HOME\" &&".to_owned());
    } else if let Some(sub) = trimmed_cwd.strip_prefix("~/") {
        if sub.is_empty() {
            remote_parts.push("cd \"$HOME\" &&".to_owned());
        } else {
            remote_parts.push(format!("cd \"$HOME\"/{} &&", shell_quote(sub)));
        }
    } else if !trimmed_cwd.is_empty() {
        remote_parts.push(format!("cd {} &&", shell_quote(trimmed_cwd)));
    }
    // Augment remote PATH with common user bin dirs so non-login SSH finds CLIs too, and unset CLAUDECODE
    remote_parts.push(
        "CLAUDECODE= PATH=\"$HOME/.opencode/bin:$HOME/.npm-global/bin:$HOME/.local/node-current/bin:$HOME/.fnm/aliases/default/bin:$HOME/.local/bin:$HOME/.gemini/bin:$HOME/.cargo/bin:$HOME/.bun/bin:$HOME/go/bin:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:$PATH\""
            .to_owned(),
    );
    for (k, v) in env_vars {
        remote_parts.push(format!("{}={}", k, shell_quote(v)));
    }
    remote_parts.push(shell_quote(program));
    for arg in args {
        remote_parts.push(shell_quote(arg));
    }
    let remote_cmdline = remote_parts.join(" ");

    let mut cmd = Command::new("ssh");
    cmd.args(["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]);
    let target = apply_ssh_host_spec_target(&mut cmd, host, spec);
    cmd.args(["--", &target, &remote_cmdline]);
    cmd
}

/// Compatibility helper for building a host command without an explicit `HostSpec`.
pub fn build_host_command(
    host: &HostId,
    cwd: &str,
    program: &str,
    args: &[String],
    env_vars: &[(String, String)],
    augmented_path: Option<&str>,
) -> Command {
    build_host_command_with_spec(host, None, cwd, program, args, env_vars, augmented_path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_quote_escapes_spaces_and_single_quotes() {
        assert_eq!(shell_quote("/usr/bin/claude"), "/usr/bin/claude");
        assert_eq!(shell_quote("hello world"), "'hello world'");
        assert_eq!(shell_quote("it's ok"), "'it'\\''s ok'");
    }

    #[test]
    fn build_host_command_wraps_remote_in_ssh() {
        let cmd = build_host_command(
            &HostId::new("prod-ubuntu"),
            "/srv/my app",
            "claude",
            &[
                "--print".to_owned(),
                "--model".to_owned(),
                "opus".to_owned(),
            ],
            &[("MAX_THINKING_TOKENS".to_owned(), "4096".to_owned())],
            None,
        );
        let std_cmd = cmd.as_std();
        assert_eq!(std_cmd.get_program(), "ssh");
        let args: Vec<String> = std_cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(args.contains(&"prod-ubuntu".to_owned()));
        let last = args.last().unwrap();
        assert!(last.contains("cd '/srv/my app' &&"));
        assert!(last.contains("MAX_THINKING_TOKENS=4096"));
        assert!(last.contains("claude --print --model opus"));
    }

    #[test]
    fn host_spec_maps_are_instance_scoped_and_never_leak() {
        let host_id = HostId::new("custom-gpu-node");
        let specs_a = new_host_spec_map();
        let specs_b = new_host_spec_map();

        insert_host_spec(
            &specs_a,
            HostSpec {
                id: host_id.clone(),
                alias: "gpu-alias".to_owned(),
                name: "Custom GPU".to_owned(),
                hostname: "10.20.30.40".to_owned(),
                port: 2222,
                user: Some("researcher".to_owned()),
                identity_file: Some("/tmp/test_id_ed25519".to_owned()),
                os: aexus_contract::OsKind::Linux,
                default_dir: Some("~/work".to_owned()),
                source: aexus_contract::HostSource::User,
                proxy_jump: Some("bastion.internal".to_owned()),
            },
        );

        assert!(lookup_host_spec(&specs_a, &host_id).is_some());
        assert!(
            lookup_host_spec(&specs_b, &host_id).is_none(),
            "host specs must stay isolated per instance"
        );

        let spec = lookup_host_spec(&specs_a, &host_id);
        let cmd = build_host_command_with_spec(
            &host_id,
            spec.as_ref(),
            "~/repo",
            "claude",
            &["--print".to_owned()],
            &[],
            None,
        );
        let args: Vec<String> = cmd
            .as_std()
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(args.windows(2).any(|w| w == ["-p", "2222"]));
        assert!(args.windows(2).any(|w| w == ["-i", "/tmp/test_id_ed25519"]));
        assert!(args.windows(2).any(|w| w == ["-J", "bastion.internal"]));
        assert!(args.contains(&"researcher@10.20.30.40".to_owned()));
        assert!(args.last().unwrap().contains("cd \"$HOME\"/repo &&"));

        remove_host_spec_from(&specs_a, &host_id);
        assert!(lookup_host_spec(&specs_a, &host_id).is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn process_group_spawn_and_kill_cleans_up_subprocesses() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "sleep 30 & sleep 30"]);
        let mut handle = spawn_in_process_group(&mut cmd).expect("spawn in pg");
        assert!(handle.pid > 0);
        assert_eq!(handle.pid, handle.pgid);

        handle
            .kill_group(Duration::from_millis(150))
            .await
            .expect("kill group");

        // Verify process group is gone
        let alive = unsafe { libc::kill(-(handle.pgid as libc::pid_t), 0) };
        assert_ne!(alive, 0);
    }
}
