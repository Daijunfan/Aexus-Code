//! Persistent OpenSSH SFTP worker pool, remote path normalization, and `ls`/probe parsers.

pub mod paths;
pub mod pool;

pub use paths::{
    is_windows_drive_path, join_remote_path, normalize_display_path, normalize_sftp_path,
    parse_probe_output, parse_sftp_ls_output, quote_sftp_arg,
};
pub use pool::SftpPool;
