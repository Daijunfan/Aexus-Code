use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use aexus_contract::{HostId, HostSource, HostSpec, OsKind};

use crate::error::RemoteResult;
use crate::ssh_config::expand_tilde;

/// Separates interactive PTY shell multiplexing from background batch/SFTP/probe multiplexing
/// so slow batch transfers never starve interactive terminal keystrokes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TransportChannel {
    /// Interactive terminal PTY sessions (`i-<hash>`).
    Interactive,
    /// Non-interactive SFTP, `exec`, and host probe sessions (`b-<hash>`).
    Batch,
}

impl TransportChannel {
    pub const fn prefix(self) -> &'static str {
        match self {
            Self::Interactive => "i",
            Self::Batch => "b",
        }
    }
}

/// Configuration for OpenSSH ControlMaster multiplexing and transport binaries.
#[derive(Debug, Clone)]
pub struct ControlMasterConfig {
    /// Directory storing Unix domain ControlPath sockets (default `~/.aexus-code/ssh-ctl`).
    pub ctl_dir: PathBuf,
    /// `ControlPersist` idle lifetime in seconds (default `120`).
    pub control_persist_secs: u32,
    /// `ConnectTimeout` in seconds (default `5`).
    pub connect_timeout_secs: u32,
    /// `StrictHostKeyChecking` policy (default `"accept-new"`).
    pub strict_host_key_checking: String,
    /// `ServerAliveInterval` in seconds (default `15`).
    pub server_alive_interval_secs: u32,
    /// `ServerAliveCountMax` (default `3`).
    pub server_alive_count_max: u32,
    /// `ssh` executable name or path.
    pub ssh_binary: String,
    /// `sftp` executable name or path.
    pub sftp_binary: String,
    /// `scp` executable name or path.
    pub scp_binary: String,
    /// Whether to emit Unix `ControlMaster`/`ControlPath`/`ControlPersist` options.
    /// Defaults to `cfg!(unix)`; `false` on Windows where OpenSSH lacks Unix control sockets.
    pub use_unix_control_master: bool,
}

impl Default for ControlMasterConfig {
    fn default() -> Self {
        let ctl_dir = dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("/tmp"))
            .join(".aexus-code")
            .join("ssh-ctl");
        Self {
            ctl_dir,
            control_persist_secs: 120,
            connect_timeout_secs: 5,
            strict_host_key_checking: "accept-new".to_owned(),
            server_alive_interval_secs: 15,
            server_alive_count_max: 3,
            ssh_binary: "ssh".to_owned(),
            sftp_binary: "sftp".to_owned(),
            scp_binary: "scp".to_owned(),
            use_unix_control_master: cfg!(unix),
        }
    }
}

/// Per-host OpenSSH `StrictHostKeyChecking` policy override.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum SshHostKeyPolicy {
    /// `StrictHostKeyChecking=accept-new` (default).
    #[default]
    AcceptNew,
    /// `StrictHostKeyChecking=yes` (reject unknown host keys).
    Strict,
    /// `StrictHostKeyChecking=no` (skip host key rejection for ephemeral labs).
    Off,
    /// Omit `-o StrictHostKeyChecking=...` and inherit from `~/.ssh/config`.
    Inherit,
}

impl SshHostKeyPolicy {
    pub const fn ssh_option_value(self) -> Option<&'static str> {
        match self {
            Self::AcceptNew => Some("accept-new"),
            Self::Strict => Some("yes"),
            Self::Off => Some("no"),
            Self::Inherit => None,
        }
    }

    pub fn from_preference_str(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "yes" | "strict" => Self::Strict,
            "no" | "off" => Self::Off,
            "" | "inherit" | "ssh_config" => Self::Inherit,
            _ => Self::AcceptNew,
        }
    }
}

/// Builds OpenSSH `ssh`, `sftp`, and `scp` argument lists with separate interactive vs. batch
/// ControlMaster sockets on Unix and a clean non-multiplexed fallback on Windows.
#[derive(Debug, Clone)]
pub struct ControlMasterBuilder {
    config: ControlMasterConfig,
    host_key_policies: Arc<RwLock<HashMap<HostId, SshHostKeyPolicy>>>,
}

