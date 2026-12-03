//! Cross-platform path normalization, `ResourceId` helpers, and atomic file I/O.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use aexus_contract::{HostId, ResourceId};

static ATOMIC_TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Normalizes a local filesystem path across macOS, Linux, and Windows into a
/// canonical forward-slash representation without requiring the path to exist on disk.
///
/// Handles:
/// - Backslash to forward-slash conversion
/// - Windows extended-length prefixes (`\\?\C:\...`, `\\?\UNC\server\share`)
/// - Leading slash before Windows drive letters (`/C:/...` -> `C:/...`)
/// - Uppercase Windows drive letters (`c:/foo` -> `C:/foo`)
/// - UNC paths (`//server/share/...`)
/// - Lexical `.` and `..` resolution and redundant slash collapsing
/// - Stripping trailing slashes (preserving root `/` and drive root `C:/`)
pub fn normalize_local_path(path: impl AsRef<str>) -> String {
    let raw = path.as_ref();
    if raw.is_empty() {
        return String::new();
    }

    let mut s = raw.replace('\\', "/");

    // Strip Windows extended-length prefixes: //?/UNC/server/share or //?/C:/...
    if let Some(rest) = s.strip_prefix("//?/UNC/").or_else(|| s.strip_prefix("//?/unc/")) {
        s = format!("//{rest}");
    } else if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_owned();
    }

    // Handle URI-style /C:/... -> C:/...
    if is_slash_windows_drive(&s) {
        s = s[1..].to_owned();
    }

    // Determine prefix kind: UNC, Windows drive, Unix absolute, or relative.
    let (prefix, remainder, is_absolute) = if let Some(rest) = s.strip_prefix("//") {
        // UNC path: //server/share/...
        let mut parts = rest.split('/').filter(|p| !p.is_empty());
        match (parts.next(), parts.next()) {
            (Some(server), Some(share)) => {
                let tail: Vec<&str> = parts.collect();
                (format!("//{server}/{share}"), tail.join("/"), true)
            }
            (Some(server), None) => (format!("//{server}"), String::new(), true),
            _ => ("/".to_owned(), String::new(), true),
        }
    } else if is_windows_drive(&s) {
        let drive = s.as_bytes()[0].to_ascii_uppercase() as char;
        let rest = s[2..].trim_start_matches('/');
        (format!("{drive}:"), rest.to_owned(), true)
    } else if let Some(stripped) = s.strip_prefix('/') {
        (String::new(), stripped.to_owned(), true)
    } else {
        (String::new(), s, false)
    };

    let mut stack: Vec<&str> = Vec::new();
    for segment in remainder.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if let Some(&last) = stack.last() {
                    if last != ".." {
                        stack.pop();
                    } else if !is_absolute {
                        stack.push("..");
                    }
                } else if !is_absolute {
                    stack.push("..");
                }
            }
            other => stack.push(other),
        }
    }

    let joined = stack.join("/");
    if !prefix.is_empty() {
        if prefix.ends_with(':') {
            // Windows drive root: keep trailing slash for root `C:/`, otherwise `C:/a/b`
            format!("{prefix}/{joined}")
        } else if joined.is_empty() {
            prefix
        } else {
            format!("{prefix}/{joined}")
        }
    } else if is_absolute {
        if joined.is_empty() {
            "/".to_owned()
        } else {
            format!("/{joined}")
        }
    } else if joined.is_empty() {
        ".".to_owned()
    } else {
        joined
    }
}

/// Normalizes a POSIX remote path (e.g., over SSH/SFTP).
///
/// Converts backslashes to `/`, collapses duplicate slashes, resolves `.` and `..`,
/// preserves leading `/` or `~/`, and strips trailing slashes (except `/` and `~/`).
pub fn normalize_remote_path(path: impl AsRef<str>) -> String {
    let raw = path.as_ref().trim();
    if raw.is_empty() {
        return "/".to_owned();
    }

    let s = raw.replace('\\', "/");

    let (prefix, rest, is_absolute) = if s == "~" || s == "~/" {
        return s;
    } else if let Some(after_tilde) = s.strip_prefix("~/") {
        ("~/", after_tilde, true)
    } else if let Some(after_slash) = s.strip_prefix('/') {
        ("/", after_slash, true)
    } else {
        ("", s.as_str(), false)
    };

    let mut stack: Vec<&str> = Vec::new();
    for segment in rest.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if let Some(&last) = stack.last() {
                    if last != ".." {
                        stack.pop();
                    } else if !is_absolute {
                        stack.push("..");
                    }
                } else if !is_absolute {
                    stack.push("..");
                }
            }
            other => stack.push(other),
        }
    }

    let joined = stack.join("/");
    match prefix {
        "/" => {
            if joined.is_empty() {
                "/".to_owned()
            } else {
                format!("/{joined}")
            }
        }
        "~/" => {
            if joined.is_empty() {
                "~/".to_owned()
            } else {
                format!("~/{joined}")
            }
        }
        _ => {
            if joined.is_empty() {
                ".".to_owned()
            } else {
                joined
            }
        }
    }
}

/// Constructs a local [`ResourceId`] with a normalized path.
pub fn local_resource(path: impl AsRef<Path>) -> ResourceId {
    let normalized = normalize_local_path(path.as_ref().to_string_lossy());
    ResourceId::local(normalized)
}

/// Constructs a remote [`ResourceId`] with a normalized POSIX path.
pub fn remote_resource(host: impl Into<HostId>, path: impl AsRef<str>) -> ResourceId {
    ResourceId::remote(host, normalize_remote_path(path))
}

