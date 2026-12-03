//! Git worktree management (`git worktree list/add/remove`) and fast macOS APFS `clonefile` CoW duplication.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use aexus_contract::WorktreeInfo;
use anyhow::{Context, Result, bail};

use crate::git::with_repo_mutation_lock;
use crate::path::normalize_local_path;

/// Strategy used by [`clone_directory_cow`] when duplicating a scratch/template directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloneMethod {
    /// macOS APFS Copy-on-Write via `libc::clonefile`.
    ApfsClonefile,
    /// Cross-platform recursive filesystem copy fallback.
    RecursiveCopy,
}

/// Manages Git worktrees for a local repository.
#[derive(Debug, Clone)]
pub struct WorktreeManager {
    repo_root: PathBuf,
}

impl WorktreeManager {
    pub fn new(repo_root: impl AsRef<Path>) -> Self {
        Self {
            repo_root: repo_root.as_ref().to_path_buf(),
        }
    }

    pub fn repo_root(&self) -> &Path {
        &self.repo_root
    }

    /// Lists all worktrees in this repository by parsing `git worktree list --porcelain`.
    pub fn list_worktrees(&self) -> Result<Vec<WorktreeInfo>> {
        let output = Command::new("git")
            .env("LC_ALL", "C")
            .args(["--no-optional-locks", "-c", "core.quotePath=false"])
            .arg("-C")
            .arg(&self.repo_root)
            .args(["worktree", "list", "--porcelain"])
            .output()
            .with_context(|| {
                format!(
                    "failed to invoke git worktree list in {}",
                    self.repo_root.display()
                )
            })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            bail!("git worktree list failed: {}", stderr.trim());
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        Ok(parse_worktree_porcelain(&stdout))
    }

    /// Non-blocking async wrapper around [`WorktreeManager::list_worktrees`] so UI views
    /// never block the main thread on a `git worktree list` subprocess.
    pub async fn list_worktrees_async(repo_root: PathBuf) -> Result<Vec<WorktreeInfo>> {
        tokio::task::spawn_blocking(move || Self::new(repo_root).list_worktrees())
            .await
            .context("list_worktrees_async blocking task failed")?
    }

    /// Creates a new git worktree at `target_path`.
    ///
    /// - If `branch` is `Some(name)` and `create_branch` is `true`, runs `git worktree add -b <name> <target_path> [start_point]`.
    /// - If `branch` is `Some(name)` and `create_branch` is `false`, runs `git worktree add <target_path> <name>`.
    /// - If `branch` is `None`, runs `git worktree add --detach <target_path> [start_point]`.
    pub fn create_worktree(
        &self,
        target_path: impl AsRef<Path>,
        branch: Option<&str>,
        create_branch: bool,
        start_point: Option<&str>,
    ) -> Result<WorktreeInfo> {
        let target = target_path.as_ref();
        let target_arg = safe_git_path_arg(target);
        let mut args: Vec<std::ffi::OsString> = vec!["worktree".into(), "add".into()];

        match (branch, create_branch) {
            (Some(b), true) => {
                args.push("-b".into());
                args.push(b.into());
                args.push(target_arg);
                if let Some(sp) = start_point {
                    args.push(sp.into());
                }
            }
            (Some(b), false) => {
                args.push(target_arg);
                args.push(b.into());
            }
            (None, _) => {
                args.push("--detach".into());
                args.push(target_arg);
                if let Some(sp) = start_point {
                    args.push(sp.into());
                }
            }
        }

        with_repo_mutation_lock(&self.repo_root, || {
            crate::git::run_git_with_lock_retry(&self.repo_root, &args, "git worktree add")
                .map(|_| ())
        })?;

        let canonical_target = fs::canonicalize(target)
            .map(|p| normalize_local_path(p.to_string_lossy()))
            .unwrap_or_else(|_| normalize_local_path(target.to_string_lossy()));

        let worktrees = self.list_worktrees()?;
        worktrees
            .into_iter()
            .find(|wt| {
                let wt_canon = fs::canonicalize(&wt.path)
                    .map(|p| normalize_local_path(p.to_string_lossy()))
                    .unwrap_or_else(|_| normalize_local_path(&wt.path));
                wt_canon == canonical_target
            })
            .with_context(|| {
                format!(
                    "created worktree at {} was not reported by git worktree list",
                    target.display()
                )
            })
    }