impl Default for ControlMasterBuilder {
    fn default() -> Self {
        Self::new(ControlMasterConfig::default())
    }
}

impl ControlMasterBuilder {
    pub fn new(config: ControlMasterConfig) -> Self {
        Self {
            config,
            host_key_policies: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    pub fn config(&self) -> &ControlMasterConfig {
        &self.config
    }

    /// Registers or updates a per-host `StrictHostKeyChecking` policy override.
    pub fn set_host_key_policy(&self, host_id: HostId, policy: SshHostKeyPolicy) {
        if let Ok(mut guard) = self.host_key_policies.write() {
            guard.insert(host_id, policy);
        }
    }

    /// Removes a per-host `StrictHostKeyChecking` policy override.
    pub fn remove_host_key_policy(&self, host_id: &HostId) {
        if let Ok(mut guard) = self.host_key_policies.write() {
            guard.remove(host_id);
        }
    }

    /// Looks up any explicit `SshHostKeyPolicy` configured for `host`.
    pub fn host_key_policy_for(&self, host: &HostSpec) -> Option<SshHostKeyPolicy> {
        let guard = self.host_key_policies.read().ok()?;
        if let Some(&policy) = guard.get(&host.id) {
            return Some(policy);
        }
        guard
            .iter()
            .find(|(k, _)| {
                let ks = k.as_str();
                (!host.alias.is_empty() && ks.eq_ignore_ascii_case(&host.alias))
                    || (!host.hostname.is_empty() && ks.eq_ignore_ascii_case(&host.hostname))
                    || (!host.name.is_empty() && ks.eq_ignore_ascii_case(&host.name))
            })
            .map(|(_, &policy)| policy)
    }

    /// Computes a deterministic, short hash for a host's connection identity.
    pub fn host_socket_hash(host: &HostSpec) -> String {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        let feed = |state: &mut u64, bytes: &[u8]| {
            for &b in bytes {
                *state ^= u64::from(b);
                *state = state.wrapping_mul(0x0000_0100_0000_01b3);
            }
            *state ^= 0xff;
            *state = state.wrapping_mul(0x0000_0100_0000_01b3);
        };

        feed(&mut h, host.alias.as_bytes());
        feed(&mut h, host.hostname.as_bytes());
        feed(&mut h, &host.port.to_le_bytes());
        if let Some(user) = &host.user {
            feed(&mut h, user.as_bytes());
        }
        if let Some(jump) = &host.proxy_jump {
            feed(&mut h, jump.as_bytes());
        }
        if let Some(identity) = host
            .identity_file
            .as_deref()
            .map(str::trim)
            .filter(|i| !i.is_empty())
        {
            feed(&mut h, expand_tilde(identity).as_bytes());
        }
        format!("{h:016x}")
    }

    /// Returns the Unix ControlPath socket path for `(host, channel)`, or `None` on Windows.
    pub fn socket_path(&self, host: &HostSpec, channel: TransportChannel) -> Option<PathBuf> {
        if !self.config.use_unix_control_master {
            return None;
        }
        let filename = format!("{}-{}", channel.prefix(), Self::host_socket_hash(host));
        let candidate = self.config.ctl_dir.join(&filename);
        // Guard against macOS/Linux sun_path 104-byte Unix socket path limit.
        if candidate.to_string_lossy().len() <= 96 {
            Some(candidate)
        } else {
            Some(PathBuf::from("/tmp/aexus-ssh-ctl").join(filename))
        }
    }

    /// Ensures the Unix ControlPath parent directory exists with private `0700` permissions.
    /// Caches created directories in-process so repeated `exec` calls skip redundant `mkdir`/`chmod` syscalls.
    pub fn ensure_ctl_dir(&self, host: &HostSpec, channel: TransportChannel) -> RemoteResult<()> {
        static CREATED_DIRS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

        let Some(sock) = self.socket_path(host, channel) else {
            return Ok(());
        };
        if let Some(dir) = sock.parent() {
            let cache = CREATED_DIRS.get_or_init(|| Mutex::new(HashSet::new()));
            let already_ready = cache
                .lock()
                .ok()
                .is_some_and(|guard| guard.contains(dir) && dir.is_dir());
            if !already_ready {
                fs::create_dir_all(dir)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
                }
                if let Ok(mut guard) = cache.lock() {
                    guard.insert(dir.to_path_buf());
                }
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::FileTypeExt;
            if let Ok(meta) = fs::symlink_metadata(&sock)
                && !meta.file_type().is_socket()
            {
                let _ = fs::remove_file(&sock);
            }
        }
        Ok(())
    }

    /// Removes the ControlPath Unix socket file on disk for `(host, channel)` if present.
    pub fn cleanup_socket_file(&self, host: &HostSpec, channel: TransportChannel) {
        if let Some(sock) = self.socket_path(host, channel) {
            let _ = fs::remove_file(sock);
        }
    }

    /// Synchronously unlinks both Batch and Interactive ControlPath socket files for `host`
    /// without requiring a Tokio runtime (safe inside synchronous `upsert_host`/`remove_host`).
    pub fn unlink_control_sockets_sync(&self, host: &HostSpec) {
        for ch in [TransportChannel::Batch, TransportChannel::Interactive] {
            if let Some(sock) = self.socket_path(host, ch) {
                let _ = fs::remove_file(sock);
            }
        }
    }

    /// Gracefully exits (`ssh -O exit` with a bounded 1.2s timeout) and unlinks the ControlPath
    /// Unix socket for `(host, channel)`.
    pub async fn reset_control_socket(&self, host: &HostSpec, channel: TransportChannel) {
        let Some(sock) = self.socket_path(host, channel) else {
            return;
        };
        if fs::symlink_metadata(&sock).is_ok()
            && let Some(exit_args) = self.build_control_exit_args(host, channel)
        {
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(1200),
                tokio::process::Command::new(&self.config.ssh_binary)
                    .args(&exit_args)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .kill_on_drop(true)
                    .status(),
            )
            .await;
        }
        let _ = fs::remove_file(&sock);
    }

    /// Formats the SSH destination (`user@hostname`, or `hostname`, falling back to `alias`).
    pub fn ssh_target(host: &HostSpec) -> String {
        let destination = if host.hostname.trim().is_empty() {
            host.alias.as_str()
        } else {
            host.hostname.as_str()
        };
        match host.user.as_deref().map(str::trim).filter(|u| !u.is_empty()) {
            Some(user) => format!("{user}@{destination}"),
            None => destination.to_owned(),
        }
    }

    /// Builds common `-o` / `-i` transport options for `ssh`, `sftp`, and `scp`.
    pub fn ssh_common_options(&self, host: &HostSpec, channel: TransportChannel) -> Vec<String> {
        let mut args = vec![
            "-o".to_owned(),
            format!("ConnectTimeout={}", self.config.connect_timeout_secs),
        ];

        match self.host_key_policy_for(host) {
            Some(policy) => {
                if let Some(opt_val) = policy.ssh_option_value() {
                    args.push("-o".to_owned());
                    args.push(format!("StrictHostKeyChecking={opt_val}"));
                }
            }
            None => {
                let fallback = self.config.strict_host_key_checking.trim();
                if !fallback.is_empty() {
                    args.push("-o".to_owned());
                    args.push(format!("StrictHostKeyChecking={fallback}"));
                }
            }
        }

        args.extend([
            "-o".to_owned(),
            format!(
                "ServerAliveInterval={}",
                self.config.server_alive_interval_secs
            ),
            "-o".to_owned(),
            format!(
                "ServerAliveCountMax={}",
                self.config.server_alive_count_max
            ),
        ]);

        if channel == TransportChannel::Batch {
            args.push("-o".to_owned());
            args.push("BatchMode=yes".to_owned());
        }

        if let Some(socket_path) = self.socket_path(host, channel) {
            args.push("-o".to_owned());
            args.push("ControlMaster=auto".to_owned());
            args.push("-o".to_owned());
            args.push(format!("ControlPersist={}", self.config.control_persist_secs));
            args.push("-o".to_owned());
            args.push(format!("ControlPath={}", socket_path.to_string_lossy()));
        }

        if let Some(jump) = host
            .proxy_jump
            .as_deref()
            .map(str::trim)
            .filter(|j| !j.is_empty())
        {
            args.push("-o".to_owned());
            args.push(format!("ProxyJump={jump}"));
        }

        if let Some(identity) = host
            .identity_file
            .as_deref()
            .map(str::trim)
            .filter(|i| !i.is_empty())
        {
            args.push("-i".to_owned());
            args.push(expand_tilde(identity));
        }

        args
    }

    /// Builds a minimal fallback [`HostSpec`] from a bare [`HostId`] (with `port = 0` so
    /// OpenSSH inherits `Port`, `User`, `IdentityFile`, and `ProxyJump` from `~/.ssh/config`).
    pub fn minimal_host_spec(host: &HostId) -> HostSpec {
        let alias = host.as_str().to_owned();
        HostSpec {
            id: host.clone(),
            name: alias.clone(),
            alias: alias.clone(),
            hostname: alias,
            port: 0,
            user: None,
            identity_file: None,
            os: OsKind::Unknown,
            default_dir: None,
            source: HostSource::SshConfig,
            proxy_jump: None,
        }
    }

    /// Formats a safe POSIX or Windows `cd` prefix for a remote working directory,
    /// returning `None` when `cwd` is empty.
    pub fn format_remote_cd_prefix(os: OsKind, cwd: &str) -> Option<String> {
        let trimmed = cwd.trim();
        if trimmed.is_empty() {
            return None;
        }
        if os == OsKind::Windows {
            let win_cwd = trimmed
                .trim_start_matches('/')
                .replace('\\', "/")
                .replace(['"', '\r', '\n', '\0'], "");
            if win_cwd.is_empty() {
                None
            } else {
                Some(format!("cd /d \"{win_cwd}\""))
            }
        } else if trimmed == "~" || trimmed == "~/" {
            Some("cd \"$HOME\"".to_owned())
        } else if let Some(sub) = trimmed.strip_prefix("~/") {
            let clean_sub = sub.trim_start_matches('/');
            if clean_sub.is_empty() {
                Some("cd \"$HOME\"".to_owned())
            } else {
                Some(format!("cd \"$HOME\"/{}", shell_quote_posix(clean_sub)))
            }
        } else if trimmed.starts_with('-') {
            Some(format!("cd -- {}", shell_quote_posix(trimmed)))
        } else {
            Some(format!("cd {}", shell_quote_posix(trimmed)))
        }
    }

    /// Formats the remote login-shell command used when launching an interactive SSH shell
    /// rooted in `remote_cwd` (`None` when no cwd override is requested).
    pub fn format_remote_login_shell_command(
        os: OsKind,
        remote_cwd: Option<&str>,
    ) -> Option<String> {
        let cd = remote_cwd.and_then(|d| Self::format_remote_cd_prefix(os, d))?;
        if os == OsKind::Windows {
            Some(format!("{cd} && cmd"))
        } else {
            Some(format!("{cd} && exec ${{SHELL:-/bin/sh}} -l"))
        }
    }

    /// Formats a remote command that optionally changes into `remote_cwd`, unsets variables in
    /// `unset_env`, applies `extra_env`, and executes `program` with `program_args`.
    ///
    /// Designed for launching native interactive coding agent CLIs over `ssh -tt` on both
    /// POSIX (macOS/Linux) and Windows OpenSSH hosts.
    pub fn format_remote_program_command(
        os: OsKind,
        remote_cwd: Option<&str>,
        program: &str,
        program_args: &[String],
        extra_env: &[(String, String)],
        unset_env: &[&str],
    ) -> String {
        let cd_prefix = remote_cwd.and_then(|d| Self::format_remote_cd_prefix(os, d));
        if os == OsKind::Windows {
            let mut segments = Vec::new();
            if let Some(cd) = cd_prefix {
                segments.push(cd);
            }
            for key in unset_env {
                if is_valid_env_key(key) {
                    segments.push(format!("set \"{key}=\""));
                }
            }
            for (key, val) in extra_env {
                if is_valid_env_key(key) {
                    let clean_val = val.replace(['"', '\r', '\n', '\0'], "");
                    segments.push(format!("set \"{key}={clean_val}\""));
                }
            }
            let mut cmd_parts = vec![quote_windows_arg(program)];
            for arg in program_args {
                cmd_parts.push(quote_windows_arg(arg));
            }
            segments.push(cmd_parts.join(" "));
            segments.join(" && ")
        } else {
            let mut env_prefix = Vec::new();
            for key in unset_env {
                if is_valid_env_key(key) {
                    env_prefix.push(format!("{key}="));
                }
            }
            for (key, val) in extra_env {
                if is_valid_env_key(key) {
                    env_prefix.push(format!("{key}={}", shell_quote_posix(val)));
                }
            }
            let mut exec_parts = Vec::with_capacity(program_args.len() + 2);
            exec_parts.push("exec".to_owned());
            exec_parts.push(shell_quote_posix(program));
            for arg in program_args {
                exec_parts.push(shell_quote_posix(arg));
            }
            let launch = if env_prefix.is_empty() {
                exec_parts.join(" ")
            } else {
                format!("{} {}", env_prefix.join(" "), exec_parts.join(" "))
            };
            match cd_prefix {
                Some(cd) => format!("{cd} && {launch}"),
                None => launch,
            }
        }
    }

    /// Builds `ssh` arguments for non-interactive remote command execution (`Batch` socket).
    pub fn build_ssh_exec_args(&self, host: &HostSpec, remote_command: &str) -> Vec<String> {
        let mut args = self.ssh_common_options(host, TransportChannel::Batch);
        args.push("-T".to_owned());
        if host.port != 0 {
            args.push("-p".to_owned());
            args.push(host.port.to_string());
        }
        args.push(Self::ssh_target(host));
        args.push(remote_command.to_owned());
        args
    }

    /// Builds `ssh` arguments for non-interactive batch execution accepting an optional `HostSpec`.
    pub fn build_ssh_exec_args_for_host(
        &self,
        host: &HostId,
        host_spec: Option<&HostSpec>,
        remote_command: &str,
    ) -> Vec<String> {
        match host_spec {
            Some(spec) => self.build_ssh_exec_args(spec, remote_command),
            None => {
                let fallback = Self::minimal_host_spec(host);
                self.build_ssh_exec_args(&fallback, remote_command)
            }
        }
    }

    /// Builds `ssh` arguments for an interactive terminal session (`Interactive` socket, `-t`).
    pub fn build_ssh_interactive_args(
        &self,
        host: &HostSpec,
        remote_cwd: Option<&str>,
    ) -> Vec<String> {
        let mut args = self.ssh_common_options(host, TransportChannel::Interactive);
        args.push("-t".to_owned());
        if host.port != 0 {
            args.push("-p".to_owned());
            args.push(host.port.to_string());
        }
        args.push(Self::ssh_target(host));

        if let Some(cmd) = Self::format_remote_login_shell_command(host.os, remote_cwd) {
            args.push(cmd);
        }

        args
    }

    /// Builds `ssh -tt` PTY arguments using the **Interactive** ControlMaster socket,
    /// `ControlPersist`, `ServerAliveInterval`/`ServerAliveCountMax`, `Port`, `IdentityFile`,
    /// `ProxyJump`, and per-host `SshHostKeyPolicy` options.
    ///
    /// - When `remote_command` is `Some(cmd)` (non-empty), wraps it with `remote_cwd` if provided.
    /// - When `remote_command` is `None`, launches an interactive login shell in `remote_cwd`.
    pub fn build_ssh_pty_args(
        &self,
        host: &HostSpec,
        remote_cwd: Option<&str>,
        remote_command: Option<&str>,
    ) -> Vec<String> {
        let mut args = vec!["-tt".to_owned()];
        args.extend(self.ssh_common_options(host, TransportChannel::Interactive));
        if host.port != 0 {
            args.push("-p".to_owned());
            args.push(host.port.to_string());
        }
        args.push(Self::ssh_target(host));

        if let Some(cmd) = remote_command.map(str::trim).filter(|c| !c.is_empty()) {
            let effective = match remote_cwd.and_then(|d| Self::format_remote_cd_prefix(host.os, d))
            {
                Some(cd) => format!("{cd} && {cmd}"),
                None => cmd.to_owned(),
            };
            args.push(effective);
        } else if let Some(shell_cmd) = Self::format_remote_login_shell_command(host.os, remote_cwd)
        {
            args.push(shell_cmd);
        }

        args
    }

    /// Builds `ssh -tt` PTY arguments accepting an optional `HostSpec` (falling back to
    /// [`Self::minimal_host_spec`] when only a [`HostId`] alias is known).
    pub fn build_ssh_pty_args_for_host(
        &self,
        host: &HostId,
        host_spec: Option<&HostSpec>,
        remote_cwd: Option<&str>,
        remote_command: Option<&str>,
    ) -> Vec<String> {
        match host_spec {
            Some(spec) => self.build_ssh_pty_args(spec, remote_cwd, remote_command),
            None => {
                let fallback = Self::minimal_host_spec(host);
                self.build_ssh_pty_args(&fallback, remote_cwd, remote_command)
            }
        }
    }

    /// Builds `ssh -tt` PTY arguments to execute an interactive remote program (such as a native
    /// coding agent CLI) inside `remote_cwd` with safe environment variable and argument quoting.
    pub fn build_ssh_pty_program_args(
        &self,
        host: &HostSpec,
        remote_cwd: Option<&str>,
        program: &str,
        program_args: &[String],
        extra_env: &[(String, String)],
        unset_env: &[&str],
    ) -> Vec<String> {
        let remote_cmd = Self::format_remote_program_command(
            host.os,
            remote_cwd,
            program,
            program_args,
            extra_env,
            unset_env,
        );
        self.build_ssh_pty_args(host, None, Some(&remote_cmd))
    }

    /// Convenience variant of [`Self::build_ssh_pty_program_args`] accepting an optional `HostSpec`.
    #[allow(clippy::too_many_arguments)]
    pub fn build_ssh_pty_program_args_for_host(
        &self,
        host: &HostId,
        host_spec: Option<&HostSpec>,
        remote_cwd: Option<&str>,
        program: &str,
        program_args: &[String],
        extra_env: &[(String, String)],
        unset_env: &[&str],
    ) -> Vec<String> {
        match host_spec {
            Some(spec) => self.build_ssh_pty_program_args(
                spec,
                remote_cwd,
                program,
                program_args,
                extra_env,
                unset_env,
            ),
            None => {
                let fallback = Self::minimal_host_spec(host);
                self.build_ssh_pty_program_args(
                    &fallback,
                    remote_cwd,
                    program,
                    program_args,
                    extra_env,
                    unset_env,
                )
            }
        }
    }

    /// Builds `sftp` arguments for a persistent SFTP batch pipeline (`Batch` socket).
    pub fn build_sftp_args(&self, host: &HostSpec) -> Vec<String> {
        let mut args = self.ssh_common_options(host, TransportChannel::Batch);
        if host.port != 0 {
            args.push("-P".to_owned());
            args.push(host.port.to_string());
        }
        args.push("-b".to_owned());
        args.push("-".to_owned());
        args.push(Self::ssh_target(host));
        args
    }

    /// Builds `ssh -O check` arguments to test whether a ControlMaster socket is alive.
    pub fn build_control_check_args(
        &self,
        host: &HostSpec,
        channel: TransportChannel,
    ) -> Option<Vec<String>> {
        let sock = self.socket_path(host, channel)?;
        Some(vec![
            "-O".to_owned(),
            "check".to_owned(),
            "-S".to_owned(),
            sock.to_string_lossy().into_owned(),
            Self::ssh_target(host),
        ])
    }

    /// Builds `ssh -O exit` arguments to gracefully close a ControlMaster socket.
    pub fn build_control_exit_args(
        &self,
        host: &HostSpec,
        channel: TransportChannel,
    ) -> Option<Vec<String>> {
        let sock = self.socket_path(host, channel)?;
        Some(vec![
            "-O".to_owned(),
            "exit".to_owned(),
            "-S".to_owned(),
            sock.to_string_lossy().into_owned(),
            Self::ssh_target(host),
        ])
    }
}

/// Safely single-quotes a string for POSIX shells (`sh`/`bash`/`zsh`).
pub fn shell_quote_posix(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 2);
    out.push('\'');
    for ch in input.chars() {
        if ch == '\'' {
            out.push_str("'\"'\"'");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

fn is_valid_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn quote_windows_arg(input: &str) -> String {
    let clean: String = input
        .chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '\0'))
        .collect();
    if !clean.is_empty()
        && clean
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '/' | '\\' | ':'))
    {
        return clean;
    }
    let mut out = String::with_capacity(clean.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in clean.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}
