use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use aexus_contract::{HostId, HostSpec};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use tracing::{debug, warn};

use crate::error::TerminalError;
use crate::vt_actor::{
    DEFAULT_SCROLLBACK_LINES, DEFAULT_VT_CHANNEL_CAPACITY, TerminalRenderSnapshot, VtActorConfig,
    VtActorHandle,
};

const PTY_READ_BUF_SIZE: usize = 8192;

/// Configuration for spawning a local PTY/ConPTY or remote SSH PTY session.
#[derive(Debug, Clone)]
pub struct PtySpawnConfig {
    pub host: HostId,
    pub host_spec: Option<HostSpec>,
    pub cwd: Option<String>,
    pub cols: u16,
    pub rows: u16,
    pub scrollback_lines: usize,
    pub channel_capacity: usize,
    pub env: Vec<(String, String)>,
    /// Optional explicit command + args override (primarily for tests or custom runners).
    pub program_override: Option<(String, Vec<String>)>,
}

impl Default for PtySpawnConfig {
    fn default() -> Self {
        Self {
            host: HostId::local(),
            host_spec: None,
            cwd: None,
            cols: 80,
            rows: 24,
            scrollback_lines: DEFAULT_SCROLLBACK_LINES,
            channel_capacity: DEFAULT_VT_CHANNEL_CAPACITY,
            env: Vec::new(),
            program_override: None,
        }
    }
}

/// Cross-platform native PTY / ConPTY (or interactive `ssh -tt`) terminal session
/// backed by a single-actor `alacritty_terminal` background VT parser thread.
pub struct PtySession {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    vt_actor: Arc<VtActorHandle>,
    running: Arc<AtomicBool>,
    exit_code: Arc<Mutex<Option<i32>>>,
    size: Mutex<(u16, u16)>,
}

