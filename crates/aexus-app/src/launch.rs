//! CLI launch argument parsing, positional `path:line:col` opening, `aexus-code://` URL
//! decoding, and macOS `NSApplicationActivationPolicy` helpers for zero-popup hidden launches.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use aexus_ui::WorkbenchContext;
use clap::Parser;

#[derive(Debug, Parser)]
#[command(
    name = "aexus-code-gui",
    about = "Aexus Code native GPUI desktop workbench"
)]
pub struct AppArgs {
    /// Override local IPC socket path (Unix domain socket on macOS/Linux, named pipe on Windows).
    #[arg(long)]
    pub socket: Option<String>,

    /// Override SQLite database path (isolated DB for automated tests without touching ~/.aexus-code).
    #[arg(long)]
    pub db: Option<PathBuf>,

    /// Open a workspace directory automatically on startup.
    #[arg(long)]
    pub workspace: Option<PathBuf>,

    /// Launch with the main window hidden and without activating the application.
    #[arg(long)]
    pub hidden: bool,

    /// Do not steal focus / activate the application on launch (useful for automated E2E runs).
    #[arg(long)]
    pub no_activate: bool,

    /// Attach the in-process real-GUI offscreen Metal capture & synthetic input verification harness
    /// (`ui.inspect`, `ui.mouse`, `ui.key`, `ui.resize`, `ui.screenshot` over `--socket`).
    #[arg(long)]
    pub visual_harness: bool,

    /// Optional positional file (`path`, `path:line`, `path:line:col`) or workspace directory paths.
    #[arg(value_name = "PATHS")]
    pub paths: Vec<PathBuf>,
}

/// Parses process CLI arguments while filtering macOS LaunchServices `-psn_*` tokens.
pub fn parse_args() -> AppArgs {
    AppArgs::parse_from(filter_launch_args(std::env::args_os()))
}

/// Filters out macOS LaunchServices `-psn_*` arguments injected when launched from Finder/Launchd.
pub fn filter_launch_args<I>(args: I) -> Vec<OsString>
where
    I: IntoIterator<Item = OsString>,
{
    args.into_iter()
        .filter(|arg| {
            arg.to_str()
                .map(|s| !s.starts_with("-psn_"))
                .unwrap_or(true)
        })
        .collect()
}

fn is_windows_drive_prefix(s: &str) -> bool {
    s.len() == 1 && s.as_bytes()[0].is_ascii_alphabetic()
}

/// Parses a CLI path argument of the form `file_path`, `file_path:line`, or `file_path:line:col`
/// while preserving literal paths on disk that happen to contain colons.
pub fn parse_path_with_line_col(raw: &Path) -> (PathBuf, Option<usize>, Option<usize>) {
    if raw.exists() {
        return (raw.to_path_buf(), None, None);
    }
    let lossy = raw.to_string_lossy();
    let trimmed = lossy.strip_suffix(':').unwrap_or(&lossy);

    if let Some((before_last, last_seg)) = trimmed.rsplit_once(':')
        && !before_last.is_empty()
        && !is_windows_drive_prefix(before_last)
        && let Ok(n_last) = last_seg.parse::<usize>()
    {
        if let Some((base, mid_seg)) = before_last.rsplit_once(':')
            && !base.is_empty()
            && !is_windows_drive_prefix(base)
            && let Ok(n_mid) = mid_seg.parse::<usize>()
            && (Path::new(base).exists() || !Path::new(before_last).exists())
        {
            return (PathBuf::from(base), Some(n_mid.max(1)), Some(n_last.max(1)));
        }
        return (PathBuf::from(before_last), Some(n_last.max(1)), None);
    }

    (raw.to_path_buf(), None, None)
}

/// Opens a CLI positional path entry (workspace directory or file with optional `:line[:col]`).
pub fn open_cli_path_entry(ctx: &WorkbenchContext, raw_path: &Path) {
    let (target_path, line_1based, col_1based) = parse_path_with_line_col(raw_path);
    let resolved = std::fs::canonicalize(&target_path).unwrap_or(target_path);
    if resolved.is_dir() {
        let _ = ctx.open_workspace_folder(&resolved);
    } else if resolved.is_file() {
        if line_1based.is_some() || col_1based.is_some() {
            if let Ok(mut ui) = ctx.ui_state.write() {
                ui.cursor_status.pending_jump_col = col_1based.map(|c| c.max(1));
            }
            let _ = ctx.open_file_at_line(&resolved, Some(line_1based.unwrap_or(1)));
        } else {
            let _ = ctx.open_file(&resolved);
        }
    }
}

fn percent_decode_utf8(encoded: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(encoded.len());
    let raw_bytes = encoded.as_bytes();
    let mut i = 0;
    while i < raw_bytes.len() {
        if raw_bytes[i] == b'%'
            && i + 2 < raw_bytes.len()
            && let (Some(hi), Some(lo)) = (
                (raw_bytes[i + 1] as char).to_digit(16),
                (raw_bytes[i + 2] as char).to_digit(16),
            )
        {
            bytes.push(((hi << 4) | lo) as u8);
            i += 3;
            continue;
        }
        bytes.push(raw_bytes[i]);
        i += 1;
    }
    String::from_utf8(bytes).ok()
}

