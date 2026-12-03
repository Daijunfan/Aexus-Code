//! Remote POSIX / Windows OpenSSH path normalization, SFTP argument quoting,
//! `ls -la` output parsing, and single-roundtrip host probe parsing.

use aexus_contract::{FileEntry, OsKind};

/// Returns `true` if `path` looks like a Windows drive-qualified path (`C:/...`, `C:\...`, `/C:/...`).
pub fn is_windows_drive_path(path: &str) -> bool {
    let b = path.as_bytes();
    (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
        || (b.len() >= 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':')
}

/// Normalizes a remote path for OpenSSH SFTP commands.
///
/// - Converts `\` to `/`.
/// - Windows drive paths like `C:/Users/dev` become `/C:/Users/dev` (canonical for Windows OpenSSH SFTP).
/// - Collapses repeated slashes while preserving leading `/`.
pub fn normalize_sftp_path(path: &str, os: OsKind) -> String {
    let replaced = path.trim().replace('\\', "/");
    if replaced.is_empty() || (os != OsKind::Windows && replaced == "~") {
        return if os == OsKind::Windows {
            "/".to_owned()
        } else {
            ".".to_owned()
        };
    }
    if os != OsKind::Windows
        && let Some(sub) = replaced.strip_prefix("~/")
    {
        let clean = collapse_slashes(sub);
        return if clean.is_empty() {
            ".".to_owned()
        } else {
            clean
        };
    }

    let bytes = replaced.as_bytes();
    let with_leading = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        format!("/{replaced}")
    } else {
        replaced
    };

    collapse_slashes(&with_leading)
}

/// Normalizes a remote path for display / `FileEntry.path` / `ResourceId.path`.
///
/// - On Windows (or drive paths), converts `/C:/Users/dev` -> `C:/Users/dev`.
/// - On POSIX, keeps `/home/user/dev`.
pub fn normalize_display_path(path: &str, os: OsKind) -> String {
    let replaced = collapse_slashes(&path.trim().replace('\\', "/"));
    if os == OsKind::Windows || is_windows_drive_path(&replaced) {
        let bytes = replaced.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            return replaced[1..].to_owned();
        }
    }
    replaced
}

/// Joins a remote directory path and child filename cleanly for POSIX or Windows OpenSSH.
pub fn join_remote_path(base: &str, name: &str, os: OsKind) -> String {
    let clean_base = normalize_display_path(base, os);
    let clean_name = name.trim_matches('/').trim_matches('\\');
    if clean_base.is_empty() || clean_base == "." {
        return clean_name.to_owned();
    }
    if clean_base.ends_with('/') {
        format!("{clean_base}{clean_name}")
    } else {
        format!("{clean_base}/{clean_name}")
    }
}

fn collapse_slashes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_slash = false;
    for ch in input.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
            }
            prev_slash = true;
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    if out.len() > 1 && out.ends_with('/') {
        let bytes = out.as_bytes();
        let is_drive_root =
            (bytes.len() == 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
                || (bytes.len() == 4
                    && bytes[0] == b'/'
                    && bytes[1].is_ascii_alphabetic()
                    && bytes[2] == b':');
        if !is_drive_root {
            out.pop();
        }
    }
    out
}

/// Rejects remote/local SFTP batch arguments containing newline, carriage return, or NUL bytes
/// (which could inject batch commands or `!shell` escapes into `sftp -b -`).
pub(crate) fn validate_sftp_path(path: &str) -> crate::error::RemoteResult<()> {
    if path.chars().any(|c| matches!(c, '\n' | '\r' | '\0')) {
        return Err(crate::error::RemoteError::InvalidRemotePath(
            "SFTP path must not contain CR, LF, or NUL characters".to_owned(),
        ));
    }
    Ok(())
}