impl PtySession {
    /// Spawns a new PTY session (local shell or remote `ssh -tt`) and attaches
    /// a dedicated background `VtActorHandle` parser thread.
    pub fn spawn(config: PtySpawnConfig) -> Result<Self, TerminalError> {
        let cols = config.cols.max(1);
        let rows = config.rows.max(1);

        // Validate local cwd up front so invalid directories fail synchronously & deterministically.
        if config.host.is_local()
            && let Some(dir) = config.cwd.as_deref().filter(|d| !d.trim().is_empty())
        {
            let path = Path::new(dir);
            if !path.exists() || !path.is_dir() {
                return Err(TerminalError::SpawnFailed(format!(
                    "local working directory does not exist or is not a directory: {dir}"
                )));
            }
        }

        let cmd = build_command(&config);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|err| TerminalError::SpawnFailed(err.to_string()))?;

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|err| TerminalError::SpawnFailed(err.to_string()))?;

        // Drop slave immediately so the master reader receives EOF when the child exits.
        drop(pair.slave);

        let killer = child.clone_killer();
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|err| TerminalError::SpawnFailed(err.to_string()))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|err| TerminalError::SpawnFailed(err.to_string()))?;

        let vt_actor = Arc::new(VtActorHandle::spawn(VtActorConfig {
            cols,
            rows,
            scrollback_lines: config.scrollback_lines,
            channel_capacity: config.channel_capacity,
        }));

        let running = Arc::new(AtomicBool::new(true));
        let exit_code: Arc<Mutex<Option<i32>>> = Arc::new(Mutex::new(None));

        // Waiter thread: captures child exit code and updates running state cleanly.
        let waiter_running = Arc::clone(&running);
        let waiter_exit_code = Arc::clone(&exit_code);
        thread::Builder::new()
            .name("aexus-pty-waiter".to_owned())
            .spawn(move || {
                match child.wait() {
                    Ok(status) => {
                        let code = status.exit_code() as i32;
                        if let Ok(mut guard) = waiter_exit_code.lock() {
                            *guard = Some(code);
                        }
                        debug!(exit_code = code, "PTY child exited");
                    }
                    Err(err) => {
                        warn!(error = %err, "PTY child wait failed");
                    }
                }
                waiter_running.store(false, Ordering::SeqCst);
            })
            .map_err(|err| TerminalError::SpawnFailed(format!("failed to spawn waiter: {err}")))?;

        // Reader thread: streams raw PTY stdout into bounded VT actor channel (backpressure-safe).
        let reader_vt = Arc::clone(&vt_actor);
        let reader_running = Arc::clone(&running);
        thread::Builder::new()
            .name("aexus-pty-reader".to_owned())
            .spawn(move || {
                let mut buf = vec![0u8; PTY_READ_BUF_SIZE];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if !reader_vt.feed_bytes(buf[..n].to_vec()) {
                                break;
                            }
                        }
                        Err(err) => {
                            if err.kind() == std::io::ErrorKind::Interrupted {
                                continue;
                            }
                            debug!(error = %err, "PTY reader stopped");
                            break;
                        }
                    }
                }
                reader_running.store(false, Ordering::SeqCst);
            })
            .map_err(|err| TerminalError::SpawnFailed(format!("failed to spawn reader: {err}")))?;

        Ok(Self {
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            killer: Mutex::new(killer),
            vt_actor,
            running,
            exit_code,
            size: Mutex::new((cols, rows)),
        })
    }

    /// Writes raw input bytes to the PTY stdin and flushes.
    /// If the viewport is scrolled up in history, snaps back to the live bottom.
    pub fn write_input(&self, data: &[u8]) -> Result<(), TerminalError> {
        let mut writer = self
            .writer
            .lock()
            .map_err(|_| TerminalError::WriteFailed("PTY writer mutex poisoned".to_owned()))?;
        writer
            .write_all(data)
            .map_err(|err| TerminalError::WriteFailed(err.to_string()))?;
        writer
            .flush()
            .map_err(|err| TerminalError::WriteFailed(err.to_string()))?;
        if self.vt_actor.snapshot().display_offset > 0 {
            self.vt_actor.scroll_to_bottom();
        }
        Ok(())
    }

    /// Resizes both the underlying OS PTY/ConPTY and the VT actor grid.
    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), TerminalError> {
        let cols = cols.max(1);
        let rows = rows.max(1);
        {
            let master = self.master.lock().map_err(|_| {
                TerminalError::ResizeFailed("PTY master mutex poisoned".to_owned())
            })?;
            master
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|err| TerminalError::ResizeFailed(err.to_string()))?;
        }
        if let Ok(mut guard) = self.size.lock() {
            *guard = (cols, rows);
        }
        self.vt_actor.resize(cols, rows);
        Ok(())
    }

    /// Returns the current `(cols, rows)` dimensions of this PTY session.
    pub fn size(&self) -> (u16, u16) {
        self.size.lock().map(|g| *g).unwrap_or((80, 24))
    }

    /// Returns the latest immutable VT render snapshot without locking VT parsing.
    pub fn snapshot(&self) -> Arc<TerminalRenderSnapshot> {
        self.vt_actor.snapshot()
    }

    /// Flushes all pending VT commands and returns the resulting render snapshot.
    pub fn flush_snapshot(&self) -> Arc<TerminalRenderSnapshot> {
        self.vt_actor.flush_snapshot()
    }

    /// Scrolls the VT viewport by `delta_lines` (positive = up into history, negative = down).
    pub fn scroll_display(&self, delta_lines: i32) {
        self.vt_actor.scroll_display(delta_lines);
    }

    /// Scrolls the VT viewport back to the live bottom (`display_offset == 0`).
    pub fn scroll_to_bottom(&self) {
        self.vt_actor.scroll_to_bottom();
    }

    /// Reads the last `max_lines` lines from scrollback + visible viewport.
    pub fn read_recent_lines(&self, max_lines: usize) -> Vec<String> {
        self.vt_actor.read_recent_lines(max_lines)
    }

    /// Returns `true` if the child process is still running.
    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    /// Returns the child process exit code once it has terminated.
    pub fn exit_code(&self) -> Option<i32> {
        self.exit_code.lock().ok().and_then(|g| *g)
    }

    /// Terminates the underlying PTY child process cleanly.
    pub fn kill(&self) -> Result<(), TerminalError> {
        self.running.store(false, Ordering::SeqCst);
        if let Ok(mut killer) = self.killer.lock() {
            let _ = killer.kill();
        }
        Ok(())
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        let _ = self.kill();
        self.vt_actor.shutdown();
    }
}

