//! Fast `.gitignore`-aware directory listing enriched with `git status --porcelain=v1`
//! and `O(1)` pre-indexed ancestor folder status bubbling.

use std::fs;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use aexus_contract::{FileEntry, GitFileStatus};
use anyhow::{Context, Result};
use ignore::WalkBuilder;

use crate::git::resolve_git_admin_dir;
use crate::path::{normalize_local_path, relative_display_path};

/// Default TTL for [`git_status_map_cached`] to avoid redundant `git status` subprocesses
/// during rapid multi-folder tree refreshes.
pub const DEFAULT_GIT_STATUS_CACHE_TTL: Duration = Duration::from_millis(250);
const MAX_GIT_STATUS_CACHE_ENTRIES: usize = 32;

#[derive(Clone)]
struct CachedGitStatus {
    computed_at: Instant,
    index_mtime_ns: Option<u128>,
    head_mtime_ns: Option<u128>,
    map: HashMap<String, GitFileStatus>,
}

static GIT_STATUS_CACHE: OnceLock<Mutex<HashMap<String, CachedGitStatus>>> = OnceLock::new();
static GIT_STATUS_INFLIGHT: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();

fn status_cache() -> &'static Mutex<HashMap<String, CachedGitStatus>> {
    GIT_STATUS_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn inflight_lock_for_key(key: &str) -> Arc<Mutex<()>> {
    let reg = GIT_STATUS_INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()));
    let mut map = reg.lock().unwrap_or_else(|e| e.into_inner());
    if map.len() > 64 {
        map.retain(|_, v| Arc::strong_count(v) > 1);
    }
    Arc::clone(
        map.entry(key.to_owned())
            .or_insert_with(|| Arc::new(Mutex::new(()))),
    )
}

/// Lists files and subdirectories under `root` (optionally scoped to `rel_dir`)
/// up to `depth` levels deep (`1` = immediate children, `0` = unlimited).
///
/// Honors `.gitignore` via `ignore::WalkBuilder`, skips `.git` and atomic temporary files,
/// enriches each file and parent folder with `git status --porcelain=v1` in `O(1)` per entry,
/// and sorts folders-first alphabetically.
pub fn list_directory(
    root: impl AsRef<Path>,
    rel_dir: Option<&str>,
    depth: usize,
) -> Result<Vec<FileEntry>> {
    list_directory_with_git(root, rel_dir, depth, true)
}

/// Non-blocking async wrapper around [`list_directory_with_git`] running on `tokio::task::spawn_blocking`.
pub async fn list_directory_async(
    root: PathBuf,
    rel_dir: Option<String>,
    depth: usize,
    include_git_status: bool,
) -> Result<Vec<FileEntry>> {
    tokio::task::spawn_blocking(move || {
        list_directory_with_git(&root, rel_dir.as_deref(), depth, include_git_status)
    })
    .await
    .context("list_directory_async blocking task failed")?
}

/// Same as [`list_directory`], allowing callers to toggle git status enrichment.
pub fn list_directory_with_git(
    root: impl AsRef<Path>,
    rel_dir: Option<&str>,
    depth: usize,
    include_git_status: bool,
) -> Result<Vec<FileEntry>> {
    let root_path = root.as_ref();
    let target_dir = match rel_dir.map(str::trim).filter(|s| !s.is_empty() && *s != ".") {
        Some(rel) => root_path.join(rel),
        None => root_path.to_path_buf(),
    };

    if !target_dir.exists() {
        anyhow::bail!("directory does not exist: {}", target_dir.display());
    }

    let git_map = if include_git_status {
        git_status_map_cached(root_path, DEFAULT_GIT_STATUS_CACHE_TTL)
    } else {
        HashMap::new()
    };
    let dir_git_map = if git_map.is_empty() {
        HashMap::new()
    } else {
        build_dir_git_status_map(&git_map)
    };

    let mut builder = WalkBuilder::new(&target_dir);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .parents(true)
        .ignore(true)
        .follow_links(false)
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            name != ".git" && name != ".DS_Store" && name != "Thumbs.db" && !is_atomic_temp_name(&name)
        });

    if depth > 0 {
        builder.max_depth(Some(depth));
    }

    let mut entries = Vec::new();
    for result in builder.build() {
        let dir_entry = match result {
            Ok(e) => e,
            Err(err) => {
                tracing::debug!("skipping unreadable entry: {err}");
                continue;
            }
        };

        if dir_entry.depth() == 0 {
            continue;
        }

        let entry_path = dir_entry.path();
        let is_dir = dir_entry
            .file_type()
            .map(|ft| ft.is_dir())
            .unwrap_or(false);

        let (size, modified_ms) = if is_dir {
            (0, None)
        } else {
            let metadata = dir_entry.metadata().ok();
            let size = metadata.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified_ms = metadata
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64);
            (size, modified_ms)
        };

        let name = dir_entry.file_name().to_string_lossy().into_owned();
        let rel_path = fast_relative_display_path(root_path, entry_path);
        let git_status = lookup_git_status_fast(&git_map, &dir_git_map, &rel_path, is_dir);

        entries.push(FileEntry {
            path: rel_path,
            name,
            is_dir,
            size,
            modified_ms,
            git_status,
        });
    }

    sort_entries(&mut entries);
    Ok(entries)
}

