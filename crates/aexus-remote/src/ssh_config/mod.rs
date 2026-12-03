//! OpenSSH `~/.ssh/config` recursive parser, pasted SSH CLI command parser,
//! and cross-platform OS / Linux distribution flavor inference.

pub mod command;
pub mod os_infer;
pub mod parser;

pub use command::{ParsedSshCommand, format_ssh_command_preview, parse_ssh_command_str};
pub use os_infer::{LinuxDistroFlavor, detect_distro_flavor, infer_os_kind, sanitize_ssh_alias};
pub use parser::{
    default_ssh_config_path, expand_tilde, load_ssh_config_hosts, parse_ssh_config_str,
};