    /// Removes a git worktree at `target_path`.
    pub fn remove_worktree(&self, target_path: impl AsRef<Path>, force: bool) -> Result<()> {
        let target = target_path.as_ref();
        let mut args: Vec<std::ffi::OsString> = vec!["worktree".into(), "remove".into()];
        if force {
            args.push("--force".into());
        }
        args.push(safe_git_path_arg(target));

        with_repo_mutation_lock(&self.repo_root, || {
            crate::git::run_git_with_lock_retry(&self.repo_root, &args, "git worktree remove")
                .map(|_| ())
        })
    }

    /// Fast Copy-on-Write scratch/template duplication of a directory.
    /// Uses macOS APFS `clonefile` when available, falling back to recursive copy.
    pub fn clone_scratch_template(
        &self,
        src: impl AsRef<Path>,
        dst: impl AsRef<Path>,
    ) -> Result<CloneMethod> {
        clone_directory_cow(src, dst)
    }
}

/// Formats a concise display label for a [`WorktreeInfo`].
///
/// - Attached branch: returns the branch name (e.g. `main`, `feat/worktree`).
/// - Detached HEAD: returns `<basename> @<7-char-sha>` (e.g. `wt-detached @a1b2c3d`).
pub fn format_worktree_label(info: &WorktreeInfo) -> String {
    if !info.is_detached
        && let Some(branch) = info.branch.as_deref().filter(|b| !b.is_empty())
    {
        return branch.to_owned();
    }

    let normalized = normalize_local_path(&info.path);
    let basename = normalized
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("worktree");

    let short_sha: String = info.head_sha.chars().take(7).collect();
    if short_sha.is_empty() {
        basename.to_owned()
    } else {
        format!("{basename} @{short_sha}")
    }
}

/// Parses the output of `git worktree list --porcelain` into [`WorktreeInfo`] records.
///
/// The first stanza is marked `is_main = true`. Detached HEAD worktrees have
/// `is_detached = true` and `branch = None` (use [`format_worktree_label`] for
/// `<basename> @<7-char-sha>` display).
pub fn parse_worktree_porcelain(output: &str) -> Vec<WorktreeInfo> {
    let mut results = Vec::new();
    let mut current_path: Option<String> = None;
    let mut current_head = String::new();
    let mut current_branch: Option<String> = None;
    let mut current_detached = false;

    let flush = |results: &mut Vec<WorktreeInfo>,
                 path: &mut Option<String>,
                 head: &mut String,
                 branch: &mut Option<String>,
                 detached: &mut bool| {
        if let Some(p) = path.take() {
            let is_main = results.is_empty();
            let is_detached = *detached || branch.is_none();
            results.push(WorktreeInfo {
                path: normalize_local_path(p),
                branch: branch.take(),
                head_sha: std::mem::take(head),
                is_main,
                is_detached,
            });
            *detached = false;
        }
    };

    for raw_line in output.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            flush(
                &mut results,
                &mut current_path,
                &mut current_head,
                &mut current_branch,
                &mut current_detached,
            );
            continue;
        }

        if let Some(path) = line.strip_prefix("worktree ") {
            if current_path.is_some() {
                flush(
                    &mut results,
                    &mut current_path,
                    &mut current_head,
                    &mut current_branch,
                    &mut current_detached,
                );
            }
            current_path = Some(unescape_git_quoted_porcelain(path));
        } else if let Some(sha) = line.strip_prefix("HEAD ") {
            current_head = sha.trim().to_owned();
        } else if let Some(branch_ref) = line.strip_prefix("branch ") {
            let unquoted = unescape_git_quoted_porcelain(branch_ref.trim());
            let short = unquoted
                .strip_prefix("refs/heads/")
                .unwrap_or(unquoted.as_str());
            current_branch = Some(short.to_owned());
            current_detached = false;
        } else if line == "detached" {
            current_detached = true;
            current_branch = None;
        }
    }

    flush(
        &mut results,
        &mut current_path,
        &mut current_head,
        &mut current_branch,
        &mut current_detached,
    );

    results
}