/// Decodes `file://`, `file://localhost`, `aexus-code://file/...`, or `aexus-code://open?path=...`
/// deep-link URLs into a local filesystem [`PathBuf`] (retaining optional `:line[:col]` suffixes).
pub fn parse_open_url_to_local_path(raw: &str) -> Option<PathBuf> {
    if let Some(query) = raw.strip_prefix("aexus-code://open?") {
        for pair in query.split('&') {
            if let Some(val) = pair.strip_prefix("path=")
                && !val.is_empty()
            {
                return percent_decode_utf8(val).map(PathBuf::from);
            }
        }
        return None;
    }

    let stripped = raw
        .strip_prefix("file://localhost")
        .or_else(|| raw.strip_prefix("file://"))
        .or_else(|| raw.strip_prefix("aexus-code://file"));
    let encoded = match stripped {
        Some(rest) if !rest.is_empty() => rest,
        None if raw.starts_with('/') => raw,
        _ => return None,
    };
    percent_decode_utf8(encoded).map(PathBuf::from)
}

#[cfg(target_os = "macos")]
pub const NS_APPLICATION_ACTIVATION_POLICY_REGULAR: isize = 0;
#[cfg(target_os = "macos")]
pub const NS_APPLICATION_ACTIVATION_POLICY_ACCESSORY: isize = 1;

/// Sets macOS `NSApplication.activationPolicy` so `--hidden` runs as an Accessory process
/// with zero Dock icon flash and zero focus steal.
#[cfg(target_os = "macos")]
pub fn set_macos_activation_policy(policy: isize) {
    use std::ffi::{c_char, c_void};

    #[link(name = "AppKit", kind = "framework")]
    unsafe extern "C" {}

    #[link(name = "objc")]
    unsafe extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(str: *const c_char) -> *const c_void;
        fn objc_msgSend();
    }

    // SAFETY: Standard AppKit `+[GPUIApplication sharedApplication]` + `setActivationPolicy:`
    // invoked on the main thread. Using `GPUIApplication` first ensures AppKit's singleton `NSApp`
    // is ALWAYS instantiated as GPUI's subclass (with its `platform` ivar) rather than raw `NSApplication`.
    unsafe {
        let mut cls = objc_getClass(c"GPUIApplication".as_ptr());
        if cls.is_null() {
            cls = objc_getClass(c"NSApplication".as_ptr());
        }
        if cls.is_null() {
            return;
        }
        let shared_sel = sel_registerName(c"sharedApplication".as_ptr());
        let msg_send_id: unsafe extern "C" fn(*mut c_void, *const c_void) -> *mut c_void =
            std::mem::transmute(objc_msgSend as *const ());
        let ns_app = msg_send_id(cls, shared_sel);
        if ns_app.is_null() {
            return;
        }
        let policy_sel = sel_registerName(c"setActivationPolicy:".as_ptr());
        let msg_send_policy: unsafe extern "C" fn(*mut c_void, *const c_void, isize) -> bool =
            std::mem::transmute(objc_msgSend as *const ());
        let _ = msg_send_policy(ns_app, policy_sel, policy);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_macos_launch_services_psn_args_and_parses_visual_harness() {
        let raw = vec![
            OsString::from("aexus-code-gui"),
            OsString::from("-psn_0_123456"),
            OsString::from("--hidden"),
            OsString::from("--no-activate"),
            OsString::from("--visual-harness"),
            OsString::from("--socket"),
            OsString::from("/tmp/test.sock"),
            OsString::from("--db"),
            OsString::from("/tmp/test.db"),
        ];
        let parsed = AppArgs::parse_from(filter_launch_args(raw));
        assert!(parsed.hidden);
        assert!(parsed.no_activate);
        assert!(parsed.visual_harness);
        assert_eq!(parsed.socket.as_deref(), Some("/tmp/test.sock"));
        assert_eq!(parsed.db, Some(PathBuf::from("/tmp/test.db")));
        assert!(parsed.workspace.is_none());
    }

    #[test]
    fn parses_file_path_with_optional_line_and_column() {
        assert_eq!(
            parse_path_with_line_col(Path::new("/tmp/nonexistent_sample.rs")),
            (PathBuf::from("/tmp/nonexistent_sample.rs"), None, None)
        );
        assert_eq!(
            parse_path_with_line_col(Path::new("/tmp/nonexistent_sample.rs:42")),
            (PathBuf::from("/tmp/nonexistent_sample.rs"), Some(42), None)
        );
        assert_eq!(
            parse_path_with_line_col(Path::new("/tmp/nonexistent_sample.rs:42:17")),
            (
                PathBuf::from("/tmp/nonexistent_sample.rs"),
                Some(42),
                Some(17)
            )
        );
        assert_eq!(
            parse_path_with_line_col(Path::new("/tmp/nonexistent_sample.rs:42:")),
            (PathBuf::from("/tmp/nonexistent_sample.rs"), Some(42), None)
        );
        assert_eq!(
            parse_path_with_line_col(Path::new("C:\\repo\\main.rs:12:4")),
            (PathBuf::from("C:\\repo\\main.rs"), Some(12), Some(4))
        );
    }

    #[test]
    fn decodes_file_and_aexus_code_urls() {
        assert_eq!(
            parse_open_url_to_local_path("file:///tmp/my%20file.rs"),
            Some(PathBuf::from("/tmp/my file.rs"))
        );
        assert_eq!(
            parse_open_url_to_local_path("aexus-code://file/tmp/demo%20proj/lib.rs:10:2"),
            Some(PathBuf::from("/tmp/demo proj/lib.rs:10:2"))
        );
        assert_eq!(
            parse_open_url_to_local_path("aexus-code://open?path=%2Ftmp%2Fworkspace"),
            Some(PathBuf::from("/tmp/workspace"))
        );
        assert_eq!(parse_open_url_to_local_path("https://example.com"), None);
    }
}
