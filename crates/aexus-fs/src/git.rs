//! Unified, fast, safe local Git operations for UI and CLI consumers.
//!
//! All read-only subprocesses pass `--no-optional-locks` so background polling never contends
//! with user-initiated Git mutations. Branch detection reads `.git/HEAD` directly from disk
//! (supporting both normal repos and linked worktrees) without spawning a subprocess.

use std::collections::HashMap;
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use aexus_contract::GitFileStatus;
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use crate::tree::{classify_porcelain_xy, invalidate_git_status_cache};

static GIT_REPO_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
const GIT_LOCK_RETRY_BACKOFF_MS: &[u64] = &[20, 40, 80, 140, 220];

/// A single changed path parsed from `git status --porcelain=v1 -z`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitChangeEntry {
    /// Repository-relative normalized path (`/` separators).
    pub path: String,
    /// Original repository-relative path for renames and copies.
    pub old_path: Option<String>,
    /// Index (staged) status character (`' '`, `'M'`, `'A'`, `'D'`, `'R'`, `'C'`, `'U'`, `'?'`, `'!'`).
    pub index_status: char,
    /// Worktree (unstaged) status character.
    pub worktree_status: char,
    /// High-level classified file status.
    pub status: GitFileStatus,
    /// Whether this path has staged index changes.
    pub staged: bool,
    /// Whether this path has unstaged working-tree changes (excluding untracked files).
    pub unstaged: bool,
    /// Whether this path is untracked (`??`).
    pub untracked: bool,
}

/// Consolidated local Git repository status summary.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitStatusSummary {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    pub staged_files: Vec<String>,
    pub unstaged_files: Vec<String>,
    pub untracked_files: Vec<String>,
    pub entries: Vec<GitChangeEntry>,
}

/// Baseline classification of a file relative to `HEAD` (for editor Git gutter diff computation).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GitHeadBaseline {
    /// Tracked in `HEAD` with its exact committed UTF-8 text.
    Tracked(String),
    /// Inside a Git repository and not ignored, but absent from `HEAD` (untracked, newly staged, or unborn).
    Untracked,
    /// Outside any Git repository or matched by `.gitignore`.
    NotInRepo,
}

/// Walks upward from `root` to locate the Git admin directory (`.git/` or linked worktree `gitdir:`).
pub fn resolve_git_admin_dir(root: &Path) -> Option<PathBuf> {
    let mut current = Some(root);
    while let Some(dir) = current {
        let dot_git = dir.join(".git");
        if dot_git.is_dir() {
            return Some(dot_git);
        }
        if dot_git.is_file() {
            if let Ok(raw) = fs::read_to_string(&dot_git)
                && let Some(gitdir_raw) = raw.trim().strip_prefix("gitdir:")
            {
                let gitdir_path = Path::new(gitdir_raw.trim());
                let resolved = if gitdir_path.is_absolute() {
                    gitdir_path.to_path_buf()
                } else {
                    dir.join(gitdir_path)
                };
                return Some(resolved);
            }
            return None;
        }
        current = dir.parent();
    }
    None
}

/// Detects the active Git branch (or short 7-char detached HEAD SHA) by reading `.git/HEAD`
/// directly from disk without spawning a subprocess. Supports linked Git worktrees.
pub fn detect_git_branch(root: &Path) -> Option<String> {
    let admin_dir = resolve_git_admin_dir(root)?;
    parse_git_head_file(&admin_dir.join("HEAD"))
}

fn parse_git_head_file(head_path: &Path) -> Option<String> {
    let raw = fs::read_to_string(head_path).ok()?;
    let trimmed = raw.trim();
    if let Some(branch) = trimmed.strip_prefix("ref: refs/heads/") {
        return (!branch.is_empty()).then(|| branch.to_owned());
    }
    if let Some(rest) = trimmed.strip_prefix("ref: ") {
        let name = rest.rsplit('/').next().unwrap_or(rest);
        return (!name.is_empty()).then(|| name.to_owned());
    }
    let short_sha: String = trimmed.chars().take(7).collect();
    if short_sha.chars().count() == 7 {
        return Some(short_sha);
    }
    None
}

