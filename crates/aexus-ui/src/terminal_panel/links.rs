//! Off-thread terminal URL and file link resolution (**PERF-05**).
//!
//! Guarantees ZERO synchronous `std::fs::metadata` calls on the UI thread and ZERO cache-clear
//! cliffs by caching local file probes in [`aexus_contract::TwoGenCache`] and executing disk
//! metadata checks exclusively via `ctx.tokio_rt.spawn_blocking`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use aexus_contract::{CenterViewKind, HostId, ResourceId, TwoGenCache};

use crate::components::platform_open::{is_safe_external_url, open_url};
use crate::state::{UiRefreshEvent, WorkbenchContext};

const LINK_PROBE_CACHE_CAPACITY: usize = 256;

/// Bounded off-thread file existence resolver and link opener for bottom shell terminals.
#[derive(Clone)]
pub struct TerminalLinkResolver {
    exists_cache: Arc<Mutex<TwoGenCache<String, bool>>>,
    in_flight: Arc<Mutex<HashSet<String>>>,
}

impl Default for TerminalLinkResolver {
    fn default() -> Self {
        Self::new()
    }
}

impl TerminalLinkResolver {
    pub fn new() -> Self {
        Self {
            exists_cache: Arc::new(Mutex::new(TwoGenCache::new(LINK_PROBE_CACHE_CAPACITY))),
            in_flight: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    /// Clears cached existence probes (e.g. when workspace roots change).
    pub fn clear_cache(&self) {
        if let Ok(mut cache) = self.exists_cache.lock() {
            cache.clear();
        }
    }

    /// Non-blocking cache lookup for a canonical local path key.
    pub fn cached_exists(&self, path_key: &str) -> Option<bool> {
        self.exists_cache
            .lock()
            .ok()
            .and_then(|mut cache| cache.get_promote(path_key).copied())
    }

    /// Pre-warms local path existence off-thread without blocking mouse hover or render frames.
    pub fn prefetch_local_candidates(
        &self,
        ctx: &WorkbenchContext,
        term_cwd: Option<&str>,
        raw_path: &str,
    ) {
        let ws_root = ctx
            .current_workspace()
            .filter(|w| w.root.is_local())
            .map(|w| w.root.path);
        let candidates = candidate_local_paths(term_cwd, ws_root.as_deref(), raw_path);
        let missing: Vec<(String, PathBuf)> = candidates
            .into_iter()
            .filter_map(|path| {
                let key = path.to_string_lossy().into_owned();
                if self.cached_exists(&key).is_some() {
                    return None;
                }
                let mut guard = self.in_flight.lock().ok()?;
                if guard.insert(key.clone()) {
                    Some((key, path))
                } else {
                    None
                }
            })
            .collect();

        if missing.is_empty() {
            return;
        }

        let cache = Arc::clone(&self.exists_cache);
        let in_flight = Arc::clone(&self.in_flight);
        ctx.tokio_rt.spawn_blocking(move || {
            for (key, path) in missing {
                let exists = std::fs::metadata(&path).is_ok_and(|m| m.is_file());
                if let Ok(mut c) = cache.lock() {
                    c.insert(key.clone(), exists);
                }
                if let Ok(mut f) = in_flight.lock() {
                    f.remove(&key);
                }
            }
        });
    }

    /// Opens an external HTTP/HTTPS/mailto URL via the shared non-blocking platform opener.
    pub fn open_external_url(url: String) {
        if is_safe_external_url(&url) {
            open_url(url);
        }
    }

    /// Resolves and opens a clicked local or remote SSH `path(:line(:col)?)?` terminal link.
    ///
    /// Local path verification runs strictly on `ctx.tokio_rt.spawn_blocking` with `TwoGenCache`
    /// caching; opening navigates via `ctx.open_file_at_line(...)`.
    pub fn open_file_link(
        &self,
        ctx: Arc<WorkbenchContext>,
        term_host: HostId,
        term_cwd: String,
        raw_path: String,
        line_1based: Option<usize>,
        col_1based: Option<usize>,
    ) {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() || matches!(trimmed, "." | ".." | "~" | "/") {
            return;
        }

        if term_host.is_local() {
            self.open_local_file_link(ctx, term_cwd, trimmed.to_owned(), line_1based, col_1based);
        } else {
            open_remote_file_link(ctx, term_host, term_cwd, trimmed, line_1based, col_1based);
        }
    }

    fn open_local_file_link(
        &self,
        ctx: Arc<WorkbenchContext>,
        term_cwd: String,
        raw_path: String,
        line_1based: Option<usize>,
        col_1based: Option<usize>,
    ) {
        let ws_root = ctx
            .current_workspace()
            .filter(|w| w.root.is_local())
            .map(|w| w.root.path);
        let candidates = candidate_local_paths(
            (!term_cwd.trim().is_empty()).then_some(term_cwd.as_str()),
            ws_root.as_deref(),
            &raw_path,
        );
        if candidates.is_empty() {
            return;
        }

        // Fast path: check TwoGenCache without touching disk.
        let mut all_cached_false = true;
        for cand in &candidates {
            let key = cand.to_string_lossy();
            match self.cached_exists(&key) {
                Some(true) => {
                    open_resolved_local_path(&ctx, cand, line_1based, col_1based);
                    return;
                }
                Some(false) => {}
                None => {
                    all_cached_false = false;
                }
            }
        }
        if all_cached_false {
            ctx.set_status_notice(format!("File not found: {raw_path}"), false);
            return;
        }

        // Slow path: probe candidates off-thread in Tokio's blocking pool (ZERO UI-thread I/O).
        let cache = Arc::clone(&self.exists_cache);
        let ctx_bg = Arc::clone(&ctx);
        ctx.tokio_rt.spawn_blocking(move || {
            let mut found: Option<PathBuf> = None;
            for cand in candidates {
                let key = cand.to_string_lossy().into_owned();
                let cached = cache
                    .lock()
                    .ok()
                    .and_then(|mut c| c.get_promote(&key).copied());
                let exists = match cached {
                    Some(v) => v,
                    None => {
                        let ok = std::fs::metadata(&cand).is_ok_and(|m| m.is_file());
                        if let Ok(mut c) = cache.lock() {
                            c.insert(key, ok);
                        }
                        ok
                    }
                };
                if exists {
                    found = Some(cand);
                    break;
                }
            }

            if let Some(resolved) = found {
                open_resolved_local_path(&ctx_bg, &resolved, line_1based, col_1based);
            } else {
                ctx_bg.set_status_notice(format!("File not found: {raw_path}"), false);
            }
        });
    }
}

fn open_resolved_local_path(
    ctx: &WorkbenchContext,
    path: &Path,
    line_1based: Option<usize>,
    col_1based: Option<usize>,
) {
    if let Some(col) = col_1based
        && let Ok(mut ui) = ctx.ui_state.write()
    {
        ui.cursor_status.pending_jump_col = Some(col.max(1));
    }
    if let Err(err) = ctx.open_file_at_line(path, line_1based) {
        ctx.set_status_notice(format!("Failed to open {}: {err}", path.display()), true);
    }
}

fn open_remote_file_link(
    ctx: Arc<WorkbenchContext>,
    host_id: HostId,
    term_cwd: String,
    raw_path: &str,
    line_1based: Option<usize>,
    col_1based: Option<usize>,
) {
    let ws_root = ctx
        .current_workspace()
        .filter(|w| w.root.host == host_id)
        .map(|w| w.root.path);
    let Some((primary_path, fallback_path)) =
        resolve_remote_file_candidates(&term_cwd, ws_root.as_deref(), raw_path)
    else {
        return;
    };

    let host_str = host_id.as_str().to_owned();
    let primary_res = ResourceId::remote(host_str.as_str(), primary_path.clone());
    let Some(alt_path) = fallback_path else {
        ctx.open_remote_resource_at_line(primary_res, line_1based, col_1based);
        return;
    };

    let fallback_res = ResourceId::remote(host_str.as_str(), alt_path);
    let ctx_bg = Arc::clone(&ctx);
    ctx.tokio_rt.spawn(async move {
        let fetched = match ctx_bg.remote_service.read_text(&primary_res).await {
            Ok(content) => Ok((primary_res, content)),
            Err(first_err) => match ctx_bg.remote_service.read_text(&fallback_res).await {
                Ok(content) => Ok((fallback_res, content)),
                Err(_) => Err(first_err),
            },
        };

        match fetched {
            Ok((opened_res, content)) => {
                let doc_id = ctx_bg.doc_store.open_with_content(opened_res.clone(), content);
                let _ = ctx_bg.doc_store.set_pinned(&doc_id, true);
                let _ = ctx_bg.doc_store.set_active(&doc_id);
                if let Ok(mut ui) = ctx_bg.ui_state.write() {
                    if let Some(col) = col_1based {
                        ui.cursor_status.pending_jump_col = Some(col.max(1));
                    }
                    ui.center_tabs
                        .ensure(crate::state::CenterTabEntry::Document(doc_id.clone()));
                }
                if let Some(line) = line_1based {
                    ctx_bg.set_jump_to_line_request(doc_id, line.max(1));
                }
                if let Ok(mut layout) = ctx_bg.layout.write() {
                    let mem = layout.active_memory_mut();
                    mem.active_center_view = CenterViewKind::Editor;
                    mem.active_tab_uri = Some(opened_res.to_uri());
                    layout.bump_epoch();
                }
                ctx_bg.persist_layout();
                ctx_bg.request_editor_focus();
                ctx_bg.notify_ui(UiRefreshEvent::EditorChanged);
                ctx_bg.notify_ui(UiRefreshEvent::LayoutChanged);
            }
            Err(err) => {
                ctx_bg.set_status_notice(
                    format!("Failed to open remote {primary_path}: {err}"),
                    true,
                );
            }
        }
    });
}

/// Builds deduplicated local candidate paths for a raw terminal path token.
pub fn candidate_local_paths(
    term_cwd: Option<&str>,
    ws_root: Option<&str>,
    raw_path: &str,
) -> Vec<PathBuf> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || matches!(trimmed, "." | ".." | "~" | "/") {
        return Vec::new();
    }

    let expanded = if let Some(sub) = trimmed.strip_prefix("~/")
        && let Some(home) = dirs::home_dir()
    {
        home.join(sub)
    } else {
        PathBuf::from(trimmed)
    };

    let mut out = Vec::with_capacity(2);
    if expanded.is_absolute() {
        out.push(expanded);
        return out;
    }

    if let Some(cwd) = term_cwd.map(str::trim).filter(|s| !s.is_empty()) {
        out.push(Path::new(cwd).join(&expanded));
    }
    if let Some(root) = ws_root.map(str::trim).filter(|s| !s.is_empty()) {
        let joined = Path::new(root).join(&expanded);
        if !out.iter().any(|p| p == &joined) {
            out.push(joined);
        }
    }
    out
}

/// Resolves primary and optional workspace-fallback remote POSIX/Windows paths for an SSH terminal.
pub fn resolve_remote_file_candidates(
    term_cwd: &str,
    ws_root: Option<&str>,
    raw_path: &str,
) -> Option<(String, Option<String>)> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || matches!(trimmed, "." | ".." | "~" | "/") {
        return None;
    }
    if trimmed.starts_with('/') || trimmed.starts_with("~/") || is_windows_drive_like(trimmed) {
        return Some((normalize_remote_path(trimmed), None));
    }