/// Quotes a path argument for OpenSSH `sftp` batch commands (`"..."` escaping `"` and `\`).
pub fn quote_sftp_arg(arg: &str) -> String {
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    for ch in arg.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' | '\r' | '\0' => {}
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

/// Parses OpenSSH `sftp` `ls -la` output lines into [`FileEntry`] items.
///
/// Handles POSIX and Windows OpenSSH `sftp` listings, symlinks (`name -> target`),
/// and filenames containing spaces. Skips `.` and `..` entries.
pub fn parse_sftp_ls_output(output: &str, base_dir: &str, os: OsKind) -> Vec<FileEntry> {
    let mut entries = Vec::new();

    for raw_line in output.lines() {
        let line = raw_line.trim_end();
        if line.is_empty()
            || line.starts_with("sftp>")
            || line.starts_with("total ")
            || line.starts_with("SFTP protocol version")
        {
            continue;
        }

        let Some(entry) = parse_ls_line(line, base_dir, os) else {
            continue;
        };
        if entry.name == "." || entry.name == ".." {
            continue;
        }
        entries.push(entry);
    }

    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
    entries
}

fn parse_ls_line(line: &str, base_dir: &str, os: OsKind) -> Option<FileEntry> {
    let first_char = line.chars().next()?;
    if !matches!(first_char, '-' | 'd' | 'l' | 'b' | 'c' | 'p' | 's') {
        return None;
    }
    let is_dir = first_char == 'd';
    let is_symlink = first_char == 'l';

    let mut cols: Vec<(usize, usize)> = Vec::with_capacity(9);
    let bytes = line.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && cols.len() < 8 {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if start < i {
            cols.push((start, i));
        }
    }
    if cols.len() < 8 {
        return None;
    }

    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }

    let size = line[cols[4].0..cols[4].1].parse::<u64>().unwrap_or(0);
    let raw_name = &line[i..];
    let listed_path = if is_symlink {
        raw_name
            .split_once(" -> ")
            .map(|(path, _)| path)
            .unwrap_or(raw_name)
    } else {
        raw_name
    };
    // OpenSSH includes the queried directory prefix when listing a named path;
    // strip any trailing directory separator so entries like `src/` are never dropped.
    let trimmed_listed = if os == OsKind::Windows {
        listed_path.trim_end_matches(['/', '\\'])
    } else {
        listed_path.trim_end_matches('/')
    };
    let name = if os == OsKind::Windows {
        trimmed_listed.rsplit(['/', '\\']).next()?
    } else {
        trimmed_listed.rsplit('/').next()?
    };

    if name.is_empty() {
        return None;
    }

    Some(FileEntry {
        path: join_remote_path(base_dir, name, os),
        name: name.to_owned(),
        is_dir,
        size,
        modified_ms: None,
        git_status: None,
    })
}

/// Parses the output of our single-roundtrip SSH probe into `(Option<OsKind>, Option<String>)`.
pub fn parse_probe_output(stdout: &str) -> (Option<OsKind>, Option<String>) {
    let mut uname_line = String::new();
    let mut os_release_hints = String::new();
    let mut explicit_os: Option<OsKind> = None;
    let mut remote_home: Option<String> = None;

    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        if let Some(val) = line.strip_prefix("AEXUS_OS=") {
            let detected = OsKind::detect_from_hint(val);
            if detected != OsKind::Unknown {
                explicit_os = Some(detected);
            }
        } else if let Some(val) = line.strip_prefix("AEXUS_UNAME=") {
            uname_line = val.to_owned();
        } else if let Some(val) = line.strip_prefix("AEXUS_HOME=") {
            let trimmed = val.trim();
            if !trimmed.is_empty() && trimmed != "%USERPROFILE%" {
                remote_home = Some(trimmed.replace('\\', "/"));
            }
        } else if line.starts_with("ID=") || line.starts_with("PRETTY_NAME=") {
            os_release_hints.push(' ');
            os_release_hints.push_str(line);
        }
    }

    let os_detected = explicit_os.or_else(|| {
        let combined = format!("{os_release_hints} {uname_line}");
        let detected = OsKind::detect_from_hint(&combined);
        if detected != OsKind::Unknown {
            Some(detected)
        } else {
            let lower = combined.to_ascii_lowercase();
            if ["mingw", "msys", "cygwin"].iter().any(|w| lower.contains(w)) {
                Some(OsKind::Windows)
            } else if [
                "rocky", "alma", "arch", "alpine", "fedora", "centos", "rhel", "suse", "nixos",
                "gentoo",
            ]
            .iter()
            .any(|d| lower.contains(d))
            {
                Some(OsKind::Linux)
            } else {
                None
            }
        }
    });

    (os_detected, remote_home)
}
