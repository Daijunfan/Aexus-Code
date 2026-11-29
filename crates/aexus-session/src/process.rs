use std::io;
use std::time::{Duration, Instant};

use aexus_contract::HostId;
use tokio::process::{Child, Command};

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
            if self.pgid > 0 {
                let neg_pgid = -(self.pgid as libc::pid_t);
                // SAFETY: send SIGTERM to the entire process group.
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
                        // Leader exited; still sweep any lingering subprocesses in `-pgid` with SIGKILL.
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

/// Spawns `cmd` in its own process group so child subprocesses never leak on kill.
///
/// - Unix: calls `setpgid(0, 0)` in `pre_exec`, making the child the process group leader (`pgid == pid`).
/// - Windows: sets `CREATE_NEW_PROCESS_GROUP` (`0x0000_0200`).
pub fn spawn_in_process_group(cmd: &mut Command) -> io::Result<ProcessGroupHandle> {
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
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP);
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
    if pgid == 0 {
        return Ok(());
    }
    #[cfg(unix)]
    {
        // SAFETY: sending SIGINT to process group `-pgid` (falling back to `pgid` if EPERM in a sandbox).
        let rc = unsafe {
            let r = libc::kill(-(pgid as libc::pid_t), libc::SIGINT);
            if r != 0 && io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) {
                libc::kill(pgid as libc::pid_t, libc::SIGINT)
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
    if pid == 0 {
        return Ok(());
    }
    #[cfg(unix)]
    {
        // SAFETY: sending SIGTERM to single process `pid`.
        let rc = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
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
    if pgid == 0 {
        return Ok(());
    }

    #[cfg(unix)]
    {
        let neg_pgid = -(pgid as libc::pid_t);
        let pos_pid = pgid as libc::pid_t;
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

/// Builds a `tokio::process::Command` that runs either locally (with augmented PATH)
/// or over `ssh` when `host != "local"`, changing into `cwd` and forwarding `env`.
pub fn build_host_command(
    host: &HostId,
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
        if let Some(path) = augmented_path {
            cmd.env("PATH", path);
        }
        for (k, v) in env_vars {
            cmd.env(k, v);
        }
        return cmd;
    }

    // Remote host execution via SSH
    let mut remote_parts = Vec::new();
    if !cwd.is_empty() {
        remote_parts.push(format!("cd {} &&", shell_quote(cwd)));
    }
    // Augment remote PATH with common user bin dirs so non-login SSH finds CLIs too
    remote_parts.push(
        "PATH=\"$HOME/.npm-global/bin:$HOME/.local/bin:$HOME/.gemini/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\""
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
    cmd.args([
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        host.as_str(),
        &remote_cmdline,
    ]);
    cmd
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
            &["--print".to_owned(), "--model".to_owned(), "opus".to_owned()],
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
