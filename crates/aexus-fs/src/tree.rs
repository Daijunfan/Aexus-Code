//! Fast `.gitignore`-aware directory listing enriched with `git status --porcelain=v1`.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::time::UNIX_EPOCH;

use aexus_contract::{FileEntry, GitFileStatus};
use anyhow::{Context, Result};
use ignore::WalkBuilder;

use crate::path::relative_display_path;

/// Lists files and subdirectories under `root` (optionally scoped to `rel_dir`)
/// up to `depth` levels deep (`1` = immediate children, `0` = unlimited).
///
/// Honors `.gitignore` via `ignore::WalkBuilder`, skips `.git`, enriches each
/// entry with `git status --porcelain=v1`, and sorts folders-first alphabetically.
pub fn list_directory(
    root: impl AsRef<Path>,
    rel_dir: Option<&str>,
    depth: usize,
) -> Result<Vec<FileEntry>> {
    list_directory_with_git(root, rel_dir, depth, true)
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
        git_status_map(root_path)
    } else {
        HashMap::new()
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
        .filter_entry(|entry| entry.file_name() != ".git");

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

        let metadata = dir_entry.metadata().ok();
        let size = if is_dir {
            0
        } else {
            metadata.as_ref().map(|m| m.len()).unwrap_or(0)
        };
        let modified_ms = metadata
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64);

        let name = dir_entry.file_name().to_string_lossy().into_owned();
        let rel_path = relative_display_path(root_path, entry_path);
        let git_status = lookup_git_status(&git_map, &rel_path, is_dir);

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
    let output = Command::new("git")
        .arg("-C")
        .arg(root.as_ref())
        .args(["status", "--porcelain=v1", "-z", "--untracked-files=all"])
        .output();

    let Ok(output) = output else {
        return HashMap::new();
    };
    if !output.status.success() {
        return HashMap::new();
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_git_status_porcelain_z(&stdout)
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

fn lookup_git_status(
    git_map: &HashMap<String, GitFileStatus>,
    rel_path: &str,
    is_dir: bool,
) -> Option<GitFileStatus> {
    if git_map.is_empty() {
        return None;
    }
    if let Some(&status) = git_map.get(rel_path) {
        return Some(status);
    }
    if !is_dir {
        return None;
    }

    // For directories, propagate the highest-priority descendant status.
    let prefix = format!("{rel_path}/");
    git_map
        .iter()
        .filter(|(k, _)| k.starts_with(&prefix))
        .map(|(_, &status)| status)
        .max_by_key(|s| status_priority(*s))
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
    let root_path = root.as_ref();
    if !root_path.exists() {
        return Err(anyhow::anyhow!(
            "workspace root does not exist: {}",
            root_path.display()
        ))
        .context("walk_workspace_files");
    }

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
            let name = entry.file_name();
            name != ".git" && name != "target" && name != "node_modules"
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
            files.push(relative_display_path(root_path, entry.path()));
            if max_files > 0 && files.len() >= max_files {
                break;
            }
        }
    }

    files.sort();
    Ok(files)
}
