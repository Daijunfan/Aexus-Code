use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::ids::HostId;

const fn default_ssh_port() -> u16 {
    22
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[error("unknown OS kind: {0}")]
pub struct ParseOsKindError(pub String);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OsKind {
    MacOs,
    Linux,
    Ubuntu,
    Debian,
    Kali,
    Windows,
    #[default]
    Unknown,
}

impl OsKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MacOs => "macos",
            Self::Linux => "linux",
            Self::Ubuntu => "ubuntu",
            Self::Debian => "debian",
            Self::Kali => "kali",
            Self::Windows => "windows",
            Self::Unknown => "unknown",
        }
    }

    /// Resolves an `OsKind` from an OS or distro hint string (e.g., `uname -a` or `/etc/os-release`).
    pub fn detect_from_hint(hint: &str) -> Self {
        let lower = hint.to_ascii_lowercase();
        if lower.contains("windows") || lower.contains("win32") || lower.contains("win64") {
            Self::Windows
        } else if lower.contains("macos") || lower.contains("darwin") || lower.contains("osx") {
            Self::MacOs
        } else if lower.contains("kali") {
            Self::Kali
        } else if lower.contains("ubuntu") {
            Self::Ubuntu
        } else if lower.contains("debian") {
            Self::Debian
        } else if lower.contains("linux") {
            Self::Linux
        } else {
            Self::Unknown
        }
    }
}

impl fmt::Display for OsKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for OsKind {
    type Err = ParseOsKindError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "macos" | "darwin" | "osx" => Ok(Self::MacOs),
            "linux" => Ok(Self::Linux),
            "ubuntu" => Ok(Self::Ubuntu),
            "debian" => Ok(Self::Debian),
            "kali" | "kali-linux" => Ok(Self::Kali),
            "windows" | "win32" | "win64" => Ok(Self::Windows),
            "unknown" => Ok(Self::Unknown),
            _ => Err(ParseOsKindError(s.to_owned())),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostSource {
    #[default]
    User,
    SshConfig,
    LegacyImport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostSpec {
    pub id: HostId,
    pub alias: String,
    pub name: String,
    pub hostname: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    pub user: Option<String>,
    pub identity_file: Option<String>,
    #[serde(default)]
    pub os: OsKind,
    pub default_dir: Option<String>,
    #[serde(default)]
    pub source: HostSource,
    pub proxy_jump: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostProbeResult {
    pub host: HostId,
    pub reachable: bool,
    pub latency_ms: Option<u64>,
    pub os_detected: Option<OsKind>,
    pub remote_home: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteExecResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
}
