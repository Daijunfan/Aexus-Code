mod command;
mod remote_format;

use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use aexus_contract::{HostId, HostSpec, TerminalKind};
use portable_pty::{ChildKiller, MasterPty, PtySize, native_pty_system};
use tracing::{debug, warn};

use crate::error::TerminalError;
use crate::vt_actor::{
    DEFAULT_SCROLLBACK_LINES, DEFAULT_VT_CHANNEL_CAPACITY, TerminalRenderSnapshot,
    TerminalSearchMatch, TerminalSearchOutcome, VtActorConfig, VtActorHandle, VtNotifyCallback,
};

pub use command::{
    REMOTE_POSIX_AUGMENTED_PATH, SshHostKeyPolicy, augmented_path_env, build_command,
    build_ssh_command, build_ssh_pty_command, ssh_control_socket_path,
};

const PTY_READ_BUF_SIZE: usize = 16384;
const POST_EXIT_DRAIN_WINDOW: Duration = Duration::from_millis(150);

/// Default grace period between `SIGTERM` and `SIGKILL` during [`PtySession::terminate`].
pub const DEFAULT_TERMINATE_GRACE: Duration = Duration::from_millis(400);

pub(crate) fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn is_synthetic_terminal_report(data: &[u8]) -> bool {
    if data == b"\x1b[I" || data == b"\x1b[O" {
        return true;
    }
    if data.len() == 6 && data.starts_with(b"\x1b[M") {
        return true;
    }
    if data.len() >= 6
        && data.starts_with(b"\x1b[<")
        && matches!(data.last(), Some(b'M' | b'm'))
        && data[3..data.len() - 1]
            .iter()
            .all(|b| b.is_ascii_digit() || *b == b';')
    {
        return true;
    }
    false
}

struct ReaderExitSync {
    done: Mutex<bool>,
    cv: Condvar,
}

impl ReaderExitSync {
    fn new() -> Self {
        Self {
            done: Mutex::new(false),
            cv: Condvar::new(),
        }
    }

    fn mark_done(&self) {
        let mut guard = match self.done.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = true;
        self.cv.notify_all();
    }

    fn wait_done_timeout(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let mut guard = match self.done.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        while !*guard {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let (next, res) = match self.cv.wait_timeout(guard, deadline - now) {
                Ok(pair) => pair,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard = next;
            if res.timed_out() {
                break;
            }
        }
    }
}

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
    /// Environment variable keys to explicitly unset in the child PTY (`CLAUDECODE` is always removed).
    pub env_remove: Vec<String>,
    /// Optional explicit command + args override (works for both local AND remote SSH PTYs).
    pub program_override: Option<(String, Vec<String>)>,
    /// Optional explicit remote shell command string when `!host.is_local()`.
    pub remote_command: Option<String>,
    /// Optional per-host OpenSSH `StrictHostKeyChecking` policy override for remote SSH PTYs.
    pub ssh_host_key_policy: Option<SshHostKeyPolicy>,
    /// Distinguishes bottom shell PTYs from native coding-agent CLI PTYs.
    pub kind: TerminalKind,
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
            env_remove: Vec::new(),
            program_override: None,
            remote_command: None,
            ssh_host_key_policy: None,
            kind: TerminalKind::Shell,
        }
    }
}

/// Cross-platform native PTY / ConPTY (or interactive `ssh -tt`) terminal session
/// backed by a single-actor `alacritty_terminal` background VT parser thread.
pub struct PtySession {
    kind: TerminalKind,
    pid: Option<u32>,
    started_at_ms: i64,
    last_output_at_ms: Arc<AtomicI64>,
    last_input_at_ms: Arc<AtomicI64>,
    last_bell_at_ms: Arc<AtomicI64>,
    total_output_bytes: Arc<AtomicU64>,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    vt_actor: Arc<VtActorHandle>,
    running: Arc<AtomicBool>,
    exit_code: Arc<Mutex<Option<i32>>>,
    reader_sync: Arc<ReaderExitSync>,
    size: Mutex<(u16, u16)>,
}

