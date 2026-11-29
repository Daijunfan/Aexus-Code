use std::fs;
use std::path::PathBuf;

use aexus_contract::{HostSpec, OsKind};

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

/// Builds OpenSSH `ssh`, `sftp`, and `scp` argument lists with separate interactive vs. batch
/// ControlMaster sockets on Unix and a clean non-multiplexed fallback on Windows.
#[derive(Debug, Clone)]
pub struct ControlMasterBuilder {
    config: ControlMasterConfig,
}

impl Default for ControlMasterBuilder {
    fn default() -> Self {
        Self::new(ControlMasterConfig::default())
    }
}

impl ControlMasterBuilder {
    pub fn new(config: ControlMasterConfig) -> Self {
        Self { config }
    }

    pub fn config(&self) -> &ControlMasterConfig {
        &self.config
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
    pub fn ensure_ctl_dir(&self, host: &HostSpec, channel: TransportChannel) -> RemoteResult<()> {
        let Some(sock) = self.socket_path(host, channel) else {
            return Ok(());
        };
        if let Some(dir) = sock.parent() {
            fs::create_dir_all(dir)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
            }
        }
        Ok(())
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
            "-o".to_owned(),
            format!(
                "StrictHostKeyChecking={}",
                self.config.strict_host_key_checking
            ),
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
        ];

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

    /// Builds `ssh` arguments for an interactive terminal session (`Interactive` socket).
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

        if let Some(cwd) = remote_cwd.map(str::trim).filter(|c| !c.is_empty()) {
            if host.os == OsKind::Windows {
                let win_cwd = cwd.trim_start_matches('/');
                args.push(format!("cd /d \"{}\" && cmd", win_cwd.replace('"', "")));
            } else {
                args.push(format!(
                    "cd {} && exec ${{SHELL:-/bin/sh}} -l",
                    shell_quote_posix(cwd)
                ));
            }
        }

        args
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