/// Runs `git status --porcelain=v1 -z` inside `root` and returns a map of
/// normalized relative paths -> [`GitFileStatus`].
///
/// Returns an empty map if `root` is not inside a git repository or if `git` fails.
pub fn git_status_map(root: impl AsRef<Path>) -> HashMap<String, GitFileStatus> {
    let root_ref = root.as_ref();
    let prefix = Command::new("git")
        .env("LC_ALL", "C")
        .arg("-C")
        .arg(root_ref)
        .args(["--no-optional-locks", "rev-parse", "--show-prefix"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| {
            let s = String::from_utf8_lossy(&o.stdout)
                .trim_end_matches(['\r', '\n'])
                .replace('\\', "/");
            if s.is_empty() || s.ends_with('/') {
                s
            } else {
                format!("{s}/")
            }
        })
        .unwrap_or_default();

    let output = Command::new("git")
        .env("LC_ALL", "C")
        .arg("-C")
        .arg(root_ref)
        .args([
            "--no-optional-locks",
            "-c",
            "core.quotePath=false",
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--ignored=matching",
        ])
        .output();

    let Ok(output) = output else {
        return HashMap::new();
    };
    if !output.status.success() {
        return HashMap::new();
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let raw_map = parse_git_status_porcelain_z(&stdout);
    let map = if prefix.is_empty() {
        raw_map
    } else {
        raw_map
            .into_iter()
            .filter_map(|(k, v)| {
                k.strip_prefix(&prefix)
                    .filter(|s| !s.is_empty())
                    .map(|s| (s.to_owned(), v))
            })
            .collect()
    };

    let git_admin = resolve_git_admin_dir(root_ref);
    let idx_mtime = git_admin.as_ref().and_then(|d| file_mtime_ns(&d.join("index")));
    let head_mtime = git_admin.as_ref().and_then(|d| file_mtime_ns(&d.join("HEAD")));

    // Opportunistically refresh cache entry so `git_status_map_cached` benefits too.
    let key = normalize_local_path(root_ref.to_string_lossy());
    if !key.is_empty() {
        let mut cache = status_cache().lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= MAX_GIT_STATUS_CACHE_ENTRIES && !cache.contains_key(&key) {
            cache.clear();
        }
        cache.insert(
            key,
            CachedGitStatus {
                computed_at: Instant::now(),
                index_mtime_ns: idx_mtime,
                head_mtime_ns: head_mtime,
                map: map.clone(),
            },
        );
    }

    map
}

/// Returns a short-TTL cached [`git_status_map`] for `root` (invalidated automatically when
/// `ttl` elapses or `.git/index` / `.git/HEAD` mtime changes), coalescing concurrent cache
/// misses per workspace root via a per-key singleflight mutex.
pub fn git_status_map_cached(root: impl AsRef<Path>, ttl: Duration) -> HashMap<String, GitFileStatus> {
    let root_ref = root.as_ref();
    let key = normalize_local_path(root_ref.to_string_lossy());
    let git_admin = resolve_git_admin_dir(root_ref);
    let idx_mtime = git_admin.as_ref().and_then(|d| file_mtime_ns(&d.join("index")));
    let head_mtime = git_admin.as_ref().and_then(|d| file_mtime_ns(&d.join("HEAD")));

    if key.is_empty() {
        return git_status_map(root_ref);
    }

    {
        let cache = status_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = cache.get(&key)
            && hit.computed_at.elapsed() <= ttl
            && hit.index_mtime_ns == idx_mtime
            && hit.head_mtime_ns == head_mtime
        {
            return hit.map.clone();
        }
    }

    let flight = inflight_lock_for_key(&key);
    let _guard = flight.lock().unwrap_or_else(|e| e.into_inner());
    let idx_mtime_after = git_admin.as_ref().and_then(|d| file_mtime_ns(&d.join("index")));
    let head_mtime_after = git_admin.as_ref().and_then(|d| file_mtime_ns(&d.join("HEAD")));
    {
        let cache = status_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = cache.get(&key)
            && hit.computed_at.elapsed() <= ttl
            && hit.index_mtime_ns == idx_mtime_after
            && hit.head_mtime_ns == head_mtime_after
        {
            return hit.map.clone();
        }
    }

    git_status_map(root_ref)
}

/// Explicitly invalidates any cached git status snapshot for `root` as well as any
/// ancestor or subdirectory cache keys within the same workspace/repository tree.
pub fn invalidate_git_status_cache(root: impl AsRef<Path>) {
    let root_ref = root.as_ref();
    let mut keys = Vec::with_capacity(2);
    let raw_key = normalize_local_path(root_ref.to_string_lossy());
    if !raw_key.is_empty() {
        keys.push(raw_key);
    }
    if let Ok(canon) = fs::canonicalize(root_ref) {
        let canon_key = normalize_local_path(canon.to_string_lossy());
        if !canon_key.is_empty() && !keys.contains(&canon_key) {
            keys.push(canon_key);
        }
    }
    if keys.is_empty() {
        return;
    }
    let mut cache = status_cache().lock().unwrap_or_else(|e| e.into_inner());
    cache.retain(|cached_key, _| {
        !keys.iter().any(|k| {
            cached_key == k
                || cached_key
                    .strip_prefix(k.trim_end_matches('/'))
                    .is_some_and(|rest| rest.starts_with('/'))
                || k.strip_prefix(cached_key.trim_end_matches('/'))
                    .is_some_and(|rest| rest.starts_with('/'))
        })
    });
}

/// Pre-indexes ancestor directory relative paths -> highest-priority descendant [`GitFileStatus`]
/// in `O(N * depth)` time so directory tree rendering performs `O(1)` hash lookups.
///
/// Matches VS Code Explorer semantics: `Ignored` files do not taint non-ignored parent folders,
/// while `Conflicted > Modified > Renamed > Deleted > Added > Untracked` bubble up to every ancestor.
pub fn build_dir_git_status_map(
    file_map: &HashMap<String, GitFileStatus>,
) -> HashMap<String, GitFileStatus> {
    let mut dir_map: HashMap<String, GitFileStatus> = HashMap::new();
    for (rel_path, &status) in file_map {
        if matches!(status, GitFileStatus::Ignored) {
            continue;
        }
        let mut cursor = rel_path.as_str();
        while let Some((parent, _)) = cursor.rsplit_once('/') {
            if parent.is_empty() {
                break;
            }
            dir_map
                .entry(parent.to_owned())
                .and_modify(|existing| {
                    if status_priority(status) > status_priority(*existing) {
                        *existing = status;
                    }
                })
                .or_insert(status);
            cursor = parent;
        }
    }
    dir_map
}

/// Parses NUL-delimited `git status --porcelain=v1 -z` output into a path -> status map.
pub fn parse_git_status_porcelain_z(output: &str) -> HashMap<String, GitFileStatus> {
    let mut map = HashMap::new();
    let mut tokens = output.split('\0').filter(|s| !s.is_empty());

    while let Some(record) = tokens.next() {
        if record.len() < 4 {
            continue;
        }
        let bytes = record.as_bytes();
        if bytes.get(2) != Some(&b' ') || !record.is_char_boundary(3) {
            continue;
        }
        let x = bytes[0] as char;
        let y = bytes[1] as char;
        let path = record[3..].replace('\\', "/");

        // In `-z` mode, rename/copy records are followed by an extra NUL-terminated original path.
        if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            let _orig_path = tokens.next();
        }

        if let Some(status) = classify_porcelain_xy(x, y) {
            let clean_path = path.trim_end_matches('/').to_owned();
            map.insert(clean_path, status);
        }
    }

    map
}

/// Classifies a 2-character `git status --porcelain=v1` XY status code.
pub fn classify_porcelain_xy(x: char, y: char) -> Option<GitFileStatus> {
    match (x, y) {
        ('?', '?') => Some(GitFileStatus::Untracked),
        ('!', '!') => Some(GitFileStatus::Ignored),
        ('U', _) | (_, 'U') | ('A', 'A') | ('D', 'D') => Some(GitFileStatus::Conflicted),
        ('R', _) | (_, 'R') => Some(GitFileStatus::Renamed),
        ('D', _) | (_, 'D') => Some(GitFileStatus::Deleted),
        ('A', _) | (_, 'A') => Some(GitFileStatus::Added),
        ('M', _) | (_, 'M') | ('T', _) | (_, 'T') | ('C', _) | (_, 'C') => {
            Some(GitFileStatus::Modified)
        }
        _ => None,
    }
}

#[inline]
fn lookup_git_status_fast(
    file_map: &HashMap<String, GitFileStatus>,
    dir_map: &HashMap<String, GitFileStatus>,
    rel_path: &str,
    is_dir: bool,
) -> Option<GitFileStatus> {
    if let Some(&direct) = file_map.get(rel_path) {
        return Some(direct);
    }
    if is_dir {
        return dir_map.get(rel_path).copied();
    }
    None
}

const fn status_priority(status: GitFileStatus) -> u8 {
    match status {
        GitFileStatus::Conflicted => 7,
        GitFileStatus::Modified => 6,
        GitFileStatus::Renamed => 5,
        GitFileStatus::Deleted => 4,
        GitFileStatus::Added => 3,
        GitFileStatus::Untracked => 2,
        GitFileStatus::Ignored => 1,
    }
}

fn file_mtime_ns(path: &Path) -> Option<u128> {
    std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_nanos())
}