fn unescape_git_quoted_porcelain(raw: &str) -> String {
    if raw.len() < 2 || !raw.starts_with('"') || !raw.ends_with('"') {
        return raw.to_owned();
    }
    let inner = &raw[1..raw.len() - 1];
    let bytes = inner.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 1;
            match bytes[i] {
                b'\\' => out.push(b'\\'),
                b'"' => out.push(b'"'),
                b'n' => out.push(b'\n'),
                b'r' => out.push(b'\r'),
                b't' => out.push(b'\t'),
                b'a' => out.push(0x07),
                b'b' => out.push(0x08),
                b'f' => out.push(0x0C),
                b'v' => out.push(0x0B),
                d @ b'0'..=b'7' => {
                    let mut val = (d - b'0') as u32;
                    let mut count = 1usize;
                    while count < 3 && i + 1 < bytes.len() && matches!(bytes[i + 1], b'0'..=b'7') {
                        i += 1;
                        val = (val << 3) | ((bytes[i] - b'0') as u32);
                        count += 1;
                    }
                    out.push((val & 0xFF) as u8);
                }
                other => out.push(other),
            }
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Duplicates a directory (or file) using macOS APFS `clonefile` when available,
/// falling back cleanly to a cross-platform recursive copy on non-APFS volumes,
/// Windows, or Linux.
pub fn clone_directory_cow(src: impl AsRef<Path>, dst: impl AsRef<Path>) -> Result<CloneMethod> {
    let src_path = src.as_ref();
    let dst_path = dst.as_ref();

    if !src_path.exists() {
        bail!("clone source does not exist: {}", src_path.display());
    }
    if dst_path.exists() {
        bail!("clone destination already exists: {}", dst_path.display());
    }
    if let Ok(canon_src) = fs::canonicalize(src_path)
        && let Some(dst_parent) = dst_path.parent().filter(|p| !p.as_os_str().is_empty())
        && let Ok(canon_dst_parent) = fs::canonicalize(dst_parent)
        && canon_dst_parent.starts_with(&canon_src)
    {
        bail!(
            "clone destination {} must not be inside source directory {}",
            dst_path.display(),
            src_path.display()
        );
    }

    if let Some(parent) = dst_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }

    #[cfg(target_os = "macos")]
    {
        if try_macos_clonefile(src_path, dst_path)? {
            return Ok(CloneMethod::ApfsClonefile);
        }
    }

    copy_recursive(src_path, dst_path)?;
    Ok(CloneMethod::RecursiveCopy)
}

#[cfg(target_os = "macos")]
fn try_macos_clonefile(src: &Path, dst: &Path) -> Result<bool> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let src_c = CString::new(src.as_os_str().as_bytes())
        .context("clonefile source path contains NUL byte")?;
    let dst_c = CString::new(dst.as_os_str().as_bytes())
        .context("clonefile destination path contains NUL byte")?;

    // SAFETY: Both pointers are valid NUL-terminated C strings; flags=0 is standard APFS clone.
    let rc = unsafe { libc::clonefile(src_c.as_ptr(), dst_c.as_ptr(), 0) };
    if rc == 0 {
        return Ok(true);
    }

    let err = std::io::Error::last_os_error();
    tracing::debug!(
        "APFS clonefile failed ({err}), falling back to recursive copy: {} -> {}",
        src.display(),
        dst.display()
    );
    Ok(false)
}

fn safe_git_path_arg(path: &Path) -> std::ffi::OsString {
    if !path.is_absolute()
        && path
            .as_os_str()
            .to_str()
            .is_some_and(|s| s.starts_with('-'))
    {
        Path::new(".").join(path).into_os_string()
    } else {
        path.as_os_str().to_owned()
    }
}

fn copy_recursive(src: &Path, dst: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(src)
        .with_context(|| format!("failed to stat {}", src.display()))?;

    if meta.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            let child_src = entry.path();
            let child_dst = dst.join(entry.file_name());
            copy_recursive(&child_src, &child_dst)?;
        }
    } else if meta.file_type().is_symlink() {
        let target = fs::read_link(src)?;
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target, dst)?;
        }
        #[cfg(windows)]
        {
            if target.is_dir() {
                std::os::windows::fs::symlink_dir(&target, dst)?;
            } else {
                std::os::windows::fs::symlink_file(&target, dst)?;
            }
        }
    } else if meta.is_file() {
        fs::copy(src, dst).with_context(|| {
            format!("failed to copy {} -> {}", src.display(), dst.display())
        })?;
    }
    Ok(())
}