impl PtySession {
    /// Spawns a new PTY session (local shell/program or remote `ssh -tt`) and attaches
    /// a dedicated background `VtActorHandle` parser thread.
    pub fn spawn(config: PtySpawnConfig) -> Result<Self, TerminalError> {
        Self::spawn_with_notifier(config, None)
    }

    /// Spawns a new PTY session with an optional 120Hz frame/exit dirty callback.
    pub fn spawn_with_notifier(
        config: PtySpawnConfig,
        on_dirty: Option<VtNotifyCallback>,
    ) -> Result<Self, TerminalError> {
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

        if !config.host.is_local() {
            command::ensure_ssh_ctl_dir(&config.host, config.host_spec.as_ref());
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

        // Capture child OS PID immediately before handing `child` to the waiter thread.
        let pid = child.process_id();
        let started_at_ms = now_epoch_ms();

        // Drop slave immediately so the master reader receives EOF when all slave holders exit.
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

        let last_output_at_ms = Arc::new(AtomicI64::new(0));
        let last_input_at_ms = Arc::new(AtomicI64::new(0));
        let last_bell_at_ms = Arc::new(AtomicI64::new(0));
        let total_output_bytes = Arc::new(AtomicU64::new(0));

        let vt_actor = Arc::new(VtActorHandle::spawn_with_bell_slot(
            VtActorConfig {
                cols,
                rows,
                scrollback_lines: config.scrollback_lines,
                channel_capacity: config.channel_capacity,
            },
            on_dirty,
            Arc::clone(&last_bell_at_ms),
        ));

        let running = Arc::new(AtomicBool::new(true));
        let exit_code: Arc<Mutex<Option<i32>>> = Arc::new(Mutex::new(None));
        let reader_sync = Arc::new(ReaderExitSync::new());

        // Reader thread: streams raw PTY stdout into bounded VT actor queue and signals
        // `reader_sync` as soon as EOF or shutdown is reached.
        let reader_vt = Arc::clone(&vt_actor);
        let reader_last_output = Arc::clone(&last_output_at_ms);
        let reader_total_bytes = Arc::clone(&total_output_bytes);
        let reader_sync_tx = Arc::clone(&reader_sync);
        thread::Builder::new()
            .name("aexus-pty-reader".to_owned())
            .spawn(move || {
                let mut buf = reader_vt.take_read_buf(PTY_READ_BUF_SIZE);
                loop {
                    buf.resize(PTY_READ_BUF_SIZE, 0);
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            buf.truncate(n);
                            reader_last_output.store(now_epoch_ms(), Ordering::Relaxed);
                            reader_total_bytes.fetch_add(n as u64, Ordering::Relaxed);
                            if !reader_vt.feed_bytes(buf) {
                                break;
                            }
                            buf = reader_vt.take_read_buf(PTY_READ_BUF_SIZE);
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
                reader_sync_tx.mark_done();
            })
            .map_err(|err| TerminalError::SpawnFailed(format!("failed to spawn reader: {err}")))?;

        // Dedicated child waiter thread: reaps direct child exit immediately via `child.wait()`
        // even if background grandchildren still hold inherited slave PTY file descriptors,
        // waits briefly (up to 150ms, or 0ms once reader hits EOF) so trailing output is drained,
        // records `exit_code` BEFORE clearing `running`, and fires `notify_dirty()`.
        let waiter_vt = Arc::clone(&vt_actor);
        let waiter_running = Arc::clone(&running);
        let waiter_exit_code = Arc::clone(&exit_code);
        let waiter_sync = Arc::clone(&reader_sync);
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
                waiter_sync.wait_done_timeout(POST_EXIT_DRAIN_WINDOW);
                waiter_running.store(false, Ordering::SeqCst);
                waiter_vt.notify_dirty();
            })
            .map_err(|err| TerminalError::SpawnFailed(format!("failed to spawn waiter: {err}")))?;

        Ok(Self {
            kind: config.kind,
            pid,
            started_at_ms,
            last_output_at_ms,
            last_input_at_ms,
            last_bell_at_ms,
            total_output_bytes,
            master: Mutex::new(Some(pair.master)),
            writer: Mutex::new(Some(writer)),
            killer: Mutex::new(killer),
            vt_actor,
            running,
            exit_code,
            reader_sync,
            size: Mutex::new((cols, rows)),
        })
    }