#[inline]
fn is_atomic_temp_name(name: &str) -> bool {
    name.contains(".aexus-tmp.")
}

/// Sorts entries folders-first, then case-insensitive alphabetically by name,
/// breaking ties by exact name and full relative path.
pub fn sort_entries(entries: &mut [FileEntry]) {
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| cmp_ascii_case_insensitive(&a.name, &b.name))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.path.cmp(&b.path))
    });
}

fn cmp_ascii_case_insensitive(a: &str, b: &str) -> Ordering {
    let mut ai = a.bytes().map(|c| c.to_ascii_lowercase());
    let mut bi = b.bytes().map(|c| c.to_ascii_lowercase());
    loop {
        match (ai.next(), bi.next()) {
            (Some(ac), Some(bc)) => match ac.cmp(&bc) {
                Ordering::Equal => continue,
                ord => return ord,
            },
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (None, None) => return Ordering::Equal,
        }
    }
}

/// Convenience helper returning all non-ignored relative file paths under `root`.
pub fn walk_workspace_files(root: impl AsRef<Path>, max_files: usize) -> Result<Vec<String>> {
    let raw_root = root.as_ref();
    if !raw_root.exists() {
        return Err(anyhow::anyhow!(
            "workspace root does not exist: {}",
            raw_root.display()
        ))
        .context("walk_workspace_files");
    }
    let canonical_root = std::fs::canonicalize(raw_root).unwrap_or_else(|_| raw_root.to_path_buf());
    let root_path = canonical_root.as_path();

    let mut builder = WalkBuilder::new(root_path);
    builder
        .hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .parents(true)
        .ignore(true)
        .follow_links(false)
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            name != ".git"
                && name != "target"
                && name != "node_modules"
                && name != ".DS_Store"
                && name != "Thumbs.db"
                && !is_atomic_temp_name(&name)
        });

    let mut files = Vec::new();
    for result in builder.build() {
        let Ok(entry) = result else {
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        if entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
            files.push(fast_relative_display_path(root_path, entry.path()));
            if max_files > 0 && files.len() >= max_files {
                break;
            }
        }
    }

    files.sort();
    Ok(files)
}

#[inline]
fn fast_relative_display_path(root_path: &Path, entry_path: &Path) -> String {
    if let Ok(rel) = entry_path.strip_prefix(root_path) {
        let s = rel.to_string_lossy();
        if !s.is_empty() {
            return if s.contains('\\') {
                s.replace('\\', "/")
            } else {
                s.into_owned()
            };
        }
    }
    relative_display_path(root_path, entry_path)
}

/// Non-blocking async wrapper around [`walk_workspace_files`] running on `tokio::task::spawn_blocking`.
pub async fn walk_workspace_files_async(root: PathBuf, max_files: usize) -> Result<Vec<String>> {
    tokio::task::spawn_blocking(move || walk_workspace_files(root, max_files))
        .await
        .context("walk_workspace_files_async blocking task failed")?
}
