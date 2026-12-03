use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

macro_rules! define_string_id {
    ($(#[$meta:meta])* $name:ident) => {
        $(#[$meta])*
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub String);

        impl $name {
            pub fn new(id: impl Into<String>) -> Self {
                Self(id.into())
            }

            pub fn generate() -> Self {
                Self(Uuid::new_v4().to_string())
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl From<String> for $name {
            fn from(value: String) -> Self {
                Self(value)
            }
        }

        impl From<&str> for $name {
            fn from(value: &str) -> Self {
                Self(value.to_owned())
            }
        }

        impl From<$name> for String {
            fn from(value: $name) -> Self {
                value.0
            }
        }
    };
}

macro_rules! define_u64_id {
    ($(#[$meta:meta])* $name:ident) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub u64);

        impl $name {
            pub const fn new(value: u64) -> Self {
                Self(value)
            }

            pub const fn value(self) -> u64 {
                self.0
            }

            pub const fn next(self) -> Self {
                Self(self.0.saturating_add(1))
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}", self.0)
            }
        }

        impl From<u64> for $name {
            fn from(value: u64) -> Self {
                Self(value)
            }
        }

        impl From<$name> for u64 {
            fn from(value: $name) -> Self {
                value.0
            }
        }
    };
}

define_string_id!(
    /// Unique identifier for a registered workspace folder.
    WorkspaceId
);
define_string_id!(
    /// Unique identifier for a local or remote SSH host.
    HostId
);
define_string_id!(
    /// Unique identifier for an open editor document.
    DocumentId
);
define_string_id!(
    /// Unique identifier for a terminal instance.
    TerminalId
);
define_string_id!(
    /// Unique identifier for an AI coding session.
    SessionId
);
define_string_id!(
    /// Unique identifier for a mountable central surface.
    SurfaceId
);
define_string_id!(
    /// Unique identifier for a diff hunk.
    HunkId
);
define_string_id!(
    /// Unique identifier for a diff review note.
    ReviewNoteId
);

define_u64_id!(
    /// Monotonic layout state revision counter.
    LayoutEpoch
);
define_u64_id!(
    /// Monotonic document content revision counter.
    DocRevision
);

impl HostId {
    pub const LOCAL_ID: &'static str = "local";

    pub fn local() -> Self {
        Self(Self::LOCAL_ID.to_owned())
    }

    pub fn is_local(&self) -> bool {
        self.0 == Self::LOCAL_ID
    }
}

impl Default for HostId {
    fn default() -> Self {
        Self::local()
    }
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum UriParseError {
    #[error("unsupported resource URI scheme: {0}")]
    UnsupportedScheme(String),
    #[error("resource URI is missing a host: {0}")]
    MissingHost(String),
    #[error("resource URI is missing a path: {0}")]
    MissingPath(String),
    #[error("invalid percent-encoding in URI: {0}")]
    InvalidPercentEncoding(String),
}

/// Host-qualified path identifying either a local file (`file://...`)
/// or a remote SSH resource (`aexus-ssh://<host><path>`).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct ResourceId {
    pub host: HostId,
    pub path: String,
}

impl ResourceId {
    pub fn new(host: HostId, path: impl Into<String>) -> Self {
        Self {
            host,
            path: path.into(),
        }
    }

    pub fn local(path: impl Into<String>) -> Self {
        Self {
            host: HostId::local(),
            path: path.into(),
        }
    }

    pub fn remote(host: impl Into<HostId>, path: impl Into<String>) -> Self {
        Self {
            host: host.into(),
            path: path.into(),
        }
    }

    pub fn is_local(&self) -> bool {
        self.host.is_local()
    }

    /// Formats this resource as `file://...` (for local) or `aexus-ssh://<host><path>` (for remote).
    pub fn to_uri(&self) -> String {
        let normalized = self.path.replace('\\', "/");
        let encoded = percent_encode_path(&normalized);
        if self.host.is_local() {
            if encoded.starts_with('/') {
                format!("file://{encoded}")
            } else {
                format!("file:///{encoded}")
            }
        } else if encoded.is_empty() {
            format!("aexus-ssh://{}/", self.host.as_str())
        } else if encoded.starts_with('/') {
            format!("aexus-ssh://{}{encoded}", self.host.as_str())
        } else {
            format!("aexus-ssh://{}/{encoded}", self.host.as_str())
        }
    }

    /// Parses a `file://...` or `aexus-ssh://<host><path>` URI into a `ResourceId`.
    pub fn from_uri(uri: &str) -> Result<Self, UriParseError> {
        if let Some(rest) = uri.strip_prefix("file://") {
            let clean_rest = strip_uri_query_and_fragment(rest);
            let path_part = if clean_rest == "localhost" {
                ""
            } else if let Some(after_localhost) = clean_rest.strip_prefix("localhost/") {
                // Keep leading '/' for `/path`
                &clean_rest[(clean_rest.len() - after_localhost.len() - 1)..]
            } else {
                clean_rest
            };
            if path_part.is_empty() {
                return Err(UriParseError::MissingPath(uri.to_owned()));
            }
            let decoded = percent_decode(path_part)
                .ok_or_else(|| UriParseError::InvalidPercentEncoding(uri.to_owned()))?;
            let path = normalize_windows_drive_prefix(decoded);
            return Ok(Self {
                host: HostId::local(),
                path,
            });
        }

        if let Some(rest) = uri.strip_prefix("aexus-ssh://") {
            let clean_rest = strip_uri_query_and_fragment(rest);
            let (host_part, raw_path) = match clean_rest.find('/') {
                Some(idx) => (&clean_rest[..idx], &clean_rest[idx..]),
                None => (clean_rest, "/"),
            };
            let decoded_host = percent_decode(host_part)
                .ok_or_else(|| UriParseError::InvalidPercentEncoding(uri.to_owned()))?;
            if decoded_host.is_empty() {
                return Err(UriParseError::MissingHost(uri.to_owned()));
            }
            let path = percent_decode(raw_path)
                .ok_or_else(|| UriParseError::InvalidPercentEncoding(uri.to_owned()))?;
            return Ok(Self {
                host: HostId::new(decoded_host),
                path,
            });
        }

        Err(UriParseError::UnsupportedScheme(uri.to_owned()))
    }
}

impl fmt::Display for ResourceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_uri())
    }
}

impl FromStr for ResourceId {
    type Err = UriParseError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::from_uri(s)
    }
}

fn strip_uri_query_and_fragment(s: &str) -> &str {
    match s.find(['?', '#']) {
        Some(idx) => &s[..idx],
        None => s,
    }
}

fn normalize_windows_drive_prefix(path: String) -> String {
    let bytes = path.as_bytes();
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
        path[1..].replace('\\', "/")
    } else if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        path.replace('\\', "/")
    } else {
        path
    }
}

fn percent_encode_path(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '%' | ' ' | '#' | '?' => {
                let byte = ch as u8;
                out.push('%');
                out.push(hex_digit(byte >> 4));
                out.push(hex_digit(byte & 0x0f));
            }
            c if c.is_ascii_control() => {
                let byte = c as u8;
                out.push('%');
                out.push(hex_digit(byte >> 4));
                out.push(hex_digit(byte & 0x0f));
            }
            _ => out.push(ch),
        }
    }
    out
}

fn hex_digit(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        10..=15 => (b'A' + (nibble - 10)) as char,
        _ => '0',
    }
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = from_hex(bytes[i + 1])?;
            let lo = from_hex(bytes[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    Some(
        String::from_utf8(out)
            .unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned()),
    )
}

fn from_hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}