    /// Returns whether this PTY hosts a user shell or a native coding-agent CLI session.
    pub fn kind(&self) -> &TerminalKind {
        &self.kind
    }

    /// Returns the child OS process ID captured at spawn time.
    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// Returns the current foreground process group leader PID on this PTY (if available).
    pub fn foreground_pgid(&self) -> Option<u32> {
        #[cfg(unix)]
        {
            if let Ok(guard) = self.master.try_lock()
                && let Some(ref master) = *guard
                && let Some(fg) = master.process_group_leader()
                && fg > 1
            {
                return Some(fg as u32);
            }
            self.pid
        }
        #[cfg(not(unix))]
        {
            self.pid
        }
    }

    /// Returns the Unix epoch millisecond timestamp when this PTY session started.
    pub fn started_at_ms(&self) -> i64 {
        self.started_at_ms
    }

    /// Returns the Unix epoch millisecond timestamp of the most recent PTY output (`0` if none yet).
    pub fn last_output_at_ms(&self) -> i64 {
        self.last_output_at_ms.load(Ordering::Relaxed)
    }

    /// Returns the Unix epoch millisecond timestamp of the most recent PTY input write (`0` if none yet).
    pub fn last_input_at_ms(&self) -> i64 {
        self.last_input_at_ms.load(Ordering::Relaxed)
    }

    /// Returns the Unix epoch millisecond timestamp of the most recent terminal BEL (`0x07`),
    /// or `None` if no bell has fired yet (OSC string terminators do not trigger this).
    pub fn last_bell_at_ms(&self) -> Option<i64> {
        let ts = self.last_bell_at_ms.load(Ordering::Relaxed);
        (ts > 0).then_some(ts)
    }

    /// Returns total raw output bytes read from this PTY since start.
    pub fn total_output_bytes(&self) -> u64 {
        self.total_output_bytes.load(Ordering::Relaxed)
    }

    /// Updates the frame dirty callback on this session's VT actor.
    pub fn set_notifier(&self, on_dirty: Option<VtNotifyCallback>) {
        self.vt_actor.set_notifier(on_dirty);
    }

    /// Writes raw input bytes to the PTY stdin and flushes.
    /// If the viewport is scrolled up in history and `data` is genuine user input (not a synthetic
    /// focus/mouse escape report), snaps back to the live bottom.
    pub fn write_input(&self, data: &[u8]) -> Result<(), TerminalError> {
        let mut guard = self
            .writer
            .lock()
            .map_err(|_| TerminalError::WriteFailed("PTY writer mutex poisoned".to_owned()))?;
        let writer = guard
            .as_mut()
            .ok_or_else(|| TerminalError::WriteFailed("PTY session is closed".to_owned()))?;
        writer
            .write_all(data)
            .map_err(|err| TerminalError::WriteFailed(err.to_string()))?;
        writer
            .flush()
            .map_err(|err| TerminalError::WriteFailed(err.to_string()))?;
        if !data.is_empty() && !is_synthetic_terminal_report(data) {
            self.last_input_at_ms
                .store(now_epoch_ms(), Ordering::Relaxed);
            if self.vt_actor.snapshot().display_offset > 0 {
                self.vt_actor.scroll_to_bottom();
            }
        }
        Ok(())
    }

