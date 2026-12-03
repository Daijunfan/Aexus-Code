//! Off-thread, non-blocking external URL, file manager, and application launchers.
//!
//! All OS subprocess invocations run inside a detached background thread using `.spawn()`
//! (never `.status()`), guaranteeing zero UI-thread stalls across macOS, Windows, and Linux.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Validates that `url` uses an allowlisted external scheme (`http://`, `https://`, `mailto:`)
/// and contains no ASCII control characters or flag-injection prefix.
pub fn is_safe_external_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7F)
    {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
    {
        return !rest.is_empty() && !rest.starts_with('/');
    }
    if let Some(rest) = lower.strip_prefix("mailto:") {
        return !rest.is_empty();
    }
    false
}

/// Opens `url` in the system default browser/handler off-thread without blocking the UI.
///
/// Returns `true` if the URL passed validation and was dispatched to a background thread.
pub fn open_url(url: impl Into<String>) -> bool {
    let raw = url.into();
    let trimmed = raw.trim().to_owned();
    if !is_safe_external_url(&trimmed) {
        return false;
    }
    std::thread::spawn(move || {
        if let Ok(mut child) = spawn_open_url(&trimmed) {
            let _ = child.wait();
        }
    });
    true
}

/// Opens a known local thread through the Codex desktop application's registered protocol.
pub fn open_codex_thread(thread_id: uuid::Uuid) {
    std::thread::spawn(move || {
        if let Ok(mut child) = spawn_open_url(&format!("codex://threads/{thread_id}")) {
            let _ = child.wait();
        }
    });
}

/// Reveals `path` in the native OS file manager (Finder on macOS, Explorer on Windows,
/// default file manager on Linux) off-thread without blocking the UI.
///
/// Returns `true` if `path` is non-empty and was dispatched to a background thread.
pub fn reveal_in_file_manager(path: impl AsRef<Path>) -> bool {
    let path_buf = path.as_ref().to_path_buf();
    if path_buf.as_os_str().is_empty() {
        return false;
    }
    std::thread::spawn(move || {
        if let Ok(mut child) = spawn_reveal_path(&path_buf) {
            let _ = child.wait();
        }
    });
    true
}

/// Opens `path` in an external application (or the OS default application when `app_name` is `None`)
/// off-thread without blocking the UI.
///
/// Returns `true` if `path` is non-empty and was dispatched to a background thread.
pub fn open_in_external_app(path: impl AsRef<Path>, app_name: Option<&str>) -> bool {
    let path_buf = path.as_ref().to_path_buf();
    if path_buf.as_os_str().is_empty() {
        return false;
    }
    let app = app_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    std::thread::spawn(move || {
        if let Ok(mut child) = spawn_open_path(&path_buf, app.as_deref()) {
            let _ = child.wait();
        }
    });
    true
}

fn configure_detached(cmd: &mut Command) -> &mut Command {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
}

fn spawn_open_url(url: &str) -> std::io::Result<std::process::Child> {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        cmd.arg("--").arg(url);
        configure_detached(&mut cmd).spawn()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut cmd = Command::new("xdg-open");
        cmd.arg(url);
        configure_detached(&mut cmd).spawn()
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start", "", url]);
        configure_detached(&mut cmd).spawn()
    }
}

fn spawn_reveal_path(path: &PathBuf) -> std::io::Result<std::process::Child> {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        cmd.arg("-R").arg(path);
        configure_detached(&mut cmd).spawn()
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("explorer");
        if path.is_dir() {
            cmd.arg(path);
        } else {
            let mut arg = std::ffi::OsString::from("/select,");
            arg.push(path.as_os_str());
            cmd.arg(arg);
        }
        configure_detached(&mut cmd).spawn()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let target = if path.is_dir() {
            path.as_path()
        } else {
            path.parent().unwrap_or_else(|| path.as_path())
        };
        let mut cmd = Command::new("xdg-open");
        cmd.arg(target);
        configure_detached(&mut cmd).spawn()
    }
}

fn spawn_open_path(path: &PathBuf, app_name: Option<&str>) -> std::io::Result<std::process::Child> {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        if let Some(app) = app_name {
            cmd.arg("-a").arg(app);
        }
        cmd.arg(path);
        configure_detached(&mut cmd).spawn()
    }
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start", ""]);
        if let Some(app) = app_name {
            cmd.arg(app);
        }
        cmd.arg(path);
        configure_detached(&mut cmd).spawn()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut cmd = if let Some(app) = app_name {
            Command::new(app)
        } else {
            Command::new("xdg-open")
        };
        cmd.arg(path);
        configure_detached(&mut cmd).spawn()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_external_url_schemes_safely() {
        assert!(is_safe_external_url("https://github.com/Daijunfan/Aexus-Code"));
        assert!(is_safe_external_url("http://localhost:3000/test"));
        assert!(is_safe_external_url("mailto:dev@example.com"));
        assert!(!is_safe_external_url(""));
        assert!(!is_safe_external_url("file:///etc/passwd"));
        assert!(!is_safe_external_url("javascript:alert(1)"));
        assert!(!is_safe_external_url("-a Calculator"));
        assert!(!is_safe_external_url("https://example.com\nrm -rf /"));
        assert!(!is_safe_external_url("https:///no-host"));
    }

    #[test]
    fn rejects_empty_paths_without_spawning() {
        assert!(!open_url("not-a-url"));
        assert!(!reveal_in_file_manager(""));
        assert!(!open_in_external_app("", None));
    }
}