/// Builds the OS-appropriate local shell or remote `ssh -tt` `CommandBuilder`.
pub fn build_command(config: &PtySpawnConfig) -> CommandBuilder {
    let mut cmd = if let Some((program, args)) = &config.program_override {
        let mut builder = CommandBuilder::new(program);
        builder.args(args);
        if config.host.is_local()
            && let Some(dir) = config.cwd.as_deref().filter(|d| !d.trim().is_empty())
        {
            builder.cwd(dir);
        }
        builder
    } else if config.host.is_local() {
        let (shell, args) = default_local_shell();
        let mut builder = CommandBuilder::new(shell);
        builder.args(args);
        if let Some(dir) = config.cwd.as_deref().filter(|d| !d.trim().is_empty()) {
            builder.cwd(dir);
        }
        builder
    } else {
        build_ssh_command(&config.host, config.host_spec.as_ref(), config.cwd.as_deref())
    };

    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    for (k, v) in &config.env {
        cmd.env(k, v);
    }
    cmd
}

/// Builds an interactive `ssh -tt` command targeting a remote host with optional cwd.
pub fn build_ssh_command(
    host: &HostId,
    host_spec: Option<&HostSpec>,
    cwd: Option<&str>,
) -> CommandBuilder {
    let mut cmd = CommandBuilder::new("ssh");
    cmd.arg("-tt");

    let target = if let Some(spec) = host_spec {
        if spec.port != 22 && spec.port > 0 {
            cmd.arg("-p");
            cmd.arg(spec.port.to_string());
        }
        if let Some(identity) = spec.identity_file.as_deref().filter(|s| !s.trim().is_empty()) {
            cmd.arg("-i");
            cmd.arg(identity);
        }
        if let Some(jump) = spec.proxy_jump.as_deref().filter(|s| !s.trim().is_empty()) {
            cmd.arg("-J");
            cmd.arg(jump);
        }
        let host_part = if !spec.hostname.trim().is_empty() {
            spec.hostname.trim()
        } else if !spec.alias.trim().is_empty() {
            spec.alias.trim()
        } else {
            host.as_str()
        };
        if let Some(user) = spec.user.as_deref().filter(|u| !u.trim().is_empty()) {
            format!("{user}@{host_part}")
        } else {
            host_part.to_owned()
        }
    } else {
        host.as_str().to_owned()
    };

    cmd.arg(target);

    if let Some(dir) = cwd.map(str::trim).filter(|d| !d.is_empty() && *d != "~") {
        let remote_cmd = format!(
            "cd {} && exec \"${{SHELL:-/bin/sh}}\" -l",
            shell_single_quote(dir)
        );
        cmd.arg(remote_cmd);
    }

    cmd
}

fn default_local_shell() -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        for candidate in ["pwsh.exe", "powershell.exe"] {
            if command_exists_in_path(candidate) {
                return (candidate.to_owned(), Vec::new());
            }
        }
        let comspec = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_owned());
        (comspec, Vec::new())
    }

    #[cfg(not(windows))]
    {
        if let Ok(shell) = std::env::var("SHELL") {
            let trimmed = shell.trim();
            if !trimmed.is_empty() && Path::new(trimmed).exists() {
                return (trimmed.to_owned(), Vec::new());
            }
        }
        for fallback in ["/bin/zsh", "/bin/bash", "/bin/sh"] {
            if Path::new(fallback).exists() {
                return (fallback.to_owned(), Vec::new());
            }
        }
        ("/bin/sh".to_owned(), Vec::new())
    }
}

#[cfg(windows)]
fn command_exists_in_path(binary: &str) -> bool {
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&paths).any(|dir| dir.join(binary).is_file())
}

fn shell_single_quote(input: &str) -> String {
    let mut quoted = String::with_capacity(input.len() + 2);
    quoted.push('\'');
    for ch in input.chars() {
        if ch == '\'' {
            quoted.push_str("'\"'\"'");
        } else {
            quoted.push(ch);
        }
    }
    quoted.push('\'');
    quoted
}