/// Collects branch, upstream ahead/behind counts, and staged/unstaged/untracked entries in a
/// single `git --no-optional-locks status --porcelain=v1 -b -z --untracked-files=all` call.
pub fn git_status_summary(root: &Path) -> Result<GitStatusSummary> {
    let output = run_git_readonly(
        root,
        &["status", "--porcelain=v1", "-b", "-z", "--untracked-files=all"],
    )?;
    ensure_git_success(&output, "git status")?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut summary = parse_git_status_porcelain_branch_z(&stdout);
    let prefix = git_repo_prefix(root);
    if !prefix.is_empty() {
        scope_summary_to_prefix(&mut summary, &prefix);
    }
    if summary.branch.is_none() {
        summary.branch = detect_git_branch(root);
    }
    Ok(summary)
}

fn scope_summary_to_prefix(summary: &mut GitStatusSummary, prefix: &str) {
    let mut staged_files = Vec::new();
    let mut unstaged_files = Vec::new();
    let mut untracked_files = Vec::new();
    let mut scoped_entries = Vec::with_capacity(summary.entries.len());

    for mut entry in summary.entries.drain(..) {
        let Some(rel) = entry.path.strip_prefix(prefix).filter(|s| !s.is_empty()) else {
            continue;
        };
        entry.path = rel.to_owned();
        entry.old_path = entry
            .old_path
            .take()
            .map(|old| old.strip_prefix(prefix).unwrap_or(&old).to_owned());
        if entry.untracked {
            untracked_files.push(entry.path.clone());
        } else {
            if entry.staged {
                staged_files.push(entry.path.clone());
            }
            if entry.unstaged {
                unstaged_files.push(entry.path.clone());
            }
        }
        scoped_entries.push(entry);
    }

    summary.staged_files = staged_files;
    summary.unstaged_files = unstaged_files;
    summary.untracked_files = untracked_files;
    summary.entries = scoped_entries;
}

/// Non-blocking async wrapper around [`git_status_summary`] via `tokio::task::spawn_blocking`.
pub async fn git_status_summary_async(root: PathBuf) -> Result<GitStatusSummary> {
    tokio::task::spawn_blocking(move || git_status_summary(&root))
        .await
        .context("git_status_summary_async task failed")?
}

/// Parses NUL-delimited `git status --porcelain=v1 -b -z` output into a [`GitStatusSummary`].
pub fn parse_git_status_porcelain_branch_z(output: &str) -> GitStatusSummary {
    let mut summary = GitStatusSummary::default();
    let mut tokens = output.split('\0').filter(|s| !s.is_empty());

    while let Some(record) = tokens.next() {
        if let Some(branch_header) = record.strip_prefix("## ") {
            parse_branch_header(branch_header, &mut summary);
            continue;
        }
        if record.len() < 4 {
            continue;
        }

        let bytes = record.as_bytes();
        if bytes.get(2) != Some(&b' ') || !record.is_char_boundary(3) {
            continue;
        }
        let x = bytes[0] as char;
        let y = bytes[1] as char;
        let path = record[3..].replace('\\', "/").trim_end_matches('/').to_owned();

        let old_path = if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            tokens
                .next()
                .map(|orig| orig.replace('\\', "/").trim_end_matches('/').to_owned())
        } else {
            None
        };

        if x == '!' && y == '!' {
            continue;
        }
        let Some(status) = classify_porcelain_xy(x, y) else {
            continue;
        };

        let untracked = x == '?' && y == '?';
        let staged = !untracked && x != ' ';
        let unstaged = !untracked && y != ' ';

        if untracked {
            summary.untracked_files.push(path.clone());
        } else {
            if staged {
                summary.staged_files.push(path.clone());
            }
            if unstaged {
                summary.unstaged_files.push(path.clone());
            }
        }

        summary.entries.push(GitChangeEntry {
            path,
            old_path,
            index_status: x,
            worktree_status: y,
            status,
            staged,
            unstaged,
            untracked,
        });
    }

    summary
}

