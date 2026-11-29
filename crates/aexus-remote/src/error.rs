use thiserror::Error;

/// Error type for all remote SSH/SFTP, host catalog, and transport operations.
#[derive(Debug, Error)]
pub enum RemoteError {
    #[error("remote host not found: {0}")]
    HostNotFound(String),

    #[error("local resource is not handled by remote transport: {0}")]
    LocalResourceUnsupported(String),

    #[error("invalid remote path: {0}")]
    InvalidRemotePath(String),

    #[error("failed to parse SSH config: {0}")]
    SshConfigParse(String),

    #[error("remote command `{command}` failed with exit code {exit_code}: {stderr}")]
    CommandFailed {
        command: String,
        exit_code: i32,
        stderr: String,
    },

    #[error("remote operation `{operation}` timed out after {timeout_ms}ms")]
    Timeout { operation: String, timeout_ms: u64 },

    #[error("SFTP protocol error: {0}")]
    SftpProtocol(String),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("UTF-8 decoding error: {0}")]
    Utf8(#[from] std::string::FromUtf8Error),

    #[error("{0}")]
    Other(String),
}

pub type RemoteResult<T> = Result<T, RemoteError>;
