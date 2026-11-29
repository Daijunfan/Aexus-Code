//! Multi-Diff engine backed by `imara-diff` (`Algorithm::Histogram`) and local Git inspection.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use aexus_contract::{DiffHunkSummary, DiffScope, HunkId, ResourceId};
use imara_diff::{Algorithm, Diff, InternedInput};
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Default number of surrounding context lines included in each unified diff hunk.
pub const DEFAULT_DIFF_CONTEXT_LINES: usize = 3;

#[derive(Debug, Error)]
pub enum DiffError {
    #[error("git command failed in {repo_root}: {message}")]
    GitCommandFailed { repo_root: PathBuf, message: String },
    #[error("failed to spawn git in {repo_root}: {source}")]
    GitSpawn {
        repo_root: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("failed to read file {path}: {source}")]
    ReadFile {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    Context,
    Added,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    /// 1-based line number in the old document (`None` for `Added` lines).
    pub old_line: Option<usize>,
    /// 1-based line number in the new document (`None` for `Removed` lines).
    pub new_line: Option<usize>,
    /// Line text without trailing `\r\n` or `\n`.
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunk {
    pub hunk_id: HunkId,
    pub resource: ResourceId,
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub header: String,
    pub lines: Vec<DiffLine>,
}

impl DiffHunk {
    pub fn to_summary(&self, reviewed: bool) -> DiffHunkSummary {
        DiffHunkSummary {
            hunk_id: self.hunk_id.clone(),
            resource: self.resource.clone(),
            old_start: self.old_start,
            old_lines: self.old_lines,
            new_start: self.new_start,
            new_lines: self.new_lines,
            header: self.header.clone(),
            reviewed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileChangeKind {
    Modified,
    Added,
    Deleted,
    Renamed,
    Untracked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDiff {
    pub resource: ResourceId,
    pub old_path: Option<String>,
    pub change_kind: FileChangeKind,
    pub hunks: Vec<DiffHunk>,
    pub additions: usize,
    pub deletions: usize,
    pub is_binary: bool,
}

impl FileDiff {
    pub fn to_hunk_summaries(&self, is_reviewed: impl Fn(&HunkId) -> bool) -> Vec<DiffHunkSummary> {
        self.hunks
            .iter()
            .map(|h| h.to_summary(is_reviewed(&h.hunk_id)))
            .collect()
    }
}

/// Compute a Histogram diff between `old_text` and `new_text` using `imara-diff`
/// with default unified context (3 lines) and deterministic content-hashed `HunkId`s.
pub fn compute_histogram_diff(old_text: &str, new_text: &str, resource: ResourceId) -> FileDiff {
    compute_histogram_diff_with_context(old_text, new_text, resource, DEFAULT_DIFF_CONTEXT_LINES)
}

/// Compute a Histogram diff with a configurable number of surrounding context lines.
pub fn compute_histogram_diff_with_context(
    old_text: &str,
    new_text: &str,
    resource: ResourceId,
    context_lines: usize,
) -> FileDiff {
    let change_kind = if old_text.is_empty() && !new_text.is_empty() {
        FileChangeKind::Added
    } else if !old_text.is_empty() && new_text.is_empty() {
        FileChangeKind::Deleted
    } else {
        FileChangeKind::Modified
    };

    if old_text == new_text {
        return FileDiff {
            resource,
            old_path: None,
            change_kind,
            hunks: Vec::new(),
            additions: 0,
            deletions: 0,
            is_binary: false,
        };
    }

    let input = InternedInput::new(old_text, new_text);
    let mut diff = Diff::compute(Algorithm::Histogram, &input);
    diff.postprocess_lines(&input);

    let raw_hunks: Vec<imara_diff::Hunk> = diff.hunks().collect();
    if raw_hunks.is_empty() {
        return FileDiff {
            resource,
            old_path: None,
            change_kind,
            hunks: Vec::new(),
            additions: 0,
            deletions: 0,
            is_binary: false,
        };
    }

    let before_total = input.before.len();
    let after_total = input.after.len();

    // Group raw hunks whose context windows overlap or touch.
    let mut groups: Vec<Vec<imara_diff::Hunk>> = Vec::new();
    for raw in raw_hunks {
        let should_merge = groups.last().and_then(|g| g.last()).is_some_and(|prev| {
            let gap_before = (raw.before.start as usize).saturating_sub(prev.before.end as usize);
            gap_before <= context_lines.saturating_mul(2)
        });
        if should_merge {
            if let Some(last_group) = groups.last_mut() {
                last_group.push(raw);
            }
        } else {
            groups.push(vec![raw]);
        }
    }

    let mut hunks = Vec::with_capacity(groups.len());
    let mut additions = 0usize;
    let mut deletions = 0usize;
    let mut hash_occurrences: HashMap<String, usize> = HashMap::new();

    for group in groups {
        let first = &group[0];
        let last = &group[group.len() - 1];

        let ctx_before_start = (first.before.start as usize).saturating_sub(context_lines);
        let ctx_after_start = (first.after.start as usize).saturating_sub(context_lines);
        let ctx_before_end = ((last.before.end as usize) + context_lines).min(before_total);
        let ctx_after_end = ((last.after.end as usize) + context_lines).min(after_total);

        let mut lines = Vec::new();
        let mut cur_before = ctx_before_start;
        let mut cur_after = ctx_after_start;

        for raw in &group {
            let raw_before_start = raw.before.start as usize;
            let raw_before_end = raw.before.end as usize;
            let raw_after_start = raw.after.start as usize;
            let raw_after_end = raw.after.end as usize;

            // Context lines leading into this raw hunk.
            while cur_before < raw_before_start && cur_after < raw_after_start {
                let text = strip_line_ending(input.interner[input.before[cur_before]]);
                lines.push(DiffLine {
                    kind: DiffLineKind::Context,
                    old_line: Some(cur_before + 1),
                    new_line: Some(cur_after + 1),
                    text,
                });
                cur_before += 1;
                cur_after += 1;
            }

            // Removed lines.
            for b in raw_before_start..raw_before_end {
                let text = strip_line_ending(input.interner[input.before[b]]);
                lines.push(DiffLine {
                    kind: DiffLineKind::Removed,
                    old_line: Some(b + 1),
                    new_line: None,
                    text,
                });
                deletions += 1;
            }
            cur_before = raw_before_end;

            // Added lines.
            for a in raw_after_start..raw_after_end {
                let text = strip_line_ending(input.interner[input.after[a]]);
                lines.push(DiffLine {
                    kind: DiffLineKind::Added,
                    old_line: None,
                    new_line: Some(a + 1),
                    text,
                });
                additions += 1;
            }
            cur_after = raw_after_end;
        }

        // Trailing context lines.
        while cur_before < ctx_before_end && cur_after < ctx_after_end {
            let text = strip_line_ending(input.interner[input.before[cur_before]]);
            lines.push(DiffLine {
                kind: DiffLineKind::Context,
                old_line: Some(cur_before + 1),
                new_line: Some(cur_after + 1),
                text,
            });
            cur_before += 1;
            cur_after += 1;
        }

        let old_lines = ctx_before_end.saturating_sub(ctx_before_start);
        let new_lines = ctx_after_end.saturating_sub(ctx_after_start);
        let old_start = if old_lines == 0 {
            ctx_before_start
        } else {
            ctx_before_start + 1
        };
        let new_start = if new_lines == 0 {
            ctx_after_start
        } else {
            ctx_after_start + 1
        };
        let header = format!("@@ -{old_start},{old_lines} +{new_start},{new_lines} @@");

        let base_id = compute_stable_hunk_hash(&resource, &lines);
        let occ = hash_occurrences.entry(base_id.clone()).or_insert(0);
        *occ += 1;
        let hunk_id = if *occ == 1 {
            HunkId::new(base_id)
        } else {
            HunkId::new(format!("{base_id}#{occ}"))
        };

        hunks.push(DiffHunk {
            hunk_id,
            resource: resource.clone(),
            old_start,
            old_lines,
            new_start,
            new_lines,
            header,
            lines,
        });
    }

    FileDiff {
        resource,
        old_path: None,
        change_kind,
        hunks,
        additions,
        deletions,
        is_binary: false,
    }
}

/// Deterministic content-based `HunkId` hash (FNV-1a 128-bit folded to 16 hex chars).
/// Intentionally excludes line numbers so hunk IDs survive unrelated edits elsewhere in the file.
fn compute_stable_hunk_hash(resource: &ResourceId, lines: &[DiffLine]) -> String {
    const FNV_OFFSET_BASIS_128: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
    const FNV_PRIME_128: u128 = 0x0000_0000_0100_0000_0000_0000_0000_013b;

    let mut hash = FNV_OFFSET_BASIS_128;
    let mut feed = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= b as u128;
            hash = hash.wrapping_mul(FNV_PRIME_128);
        }
    };

    feed(b"aexus-hunk-v1\0");
    feed(resource.to_uri().as_bytes());
    feed(b"\0");
    for line in lines {
        let tag = match line.kind {
            DiffLineKind::Context => b" ",
            DiffLineKind::Added => b"+",
            DiffLineKind::Removed => b"-",
        };
        feed(tag);
        feed(line.text.as_bytes());
        feed(b"\0");
    }

    let folded = ((hash >> 64) as u64) ^ (hash as u64);
    format!("hunk-{folded:016x}")
}

fn strip_line_ending(line: &str) -> String {
    line.strip_suffix("\r\n")
        .or_else(|| line.strip_suffix('\n'))
        .unwrap_or(line)
        .to_owned()
}

#[derive(Debug, Clone)]
struct PorcelainEntry {
    index_status: char,
    worktree_status: char,
    path: String,
    old_path: Option<String>,
}

/// Collect git diffs for a local repository across `Staged`, `Working`, or `All` scopes,
/// including untracked new files, deleted files, renames, and unborn-HEAD repositories.
pub fn collect_git_diff(
    repo_root: impl AsRef<Path>,
    scope: DiffScope,
) -> Result<Vec<FileDiff>, DiffError> {
    let repo_root = repo_root.as_ref();
    let has_head = git_has_head(repo_root)?;
    let status_entries = git_status_porcelain(repo_root)?;

    let mut diffs_by_path: BTreeMap<String, FileDiff> = BTreeMap::new();

    for entry in status_entries {
        if entry.index_status == '!' || entry.worktree_status == '!' {
            continue;
        }

        let is_untracked = entry.index_status == '?' && entry.worktree_status == '?';
        let include = match scope {
            DiffScope::Staged => !is_untracked && entry.index_status != ' ',
            DiffScope::Working => is_untracked || entry.worktree_status != ' ',
            DiffScope::All => true,
        };
        if !include {
            continue;
        }

        let old_ref_path = entry.old_path.as_deref().unwrap_or(&entry.path);
        let (old_bytes, new_bytes, change_kind) = match scope {
            DiffScope::Staged => {
                let old_bytes = if !has_head || entry.index_status == 'A' {
                    Vec::new()
                } else {
                    git_show_bytes(repo_root, &format!("HEAD:{old_ref_path}"))?.unwrap_or_default()
                };
                let new_bytes = if entry.index_status == 'D' {
                    Vec::new()
                } else {
                    git_show_bytes(repo_root, &format!(":{}", entry.path))?.unwrap_or_default()
                };
                let kind = match entry.index_status {
                    'A' => FileChangeKind::Added,
                    'D' => FileChangeKind::Deleted,
                    'R' => FileChangeKind::Renamed,
                    _ => FileChangeKind::Modified,
                };
                (old_bytes, new_bytes, kind)
            }
            DiffScope::Working => {
                let old_bytes = if is_untracked {
                    Vec::new()
                } else {
                    match git_show_bytes(repo_root, &format!(":{}", entry.path))? {
                        Some(bytes) => bytes,
                        None if has_head => {
                            git_show_bytes(repo_root, &format!("HEAD:{old_ref_path}"))?
                                .unwrap_or_default()
                        }
                        None => Vec::new(),
                    }
                };
                let new_bytes = if entry.worktree_status == 'D' {
                    Vec::new()
                } else {
                    read_worktree_bytes(repo_root, &entry.path)?
                };
                let kind = if is_untracked {
                    FileChangeKind::Untracked
                } else if entry.worktree_status == 'D' {
                    FileChangeKind::Deleted
                } else {
                    FileChangeKind::Modified
                };
                (old_bytes, new_bytes, kind)
            }
            DiffScope::All => {
                let old_bytes = if !has_head || is_untracked || entry.index_status == 'A' {
                    Vec::new()
                } else {
                    git_show_bytes(repo_root, &format!("HEAD:{old_ref_path}"))?.unwrap_or_default()
                };
                let new_bytes = if entry.worktree_status == 'D'
                    || (entry.index_status == 'D' && entry.worktree_status == ' ')
                {
                    Vec::new()
                } else {
                    read_worktree_bytes(repo_root, &entry.path)?
                };
                let kind = if is_untracked {
                    FileChangeKind::Untracked
                } else if entry.index_status == 'R' {
                    FileChangeKind::Renamed
                } else if entry.index_status == 'A' {
                    FileChangeKind::Added
                } else if entry.worktree_status == 'D'
                    || (entry.index_status == 'D' && entry.worktree_status == ' ')
                {
                    FileChangeKind::Deleted
                } else {
                    FileChangeKind::Modified
                };
                (old_bytes, new_bytes, kind)
            }
        };

        let full_path = repo_root.join(&entry.path);
        let resource = ResourceId::local(full_path.to_string_lossy().into_owned());

        let is_binary = old_bytes.contains(&0) || new_bytes.contains(&0);
        let mut file_diff = if is_binary {
            FileDiff {
                resource,
                old_path: entry.old_path.clone(),
                change_kind,
                hunks: Vec::new(),
                additions: 0,
                deletions: 0,
                is_binary: true,
            }
        } else {
            let old_text = String::from_utf8_lossy(&old_bytes);
            let new_text = String::from_utf8_lossy(&new_bytes);
            let mut computed = compute_histogram_diff(&old_text, &new_text, resource);
            computed.old_path = entry.old_path.clone();
            computed.change_kind = change_kind;
            computed
        };

        // Keep renames/adds/deletes/binary files even if content hunks are empty,
        // otherwise skip no-op entries where old == new.
        let keep = file_diff.is_binary
            || !file_diff.hunks.is_empty()
            || matches!(
                file_diff.change_kind,
                FileChangeKind::Added
                    | FileChangeKind::Deleted
                    | FileChangeKind::Renamed
                    | FileChangeKind::Untracked
            );
        if keep {
            file_diff.change_kind = change_kind;
            diffs_by_path.insert(entry.path, file_diff);
        }
    }

    Ok(diffs_by_path.into_values().collect())
}

fn git_has_head(repo_root: &Path) -> Result<bool, DiffError> {
    let output = Command::new("git")
        .args(["rev-parse", "--verify", "--quiet", "HEAD"])
        .current_dir(repo_root)
        .output()
        .map_err(|source| DiffError::GitSpawn {
            repo_root: repo_root.to_path_buf(),
            source,
        })?;
    Ok(output.status.success())
}

fn git_status_porcelain(repo_root: &Path) -> Result<Vec<PorcelainEntry>, DiffError> {
    let output = Command::new("git")
        .args(["status", "--porcelain=v1", "-z", "-uall"])
        .current_dir(repo_root)
        .output()
        .map_err(|source| DiffError::GitSpawn {
            repo_root: repo_root.to_path_buf(),
            source,
        })?;

    if !output.status.success() {
        return Err(DiffError::GitCommandFailed {
            repo_root: repo_root.to_path_buf(),
            message: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
        });
    }

    let raw = &output.stdout;
    let mut entries = Vec::new();
    let mut idx = 0usize;

    while idx < raw.len() {
        let Some(nul_rel) = raw[idx..].iter().position(|&b| b == 0) else {
            break;
        };
        let record = &raw[idx..idx + nul_rel];
        idx += nul_rel + 1;

        if record.len() < 4 {
            continue;
        }
        let index_status = record[0] as char;
        let worktree_status = record[1] as char;
        let path = String::from_utf8_lossy(&record[3..]).into_owned();

        let old_path = if matches!(index_status, 'R' | 'C') || matches!(worktree_status, 'R' | 'C')
        {
            if let Some(old_nul) = raw[idx..].iter().position(|&b| b == 0) {
                let old = String::from_utf8_lossy(&raw[idx..idx + old_nul]).into_owned();
                idx += old_nul + 1;
                Some(old)
            } else {
                None
            }
        } else {
            None
        };

        entries.push(PorcelainEntry {
            index_status,
            worktree_status,
            path,
            old_path,
        });
    }

    Ok(entries)
}

fn git_show_bytes(repo_root: &Path, spec: &str) -> Result<Option<Vec<u8>>, DiffError> {
    let output = Command::new("git")
        .args(["show", spec])
        .current_dir(repo_root)
        .output()
        .map_err(|source| DiffError::GitSpawn {
            repo_root: repo_root.to_path_buf(),
            source,
        })?;

    if output.status.success() {
        Ok(Some(output.stdout))
    } else {
        Ok(None)
    }
}

fn read_worktree_bytes(repo_root: &Path, rel_path: &str) -> Result<Vec<u8>, DiffError> {
    let full = repo_root.join(rel_path);
    match fs::read(&full) {
        Ok(bytes) => Ok(bytes),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(source) => Err(DiffError::ReadFile { path: full, source }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "aexus-review-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn run_git(repo: &Path, args: &[&str]) {
        let output = Command::new("git")
            .args(args)
            .current_dir(repo)
            .env("GIT_AUTHOR_NAME", "Aexus Test")
            .env("GIT_AUTHOR_EMAIL", "test@aexus.dev")
            .env("GIT_COMMITTER_NAME", "Aexus Test")
            .env("GIT_COMMITTER_EMAIL", "test@aexus.dev")
            .output()
            .expect("git command should spawn");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn histogram_diff_produces_accurate_lines_and_counts() {
        let old = "alpha\nbeta\ngamma\ndelta\nepsilon\n";
        let new = "alpha\nbeta_updated\ngamma\ndelta\nzeta\nepsilon\n";
        let res = ResourceId::local("/repo/src/lib.rs");

        let diff = compute_histogram_diff(old, new, res.clone());
        assert_eq!(diff.resource, res);
        assert_eq!(diff.change_kind, FileChangeKind::Modified);
        assert_eq!(diff.additions, 2);
        assert_eq!(diff.deletions, 1);
        assert_eq!(diff.hunks.len(), 1);

        let hunk = &diff.hunks[0];
        assert!(hunk.hunk_id.as_str().starts_with("hunk-"));
        assert!(hunk.lines.iter().any(|l| {
            l.kind == DiffLineKind::Removed && l.old_line == Some(2) && l.text == "beta"
        }));
        assert!(hunk.lines.iter().any(|l| {
            l.kind == DiffLineKind::Added && l.new_line == Some(2) && l.text == "beta_updated"
        }));
        assert!(hunk.lines.iter().any(|l| {
            l.kind == DiffLineKind::Added && l.new_line == Some(5) && l.text == "zeta"
        }));
    }

    #[test]
    fn hunk_id_is_deterministic_and_survives_unrelated_edits_above() {
        let mut base_lines: Vec<String> = (1..=40).map(|i| format!("line_{i:02}")).collect();
        let old_v1 = format!("{}\n", base_lines.join("\n"));

        let mut modified_v1 = base_lines.clone();
        modified_v1[29] = "line_30_CHANGED".to_owned();
        let new_v1 = format!("{}\n", modified_v1.join("\n"));

        let res = ResourceId::local("/repo/src/main.rs");
        let diff_v1 = compute_histogram_diff(&old_v1, &new_v1, res.clone());
        assert_eq!(diff_v1.hunks.len(), 1);
        let original_hunk_id = diff_v1.hunks[0].hunk_id.clone();

        // Now insert 10 completely unrelated lines at the top of BOTH old and new,
        // shifting the hunk's line numbers by +10 without touching its context or content.
        let mut shifted_old: Vec<String> = (0..10).map(|i| format!("header_{i}")).collect();
        shifted_old.append(&mut base_lines);
        let old_v2 = format!("{}\n", shifted_old.join("\n"));

        let mut shifted_new: Vec<String> = (0..10).map(|i| format!("header_{i}")).collect();
        shifted_new.append(&mut modified_v1);
        let new_v2 = format!("{}\n", shifted_new.join("\n"));

        let diff_v2 = compute_histogram_diff(&old_v2, &new_v2, res);
        assert_eq!(diff_v2.hunks.len(), 1);
        assert_eq!(diff_v2.hunks[0].old_start, diff_v1.hunks[0].old_start + 10);
        assert_eq!(
            diff_v2.hunks[0].hunk_id, original_hunk_id,
            "HunkId must survive unrelated edits that shift line numbers"
        );
    }

    #[test]
    fn collect_git_diff_handles_staged_working_all_and_untracked() {
        let repo = make_temp_dir("git-scopes");
        run_git(&repo, &["init"]);
        fs::write(repo.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        fs::write(repo.join("b.txt"), "keep\nremove_me\n").unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "-m", "initial"]);

        // 1. Stage a change to a.txt.
        fs::write(repo.join("a.txt"), "one\ntwo_staged\nthree\n").unwrap();
        run_git(&repo, &["add", "a.txt"]);

        // 2. Make an unstaged working change to b.txt.
        fs::write(repo.join("b.txt"), "keep\nworking_edit\n").unwrap();

        // 3. Add an untracked new file c.txt.
        fs::write(repo.join("c.txt"), "brand_new_line\n").unwrap();

        let staged = collect_git_diff(&repo, DiffScope::Staged).unwrap();
        assert_eq!(staged.len(), 1);
        assert!(staged[0].resource.path.ends_with("a.txt"));
        assert_eq!(staged[0].additions, 1);
        assert_eq!(staged[0].deletions, 1);

        let working = collect_git_diff(&repo, DiffScope::Working).unwrap();
        assert_eq!(working.len(), 2);
        assert!(working.iter().any(|d| d.resource.path.ends_with("b.txt")));
        let untracked = working
            .iter()
            .find(|d| d.resource.path.ends_with("c.txt"))
            .expect("untracked c.txt must be included in Working scope");
        assert_eq!(untracked.change_kind, FileChangeKind::Untracked);
        assert_eq!(untracked.additions, 1);
        assert_eq!(untracked.deletions, 0);

        let all = collect_git_diff(&repo, DiffScope::All).unwrap();
        assert_eq!(all.len(), 3);
        assert!(all.iter().any(|d| d.resource.path.ends_with("a.txt")));
        assert!(all.iter().any(|d| d.resource.path.ends_with("b.txt")));
        assert!(all.iter().any(|d| d.resource.path.ends_with("c.txt")));

        let _ = fs::remove_dir_all(&repo);
    }
}