fn parse_branch_header(header: &str, summary: &mut GitStatusSummary) {
    let trimmed = header.trim();
    if trimmed.is_empty() {
        return;
    }

    if let Some(unborn) = trimmed
        .strip_prefix("No commits yet on ")
        .or_else(|| trimmed.strip_prefix("Initial commit on "))
    {
        if !unborn.trim().is_empty() {
            summary.branch = Some(unborn.trim().to_owned());
        }
        return;
    }

    if trimmed == "HEAD (no branch)" {
        return;
    }

    let (branch_spec, tracking_meta) = match trimmed.rsplit_once(" [") {
        Some((lhs, rhs)) if rhs.ends_with(']') => (lhs.trim(), Some(&rhs[..rhs.len() - 1])),
        _ => (trimmed, None),
    };

    if let Some((local, upstream)) = branch_spec.split_once("...") {
        if !local.is_empty() {
            summary.branch = Some(local.to_owned());
        }
        if !upstream.is_empty() {
            summary.upstream = Some(upstream.to_owned());
        }
    } else if !branch_spec.is_empty() {
        summary.branch = Some(branch_spec.to_owned());
    }

    if let Some(meta) = tracking_meta {
        for part in meta.split(',') {
            let token = part.trim();
            if let Some(n) = token.strip_prefix("ahead ") {
                if let Ok(val) = n.trim().parse::<usize>() {
                    summary.ahead = val;
                }
            } else if let Some(n) = token.strip_prefix("behind ")
                && let Ok(val) = n.trim().parse::<usize>()
            {
                summary.behind = val;
            }
        }
    }
}

/// Reads the committed `HEAD` content for `rel_path` relative to `root` using
/// `git --no-optional-locks show HEAD:<path>`.
///
/// Returns `Ok(None)` when the path is not tracked in `HEAD` (untracked, newly staged,
/// unborn repository, or outside a git repository).
pub fn git_head_file_content(root: &Path, rel_path: &Path) -> Result<Option<String>> {
    let git_rel = normalize_git_relative_path(root, rel_path);
    if git_rel.is_empty() {
        return Ok(None);
    }

    let prefix = git_repo_prefix(root);
    let toplevel_rel = if prefix.is_empty() {
        git_rel
    } else {
        format!("{prefix}{git_rel}")
    };
    let spec = format!("HEAD:{toplevel_rel}");
    let output = run_git_readonly(root, &["show", &spec])?;
    if output.status.success() {
        Ok(Some(String::from_utf8_lossy(&output.stdout).into_owned()))
    } else {
        Ok(None)
    }
}

/// Non-blocking async wrapper around [`git_head_file_content`] via `tokio::task::spawn_blocking`.
pub async fn git_head_file_content_async(
    root: PathBuf,
    rel_path: PathBuf,
) -> Result<Option<String>> {
    tokio::task::spawn_blocking(move || git_head_file_content(&root, &rel_path))
        .await
        .context("git_head_file_content_async task failed")?
}

/// Classifies `file_path` for live editor Git gutter diff rendering using `--no-optional-locks`.
pub fn git_head_baseline_for_file(file_path: &Path) -> GitHeadBaseline {
    let Some(parent_dir) = file_path.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return GitHeadBaseline::NotInRepo;
    };
    let Ok(top_out) = run_git_readonly(parent_dir, &["rev-parse", "--show-toplevel"]) else {
        return GitHeadBaseline::NotInRepo;
    };
    if !top_out.status.success() {
        return GitHeadBaseline::NotInRepo;
    }
    let toplevel_str = String::from_utf8_lossy(&top_out.stdout).trim().to_owned();
    if toplevel_str.is_empty() {
        return GitHeadBaseline::NotInRepo;
    }
    let toplevel = PathBuf::from(&toplevel_str);
    let canon_top = canonicalize_with_missing_leaf(&toplevel);
    let canon_file = canonicalize_with_missing_leaf(file_path);
    let Ok(rel) = canon_file.strip_prefix(&canon_top) else {
        return GitHeadBaseline::NotInRepo;
    };
    let rel_git = path_to_git_slash(rel);
    if rel_git.is_empty() {
        return GitHeadBaseline::NotInRepo;
    }

    if let Ok(Some(text)) = git_head_file_content(&canon_top, Path::new(&rel_git)) {
        return GitHeadBaseline::Tracked(text);
    }

    if let Ok(ign_out) = run_git_readonly(&canon_top, &["check-ignore", "-q", "--", &rel_git])
        && ign_out.status.success()
    {
        return GitHeadBaseline::NotInRepo;
    }

    GitHeadBaseline::Untracked
}

/// Stages one or more paths (`git add -- <paths...>`).
pub fn git_stage_paths<P: AsRef<Path>>(root: &Path, paths: &[P]) -> Result<()> {
    let rels = collect_normalized_paths(root, paths);
    if rels.is_empty() {
        return Ok(());
    }
    let mut args = os_args(&["add", "--"]);
    for p in &rels {
        args.push(p.into());
    }
    with_repo_mutation_lock(root, || {
        run_git_with_lock_retry(root, &args, "git add").map(|_| ())
    })?;
    invalidate_git_status_cache(root);
    Ok(())
}