/// Converts a local [`ResourceId`] into a [`PathBuf`]. Returns `None` for remote resources.
pub fn resource_to_local_path(resource: &ResourceId) -> Option<PathBuf> {
    if resource.is_local() {
        Some(PathBuf::from(&resource.path))
    } else {
        None
    }
}

/// Joins a base path and a relative path and normalizes the result using forward slashes.
pub fn join_normalized(base: &str, rel: &str) -> String {
    let rel_clean = rel.replace('\\', "/");
    let rel_trimmed = rel_clean.trim_start_matches('/');
    if rel_trimmed.is_empty() || rel_trimmed == "." {
        return normalize_local_path(base);
    }
    let base_norm = normalize_local_path(base);
    if base_norm.is_empty() || base_norm == "." {
        normalize_local_path(rel_trimmed)
    } else if base_norm.ends_with('/') {
        normalize_local_path(format!("{base_norm}{rel_trimmed}"))
    } else {
        normalize_local_path(format!("{base_norm}/{rel_trimmed}"))
    }
}

/// Computes a display-friendly relative path with forward slashes from `root` to `path`.
/// If `path` is not under `root`, returns the normalized `path`.
pub fn relative_display_path(root: impl AsRef<Path>, path: impl AsRef<Path>) -> String {
    relative_display_str(
        &root.as_ref().to_string_lossy(),
        &path.as_ref().to_string_lossy(),
    )
}

/// String version of [`relative_display_path`] operating purely on normalized paths.
pub fn relative_display_str(root: &str, path: &str) -> String {
    let norm_root = normalize_local_path(root);
    let norm_path = normalize_local_path(path);

    if norm_root.is_empty() {
        return norm_path;
    }

    let root_trimmed = norm_root.trim_end_matches('/');
    if norm_path == root_trimmed || norm_path == norm_root {
        return ".".to_owned();
    }

    let prefix_with_slash = format!("{root_trimmed}/");
    if let Some(rel) = norm_path.strip_prefix(&prefix_with_slash) {
        return rel.to_owned();
    }

    // Handle Windows drive-letter case insensitivity if paths differ only in case on prefix.
    if is_windows_drive(&norm_root)
        && is_windows_drive(&norm_path)
        && norm_path.len() > prefix_with_slash.len()
        && norm_path[..prefix_with_slash.len()].eq_ignore_ascii_case(&prefix_with_slash)
    {
        return norm_path[prefix_with_slash.len()..].to_owned();
    }

    norm_path
}

/// Reads an entire file as UTF-8 text.
pub fn read_file_string(path: impl AsRef<Path>) -> io::Result<String> {
    fs::read_to_string(path)
}

/// Reads an entire file as raw bytes.
pub fn read_file_bytes(path: impl AsRef<Path>) -> io::Result<Vec<u8>> {
    fs::read(path)
}

/// Atomically writes `bytes` to `path` by writing to a sibling temporary file,
/// syncing it to disk, and renaming it into place. Creates parent directories if missing.
pub fn write_file_atomic(path: impl AsRef<Path>, bytes: impl AsRef<[u8]>) -> io::Result<()> {
    let target_buf: PathBuf = if fs::symlink_metadata(path.as_ref())
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        fs::canonicalize(path.as_ref()).unwrap_or_else(|_| path.as_ref().to_path_buf())
    } else {
        path.as_ref().to_path_buf()
    };
    let target = target_buf.as_path();
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    fs::create_dir_all(parent)?;

    #[cfg(unix)]
    let existing_perms = fs::metadata(target).ok().map(|m| m.permissions());

    let file_name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_owned());
    let seq = ATOMIC_TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let tmp_path = parent.join(format!(".{file_name}.aexus-tmp.{pid}.{seq}"));

    let write_result = (|| -> io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(bytes.as_ref())?;
        file.sync_all()?;
        #[cfg(unix)]
        if let Some(perms) = existing_perms {
            let _ = fs::set_permissions(&tmp_path, perms);
        }
        Ok(())
    })();

    if let Err(err) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    match fs::rename(&tmp_path, target) {
        Ok(()) => Ok(()),
        Err(err) => {
            // On Windows, fs::rename may fail if target already exists.
            #[cfg(windows)]
            {
                if target.exists() {
                    let _ = fs::remove_file(target);
                    if fs::rename(&tmp_path, target).is_ok() {
                        return Ok(());
                    }
                }
            }
            let _ = fs::remove_file(&tmp_path);
            Err(err)
        }
    }
}

/// Atomically writes UTF-8 text to `path`.
pub fn write_string_atomic(path: impl AsRef<Path>, content: &str) -> io::Result<()> {
    write_file_atomic(path, content.as_bytes())
}

/// Formats an absolute local path concisely for UI display by shortening the current user's
/// home directory prefix to `~` (matching legacy `formatProjectDisplayPath`).
pub fn compact_home_path(path: &str) -> String {
    let norm = normalize_local_path(path);
    let home_os = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    if let Some(home) = home_os {
        let home_norm = normalize_local_path(home.to_string_lossy());
        let home_trimmed = home_norm.trim_end_matches('/');
        if !home_trimmed.is_empty() {
            if norm == home_trimmed {
                return "~".to_owned();
            }
            let prefix = format!("{home_trimmed}/");
            if let Some(rest) = norm.strip_prefix(&prefix) {
                return format!("~/{rest}");
            }
        }
    }
    norm
}

fn is_windows_drive(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'/')
}

fn is_slash_windows_drive(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
        && (bytes.len() == 3 || bytes[3] == b'/')
}