    let rel = trimmed.strip_prefix("./").unwrap_or(trimmed);
    let base_cwd = term_cwd.trim();
    let primary = if base_cwd.is_empty() || base_cwd == "~" {
        normalize_remote_path(&format!("~/{rel}"))
    } else {
        normalize_remote_path(&format!("{}/{rel}", base_cwd.trim_end_matches('/')))
    };

    let fallback = ws_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|wr| {
            if wr == "~" {
                normalize_remote_path(&format!("~/{rel}"))
            } else {
                normalize_remote_path(&format!("{}/{rel}", wr.trim_end_matches('/')))
            }
        })
        .filter(|alt| alt != &primary);

    Some((primary, fallback))
}

/// Returns true when `path` begins with a Windows drive prefix such as `C:\` or `D:/`.
pub fn is_windows_drive_like(path: &str) -> bool {
    let b = path.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// Normalizes POSIX `.` / `..` segments in a remote SSH path while preserving leading `/` or `~/`.
pub fn normalize_remote_path(raw: &str) -> String {
    let cleaned = raw.trim().replace('\\', "/");
    let (prefix, rest) = if let Some(sub) = cleaned.strip_prefix("~/") {
        ("~/", sub)
    } else if let Some(sub) = cleaned.strip_prefix('/') {
        ("/", sub)
    } else {
        ("", cleaned.as_str())
    };

    let mut stack: Vec<&str> = Vec::new();
    for seg in rest.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                if !stack.is_empty() && stack.last() != Some(&"..") {
                    stack.pop();
                } else if prefix.is_empty() {
                    stack.push("..");
                }
            }
            other => stack.push(other),
        }
    }

    if prefix == "/" {
        format!("/{}", stack.join("/"))
    } else if prefix == "~/" {
        if stack.is_empty() {
            "~".to_owned()
        } else {
            format!("~/{}", stack.join("/"))
        }
    } else if stack.is_empty() {
        ".".to_owned()
    } else {
        stack.join("/")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidate_local_paths_deduplicates_and_handles_absolute() {
        let abs = candidate_local_paths(Some("/tmp"), Some("/ws"), "/etc/hosts");
        assert_eq!(abs, vec![PathBuf::from("/etc/hosts")]);

        let rel = candidate_local_paths(Some("/ws"), Some("/ws"), "src/main.rs");
        assert_eq!(rel, vec![PathBuf::from("/ws/src/main.rs")]);

        let two = candidate_local_paths(Some("/ws/sub"), Some("/ws"), "Cargo.toml");
        assert_eq!(
            two,
            vec![
                PathBuf::from("/ws/sub/Cargo.toml"),
                PathBuf::from("/ws/Cargo.toml"),
            ]
        );
    }

    #[test]
    fn remote_path_normalization_and_candidates_work() {
        assert_eq!(normalize_remote_path("/srv/app/../app/./src/lib.rs"), "/srv/app/src/lib.rs");
        assert_eq!(normalize_remote_path("~/proj/./a/../b.rs"), "~/proj/b.rs");
        assert!(is_windows_drive_like("C:\\Users\\dev\\main.rs"));
        assert!(!is_windows_drive_like("/usr/local/bin"));

        let (primary, fallback) =
            resolve_remote_file_candidates("/srv/repo/sub", Some("/srv/repo"), "./lib.rs")
                .expect("remote candidates");
        assert_eq!(primary, "/srv/repo/sub/lib.rs");
        assert_eq!(fallback.as_deref(), Some("/srv/repo/lib.rs"));
    }

    #[test]
    fn off_thread_prefetch_populates_two_gen_cache() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("tokio rt");
        let ctx = WorkbenchContext::for_test(rt.handle().clone());
        let resolver = TerminalLinkResolver::new();

        let dir = std::env::temp_dir().join(format!(
            "aexus-term-link-test-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let existing = dir.join("sample.rs");
        std::fs::write(&existing, "fn main() {}\n").expect("write temp file");
        let existing_key = existing.to_string_lossy().into_owned();
        let missing = dir.join("does_not_exist.rs");
        let missing_key = missing.to_string_lossy().into_owned();

        assert_eq!(resolver.cached_exists(&existing_key), None);
        resolver.prefetch_local_candidates(&ctx, Some(&dir.to_string_lossy()), "sample.rs");
        resolver.prefetch_local_candidates(&ctx, Some(&dir.to_string_lossy()), "does_not_exist.rs");

        for _ in 0..50 {
            if resolver.cached_exists(&existing_key).is_some()
                && resolver.cached_exists(&missing_key).is_some()
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }

        assert_eq!(resolver.cached_exists(&existing_key), Some(true));
        assert_eq!(resolver.cached_exists(&missing_key), Some(false));
        resolver.clear_cache();
        assert_eq!(resolver.cached_exists(&existing_key), None);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