/// Unstages one or more paths (`git reset HEAD -- <paths...>`, with unborn-HEAD `rm --cached` fallback).
pub fn git_unstage_paths<P: AsRef<Path>>(root: &Path, paths: &[P]) -> Result<()> {
    let rels = collect_normalized_paths(root, paths);
    if rels.is_empty() {
        return Ok(());
    }

    with_repo_mutation_lock(root, || {
        let mut args = if git_has_head(root) {
            os_args(&["reset", "HEAD", "--"])
        } else {
            os_args(&["rm", "--cached", "--ignore-unmatch", "--quiet", "--"])
        };
        for p in &rels {
            args.push(p.into());
        }
        run_git_with_lock_retry(root, &args, "git unstage").map(|_| ())
    })?;
    invalidate_git_status_cache(root);
    Ok(())
}

/// Discards working-tree edits for `paths`: checks out tracked paths via `git checkout -- <paths>`
/// and safely deletes untracked paths located strictly inside `root`.
pub fn git_discard_paths<P: AsRef<Path>>(root: &Path, paths: &[P]) -> Result<()> {
    let rels = collect_normalized_paths(root, paths);
    if rels.is_empty() {
        return Ok(());
    }

    with_repo_mutation_lock(root, || {
        let prefix = git_repo_prefix(root);
        let has_head = git_has_head(root);
        let mut tracked_index = Vec::new();
        let mut deleted_in_head = Vec::new();
        let mut untracked = Vec::new();
        for rel in rels {
            let in_index = run_git_readonly(root, &["ls-files", "--error-unmatch", "--", &rel])
                .is_ok_and(|o| o.status.success());
            if in_index {
                tracked_index.push(rel);
            } else {
                let toplevel_rel = if prefix.is_empty() {
                    rel.clone()
                } else {
                    format!("{prefix}{rel}")
                };
                let in_head = has_head
                    && run_git_readonly(
                        root,
                        &["cat-file", "-e", &format!("HEAD:{toplevel_rel}")],
                    )
                    .is_ok_and(|o| o.status.success());
                if in_head {
                    deleted_in_head.push(rel);
                } else {
                    untracked.push(rel);
                }
            }
        }

        if !tracked_index.is_empty() {
            let mut args = os_args(&["checkout", "--"]);
            for p in &tracked_index {
                args.push(p.into());
            }
            run_git_with_lock_retry(root, &args, "git checkout")?;
        }

        if !deleted_in_head.is_empty() {
            let mut args = os_args(&["checkout", "HEAD", "--"]);
            for p in &deleted_in_head {
                args.push(p.into());
            }
            run_git_with_lock_retry(root, &args, "git checkout HEAD")?;
        }

        let canon_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        for rel in untracked {
            remove_untracked_path_safely(&canon_root, Path::new(&rel))?;
        }
        Ok(())
    })?;

    invalidate_git_status_cache(root);
    Ok(())
}

/// Discards all unstaged working-tree edits in `root` (`git checkout -- .`) and optionally
/// removes untracked files (`git clean -fd`).
pub fn git_discard_all(root: &Path, remove_untracked: bool) -> Result<()> {
    with_repo_mutation_lock(root, || {
        if git_has_tracked_files(root) {
            let args = os_args(&["checkout", "--", "."]);
            run_git_with_lock_retry(root, &args, "git checkout -- .")?;
        }
        if remove_untracked {
            let args = os_args(&["clean", "-fd"]);
            run_git_with_lock_retry(root, &args, "git clean -fd")?;
        }
        Ok(())
    })?;

    invalidate_git_status_cache(root);
    Ok(())
}

/// Stages all modified, deleted, and untracked files in `root` (`git add -A`).
pub fn git_stage_all(root: &Path) -> Result<()> {
    let args = os_args(&["add", "-A"]);
    with_repo_mutation_lock(root, || {
        run_git_with_lock_retry(root, &args, "git add -A").map(|_| ())
    })?;
    invalidate_git_status_cache(root);
    Ok(())
}

/// Unstages all staged files in `root` (`git reset HEAD`, with unborn-HEAD `rm -r --cached` fallback).
pub fn git_unstage_all(root: &Path) -> Result<()> {
    with_repo_mutation_lock(root, || {
        let args = if git_has_head(root) {
            os_args(&["reset", "HEAD"])
        } else {
            os_args(&["rm", "-r", "--cached", "--ignore-unmatch", "--quiet", "--", "."])
        };
        run_git_with_lock_retry(root, &args, "git unstage all").map(|_| ())
    })?;
    invalidate_git_status_cache(root);
    Ok(())
}