    /// Pastes text into the PTY without submitting (`Enter`), using bracketed paste (`\x1b[200~...\x1b[201~`)
    /// when enabled by the foreground TUI/shell and stripping trailing `\r`/`\n`.
    pub fn paste_non_submitting(&self, text: &str) -> Result<(), TerminalError> {
        let trimmed = text.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            return Ok(());
        }
        if self.vt_actor.snapshot().bracketed_paste {
            let clean = trimmed.replace('\x1b', "");
            if clean.is_empty() {
                return Ok(());
            }
            let mut payload = String::with_capacity(clean.len() + 12);
            payload.push_str("\x1b[200~");
            payload.push_str(&clean);
            payload.push_str("\x1b[201~");
            self.write_input(payload.as_bytes())
        } else {
            let flattened: String = trimmed
                .chars()
                .map(|c| match c {
                    '\r' | '\n' | '\x1b' => ' ',
                    other => other,
                })
                .collect();
            self.write_input(flattened.as_bytes())
        }
    }

    /// Sends an interactive interrupt (`0x03` / `Ctrl+C`) to the PTY stdin.
    pub fn send_interrupt(&self) -> Result<(), TerminalError> {
        self.write_input(&[0x03])
    }

    /// Resizes both the underlying OS PTY/ConPTY and the VT actor grid atomically (no-op if unchanged).
    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), TerminalError> {
        let cols = cols.max(1);
        let rows = rows.max(1);
        let master_guard = self
            .master
            .lock()
            .map_err(|_| TerminalError::ResizeFailed("PTY master mutex poisoned".to_owned()))?;
        if let Ok(guard) = self.size.lock()
            && *guard == (cols, rows)
        {
            return Ok(());
        }
        if let Some(ref master) = *master_guard
            && let Err(err) = master.resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            && self.is_running()
        {
            return Err(TerminalError::ResizeFailed(err.to_string()));
        }
        let vt_resized = self.vt_actor.resize(cols, rows);
        if (vt_resized || !self.vt_actor.is_alive())
            && let Ok(mut guard) = self.size.lock()
        {
            *guard = (cols, rows);
        }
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

    /// Returns the last non-empty trimmed line for live 1-line activity previews.
    pub fn last_non_empty_line(&self) -> Option<String> {
        self.vt_actor.last_non_empty_line()
    }

    /// Scrolls the VT viewport by `delta_lines` (positive = up into history, negative = down).
    pub fn scroll_display(&self, delta_lines: i32) {
        self.vt_actor.scroll_display(delta_lines);
    }

    /// Scrolls the VT viewport to the very top of scrollback history (`Shift+Home`).
    pub fn scroll_to_top(&self) {
        self.vt_actor.scroll_to_top();
    }

    /// Scrolls the VT viewport back to the live bottom (`display_offset == 0`).
    pub fn scroll_to_bottom(&self) {
        self.vt_actor.scroll_to_bottom();
    }

    /// Extracts selected text between inclusive grid line coordinates across scrollback + screen.
    pub fn extract_grid_text_range(
        &self,
        start_line: i32,
        start_col: usize,
        end_line: i32,
        end_col: usize,
    ) -> String {
        self.vt_actor
            .extract_grid_text_range(start_line, start_col, end_line, end_col)
    }

    /// Clears scrollback history and screen lines above the active prompt row (`Cmd+K`).
    pub fn clear(&self) {
        self.vt_actor.clear();
    }

    /// Reads the last `max_lines` lines from scrollback + visible viewport.
    pub fn read_recent_lines(&self, max_lines: usize) -> Vec<String> {
        self.vt_actor.read_recent_lines(max_lines)
    }

    /// Searches scrollback + visible viewport case-insensitively.
    pub fn search_text(&self, query: &str) -> Vec<TerminalSearchMatch> {
        self.vt_actor.search_text(query)
    }

    /// Searches scrollback + visible viewport case-insensitively with snapshot generation
    /// and timeout metadata (`F1`).
    pub fn search_text_detailed(&self, query: &str) -> TerminalSearchOutcome {
        self.vt_actor.search_text_detailed(query)
    }

    /// Searches scrollback + visible viewport case-insensitively, returning `None` on timeout (`F1`).
    pub fn try_search_text(&self, query: &str) -> Option<TerminalSearchOutcome> {
        self.vt_actor.try_search_text(query)
    }

    /// Returns `true` if the child process is still running.
    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    /// Returns the child process exit code once it has terminated.
    pub fn exit_code(&self) -> Option<i32> {
        self.exit_code.lock().ok().and_then(|g| *g)
    }

    /// Gracefully terminates the PTY child process group (`SIGTERM` -> 400ms grace -> `SIGKILL`
    /// fallback on Unix) so child coding-agent subtrees never leak as orphans.
    pub fn terminate(&self) -> Result<(), TerminalError> {
        self.terminate_with_grace(DEFAULT_TERMINATE_GRACE)
    }

    /// Gracefully terminates the PTY child process group with a custom grace duration before `SIGKILL`.
    pub fn terminate_with_grace(&self, grace: Duration) -> Result<(), TerminalError> {
        if !self.is_running() {
            return Ok(());
        }

        #[cfg(unix)]
        {
            let pgids = self.collect_unix_target_pgids();
            for &pgid in &pgids {
                signal_process_group(pgid, libc::SIGTERM);
            }

            let deadline = Instant::now() + grace;
            while Instant::now() < deadline {
                if !self.is_running() {
                    // Leader exited cleanly; sweep any lingering grandchildren in the group.
                    for &pgid in &pgids {
                        signal_process_group(pgid, libc::SIGKILL);
                    }
                    self.reader_sync.mark_done();
                    return Ok(());
                }
                thread::sleep(Duration::from_millis(15));
            }

            // Grace expired: escalate to SIGKILL on process group(s) + killer fallback.
            for &pgid in &pgids {
                signal_process_group(pgid, libc::SIGKILL);
            }
            if let Ok(mut killer) = self.killer.lock() {
                let _ = killer.kill();
            }
            self.reader_sync.mark_done();

            let reap_deadline = Instant::now() + Duration::from_millis(150);
            while self.is_running() && Instant::now() < reap_deadline {
                thread::sleep(Duration::from_millis(10));
            }
            self.running.store(false, Ordering::SeqCst);
            Ok(())
        }

        #[cfg(not(unix))]
        {
            let _ = grace;
            self.kill()
        }
    }

    /// Immediately kills the underlying PTY child process (and its Unix process group).
    pub fn kill(&self) -> Result<(), TerminalError> {
        let was_running = self.running.swap(false, Ordering::SeqCst);
        #[cfg(unix)]
        if was_running {
            for pgid in self.collect_unix_target_pgids() {
                signal_process_group(pgid, libc::SIGKILL);
            }
        }
        #[cfg(not(unix))]
        let _ = was_running;

        if let Ok(mut killer) = self.killer.lock() {
            let _ = killer.kill();
        }
        self.reader_sync.mark_done();
        if let Ok(mut writer_guard) = self.writer.lock() {
            let _ = writer_guard.take();
        }
        if let Ok(mut master_guard) = self.master.lock() {
            let _ = master_guard.take();
        }
        Ok(())
    }

    #[cfg(unix)]
    fn collect_unix_target_pgids(&self) -> Vec<libc::pid_t> {
        // SAFETY: `getpgrp()` is always safe and side-effect-free.
        let my_pgid = unsafe { libc::getpgrp() };
        let mut pgids = Vec::with_capacity(2);
        if let Some(pid) = self.pid {
            let p = pid as libc::pid_t;
            if p > 1 && p != my_pgid {
                pgids.push(p);
            }
        }
        if let Ok(master_guard) = self.master.lock()
            && let Some(ref master) = *master_guard
            && let Some(fg_pgid) = master.process_group_leader()
            && fg_pgid > 1
            && fg_pgid != my_pgid
            && !pgids.contains(&fg_pgid)
        {
            pgids.push(fg_pgid);
        }
        pgids
    }
}

#[cfg(unix)]
fn signal_process_group(pgid: libc::pid_t, sig: libc::c_int) {
    if pgid <= 1 {
        return;
    }
    // SAFETY: `getpgrp()` is side-effect-free; never signal our own process group.
    let my_pgid = unsafe { libc::getpgrp() };
    if pgid == my_pgid {
        return;
    }
    // SAFETY: sending a signal to `-pgid` (child session/process group) with `EPERM`/`ESRCH`
    // fallback to single child `pgid` when it is not yet a process-group leader.
    unsafe {
        let rc = libc::kill(-pgid, sig);
        if rc != 0
            && matches!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::EPERM | libc::ESRCH)
            )
        {
            let _ = libc::kill(pgid, sig);
        }
    }
}

impl Drop for PtySession {
    fn drop(&mut self) {
        let _ = self.kill();
        self.vt_actor.shutdown();
    }
}
