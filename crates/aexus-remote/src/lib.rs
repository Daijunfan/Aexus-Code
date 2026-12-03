//! Zero-server SSH/SFTP remote cloud host engine (`aexus-ssh://`) using system OpenSSH
//! ControlMaster multiplexing, persistent SFTP pipelining, SWR caching, and `~/.ssh/config`
//! parsing. Zero GPUI dependencies; clean macOS/Linux + Windows support.

pub mod cache;
pub mod catalog;
pub mod control_master;
pub mod error;
pub mod service;
pub mod sftp;
pub mod ssh_config;

pub const CRATE_NAME: &str = "aexus-remote";

pub use cache::{CacheLookup, DEFAULT_FRESH_TTL, DEFAULT_STALE_TTL, RemoteCache, SwrCache};
pub use catalog::HostCatalog;
pub use control_master::{
    ControlMasterBuilder, ControlMasterConfig, SshHostKeyPolicy, TransportChannel,
    shell_quote_posix,
};
pub use error::{RemoteError, RemoteResult};
pub use service::RemoteService;
pub use sftp::{
    SftpPool, is_windows_drive_path, join_remote_path, normalize_display_path, normalize_sftp_path,
    parse_probe_output, parse_sftp_ls_output, quote_sftp_arg,
};
pub use ssh_config::{
    LinuxDistroFlavor, ParsedSshCommand, default_ssh_config_path, detect_distro_flavor,
    expand_tilde, format_ssh_command_preview, infer_os_kind, load_ssh_config_hosts,
    parse_ssh_command_str, parse_ssh_config_str, sanitize_ssh_alias,
};

#[cfg(test)]
mod tests;