/// Commits staged changes (or stages everything first when `stage_all == true`) with `message`.
///
/// Returns the first summary line emitted by `git commit`.
pub fn git_commit(root: &Path, message: &str, stage_all: bool) -> Result<String> {
    let trimmed = message.trim();
    if trimmed.is_empty() {
        bail!("commit message must not be empty");
    }
    let output = with_repo_mutation_lock(root, || {
        if stage_all {
            let add_args = os_args(&["add", "-A"]);
            run_git_with_lock_retry(root, &add_args, "git add -A")?;
        }
        let commit_args = os_args(&["commit", "-m", trimmed]);
        run_git_with_lock_retry(root, &commit_args, "git commit")
    })?;
    invalidate_git_status_cache(root);

    let summary = String::from_utf8_lossy(&output.stdout)
        .lines()
        .next()
        .unwrap_or("Committed changes")
        .trim()
        .to_owned();
    Ok(if summary.is_empty() {
        "Committed changes".to_owned()
    } else {
        summary
    })
}

/// Prunes stale Git worktree administrative metadata (`git worktree prune`).
pub fn git_worktree_prune(root: &Path) -> Result<()> {
    let args = os_args(&["worktree", "prune"]);
    with_repo_mutation_lock(root, || {
        run_git_with_lock_retry(root, &args, "git worktree prune").map(|_| ())
    })
}

/// Removes an existing linked Git worktree (`git worktree remove --force` + `prune`),
/// or prunes stale metadata if `worktree_path` no longer exists on disk.
pub fn git_worktree_remove_or_prune(root: &Path, worktree_path: &Path) -> Result<()> {
    with_repo_mutation_lock(root, || {
        let prune_args = os_args(&["worktree", "prune"]);
        if worktree_path.exists() {
            let mut rm_args = os_args(&["worktree", "remove", "--force"]);
            rm_args.push(worktree_path.as_os_str().to_owned());
            run_git_with_lock_retry(root, &rm_args, "git worktree remove")?;
            let _ = run_git_with_lock_retry(root, &prune_args, "git worktree prune");
            Ok(())
        } else {
            run_git_with_lock_retry(root, &prune_args, "git worktree prune").map(|_| ())
        }
    })
}

/// Collects concise `git status -sb` and `git diff --stat [-p]` summaries using `--no-optional-locks`
/// (used for context chips and quick status inspection without blocking locks).
pub fn git_status_short_and_diff(
    root: &Path,
    include_patch: bool,
    max_diff_chars: usize,
) -> Result<(String, String)> {
    let status = run_git_readonly(root, &["status", "-sb"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .unwrap_or_default();

    let diff_args: &[&str] = if include_patch {
        &["diff", "--stat", "-p"]
    } else {
        &["diff", "--stat"]
    };
    let raw_diff = run_git_readonly(root, diff_args)
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();

    let diff = if max_diff_chars > 0 {
        raw_diff.chars().take(max_diff_chars).collect()
    } else {
        raw_diff
    };
    Ok((status, diff))
}

fn repo_mutation_lock(root: &Path) -> Arc<Mutex<()>> {
    let key = resolve_git_admin_dir(root)
        .map(|d| fs::canonicalize(&d).unwrap_or(d))
        .unwrap_or_else(|| fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf()));
    let registry = GIT_REPO_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut map = registry.lock().unwrap_or_else(|e| e.into_inner());
    if map.len() > 256 {
        map.retain(|_, v| Arc::strong_count(v) > 1);
    }
    Arc::clone(map.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
}

pub(crate) fn with_repo_mutation_lock<T>(
    root: &Path,
    f: impl FnOnce() -> Result<T>,
) -> Result<T> {
    let lock = repo_mutation_lock(root);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    f()
}

pub(crate) fn run_git_with_lock_retry(
    root: &Path,
    args: &[OsString],
    op: &str,
) -> Result<Output> {
    let mut attempt = 0usize;
    loop {
        let output = Command::new("git")
            .env("LC_ALL", "C")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .args(["-c", "core.quotePath=false"])
            .arg("-C")
            .arg(root)
            .args(args)
            .output()
            .with_context(|| format!("failed to invoke {op} in {}", root.display()))?;
        if output.status.success() {
            return Ok(output);
        }
        if attempt < GIT_LOCK_RETRY_BACKOFF_MS.len() && is_transient_git_lock_error(&output) {
            std::thread::sleep(Duration::from_millis(GIT_LOCK_RETRY_BACKOFF_MS[attempt]));
            attempt += 1;
            continue;
        }
        ensure_git_success(&output, op)?;
        return Ok(output);
    }
}

fn is_transient_git_lock_error(output: &Output) -> bool {
    let check = |s: &str| {
        s.contains(".lock")
            && (s.contains("Unable to create")
                || s.contains("Another git process")
                || s.contains("cannot lock ref")
                || s.contains("File exists"))
    };
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    check(&stderr) || check(&stdout)
}

fn os_args(strs: &[&str]) -> Vec<OsString> {
    strs.iter().map(OsString::from).collect()
}

fn run_git_readonly(root: &Path, args: &[&str]) -> Result<Output> {
    Command::new("git")
        .env("LC_ALL", "C")
        .arg("--no-optional-locks")
        .args(["-c", "core.quotePath=false"])
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .with_context(|| format!("failed to invoke git {:?} in {}", args, root.display()))
}

fn git_repo_prefix(root: &Path) -> String {
    run_git_readonly(root, &["rev-parse", "--show-prefix"])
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
        .unwrap_or_default()
}

fn git_has_head(root: &Path) -> bool {
    run_git_readonly(root, &["rev-parse", "--verify", "--quiet", "HEAD"])
        .is_ok_and(|o| o.status.success())
}

fn git_has_tracked_files(root: &Path) -> bool {
    run_git_readonly(root, &["ls-files", "-z"])
        .is_ok_and(|o| o.status.success() && !o.stdout.is_empty())
}

fn ensure_git_success(output: &Output, op: &str) -> Result<()> {
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let detail = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        format!("exited with status {}", output.status)
    };
    bail!("{op} failed: {detail}")
}

fn canonicalize_with_missing_leaf(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) {
        return canon;
    }
    let mut missing = Vec::new();
    let mut cur = path;
    while let Some(parent) = cur.parent() {
        if let Some(name) = cur.file_name() {
            missing.push(name.to_os_string());
        }
        if let Ok(mut base) = fs::canonicalize(parent) {
            for seg in missing.into_iter().rev() {
                base.push(seg);
            }
            return base;
        }
        cur = parent;
    }
    path.to_path_buf()
}

fn normalize_git_relative_path(root: &Path, path: &Path) -> String {
    if path.is_absolute() {
        if let Ok(rel) = path.strip_prefix(root) {
            return path_to_git_slash(rel);
        }
        let canon_root = canonicalize_with_missing_leaf(root);
        let canon_path = canonicalize_with_missing_leaf(path);
        if let Ok(rel) = canon_path.strip_prefix(&canon_root) {
            return path_to_git_slash(rel);
        }
    }
    path_to_git_slash(path)
}

fn collect_normalized_paths<P: AsRef<Path>>(root: &Path, paths: &[P]) -> Vec<String> {
    paths
        .iter()
        .map(|p| normalize_git_relative_path(root, p.as_ref()))
        .filter(|s| !s.is_empty())
        .collect()
}

fn path_to_git_slash(path: &Path) -> String {
    let mut parts = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => parts.push(seg.to_string_lossy().into_owned()),
            Component::CurDir => {}
            Component::ParentDir => parts.push("..".to_owned()),
            Component::RootDir | Component::Prefix(_) => {}
        }
    }
    parts.join("/")
}

fn remove_untracked_path_safely(canon_root: &Path, rel: &Path) -> Result<()> {
    if rel.components().any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_))) {
        bail!("refusing to discard path outside repository root: {}", rel.display());
    }
    let target = canon_root.join(rel);
    if !target.exists() {
        return Ok(());
    }
    if let Ok(canon_target) = fs::canonicalize(&target)
        && !canon_target.starts_with(canon_root)
    {
        bail!(
            "refusing to discard path outside repository root: {}",
            target.display()
        );
    }
    let meta = fs::symlink_metadata(&target)
        .with_context(|| format!("failed to inspect {}", target.display()))?;
    if meta.is_dir() {
        fs::remove_dir_all(&target)
            .with_context(|| format!("failed to remove untracked dir {}", target.display()))?;
    } else {
        fs::remove_file(&target)
            .with_context(|| format!("failed to remove untracked file {}", target.display()))?;
    }
    Ok(())
}
