//! Local Git diff collector backed by batched `git --no-optional-locks cat-file --batch`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use aexus_contract::{DiffScope, ResourceId};

use super::histogram::{compute_histogram_diff, expand_hunk_from_texts};
use super::{DiffError, FileChangeKind, FileDiff};

#[derive(Debug, Clone)]
struct PorcelainEntry {
    index_status: char,
    worktree_status: char,
    path: String,
    old_path: Option<String>,
}

/// Expand surrounding context lines for `hunk_index` in `file_diff` by loading the old/new
/// file versions from Git / working tree for `scope`.
pub fn expand_file_diff_hunk_context(
    repo_root: impl AsRef<Path>,
    scope: DiffScope,
    file_diff: &mut FileDiff,
    hunk_index: usize,
    extra_before: usize,
    extra_after: usize,
) -> Result<usize, DiffError> {
    if file_diff.is_binary || hunk_index >= file_diff.hunks.len() {
        return Ok(0);
    }
    let repo_root = repo_root.as_ref();
    let (old_text, new_text) = load_old_and_new_texts(repo_root, scope, file_diff)?;
    Ok(expand_hunk_from_texts(
        &old_text,
        &new_text,
        file_diff,
        hunk_index,
        extra_before,
        extra_after,
    ))
}

/// Collect git diffs for a local repository across `Staged`, `Working`, or `All` scopes,
/// including untracked new files, deleted files, renames, and unborn-HEAD repositories.
///
/// Batches all Git object reads into a single `git cat-file --batch` subprocess instead of
/// spawning O(N) sequential `git show` processes.
pub fn collect_git_diff(
    repo_root: impl AsRef<Path>,
    scope: DiffScope,
) -> Result<Vec<FileDiff>, DiffError> {
    let repo_root = repo_root.as_ref();
    let has_head = git_has_head(repo_root)?;
    let prefix = git_repo_prefix(repo_root);
    let status_entries = git_status_porcelain(repo_root)?;

    let mut included: Vec<PorcelainEntry> = Vec::new();
    let mut batch_specs: Vec<String> = Vec::new();
    let mut seen_specs: HashSet<String> = HashSet::new();
    let mut queue_spec = |spec: String| {
        if seen_specs.insert(spec.clone()) {
            batch_specs.push(spec);
        }
    };

    for entry in status_entries {
        if entry.index_status == '!' || entry.worktree_status == '!' {
            continue;
        }
        if !prefix.is_empty() && !entry.path.starts_with(&prefix) {
            continue;
        }
        let is_untracked = entry.index_status == '?' && entry.worktree_status == '?';
        if is_untracked && entry.path.ends_with('/') {
            continue;
        }
        let is_unmerged = is_unmerged_porcelain(entry.index_status, entry.worktree_status);
        let include = match scope {
            DiffScope::Staged => !is_untracked && entry.index_status != ' ',
            DiffScope::Working => is_untracked || entry.worktree_status != ' ',
            DiffScope::All => true,
        };
        if !include {
            continue;
        }

        let old_ref_path = entry.old_path.as_deref().unwrap_or(&entry.path);
        match scope {
            DiffScope::Staged => {
                if has_head && entry.index_status != 'A' {
                    queue_spec(format!("HEAD:{old_ref_path}"));
                }
                if entry.index_status != 'D' {
                    queue_spec(format!(":{}", entry.path));
                    if is_unmerged {
                        queue_spec(format!(":2:{}", entry.path));
                    }
                }
            }
            DiffScope::Working => {
                if !is_untracked {
                    queue_spec(format!(":{}", entry.path));
                    if is_unmerged {
                        queue_spec(format!(":2:{}", entry.path));
                    }
                    if has_head {
                        queue_spec(format!("HEAD:{old_ref_path}"));
                    }
                }
            }
            DiffScope::All => {
                if has_head && !is_untracked && entry.index_status != 'A' {
                    queue_spec(format!("HEAD:{old_ref_path}"));
                }
            }
        }
        included.push(entry);
    }

    let mut blobs = git_cat_file_batch(repo_root, &batch_specs)?;
    let mut diffs_by_path: BTreeMap<String, FileDiff> = BTreeMap::new();

    for entry in included {
        let workspace_rel = if prefix.is_empty() {
            entry.path.as_str()
        } else {
            entry.path.strip_prefix(&prefix).unwrap_or(entry.path.as_str())
        };
        if workspace_rel.is_empty() {
            continue;
        }
        let display_old_path = entry.old_path.as_ref().map(|old| {
            if prefix.is_empty() {
                old.clone()
            } else {
                old.strip_prefix(&prefix).unwrap_or(old.as_str()).to_owned()
            }
        });
        let is_untracked = entry.index_status == '?' && entry.worktree_status == '?';
        let old_ref_path = entry.old_path.as_deref().unwrap_or(&entry.path);

        let (old_bytes, new_bytes, change_kind) = match scope {
            DiffScope::Staged => {
                let old_bytes = if !has_head || entry.index_status == 'A' {
                    Vec::new()
                } else {
                    blobs
                        .remove(&format!("HEAD:{old_ref_path}"))
                        .unwrap_or_default()
                };
                let new_bytes = if entry.index_status == 'D' {
                    Vec::new()
                } else {
                    blobs
                        .remove(&format!(":{}", entry.path))
                        .or_else(|| blobs.remove(&format!(":2:{}", entry.path)))
                        .unwrap_or_default()
                };
                let kind = match entry.index_status {
                    'A' if entry.worktree_status != 'A' => FileChangeKind::Added,
                    'D' if entry.worktree_status != 'D' => FileChangeKind::Deleted,
                    'R' => FileChangeKind::Renamed,
                    _ => FileChangeKind::Modified,
                };
                (old_bytes, new_bytes, kind)
            }
            DiffScope::Working => {
                let old_bytes = if is_untracked {
                    Vec::new()
                } else if let Some(bytes) = blobs
                    .remove(&format!(":{}", entry.path))
                    .or_else(|| blobs.remove(&format!(":2:{}", entry.path)))
                {
                    bytes
                } else if has_head {
                    blobs
                        .remove(&format!("HEAD:{old_ref_path}"))
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                let new_bytes = if entry.worktree_status == 'D' {
                    Vec::new()
                } else {
                    read_worktree_bytes(repo_root, workspace_rel)?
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
                    blobs
                        .remove(&format!("HEAD:{old_ref_path}"))
                        .unwrap_or_default()
                };
                let new_bytes = if entry.worktree_status == 'D'
                    || (entry.index_status == 'D' && entry.worktree_status == ' ')
                {
                    Vec::new()
                } else {
                    read_worktree_bytes(repo_root, workspace_rel)?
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

        let full_path = repo_root.join(workspace_rel);
        let resource = ResourceId::local(full_path.to_string_lossy().into_owned());

        let is_binary = old_bytes.contains(&0) || new_bytes.contains(&0);
        let mut file_diff = if is_binary {
            FileDiff {
                resource,
                old_path: display_old_path.clone(),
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
            computed.old_path = display_old_path;
            computed.change_kind = change_kind;
            computed
        };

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
            diffs_by_path.insert(workspace_rel.to_owned(), file_diff);
        }
    }

    Ok(diffs_by_path.into_values().collect())
}

fn load_old_and_new_texts(
    repo_root: &Path,
    scope: DiffScope,
    file_diff: &FileDiff,
) -> Result<(String, String), DiffError> {
    let prefix = git_repo_prefix(repo_root);
    let root_str = repo_root.to_string_lossy();
    let workspace_rel: String = if let Some(rel) = file_diff
        .resource
        .path
        .strip_prefix(root_str.trim_end_matches('/'))
        .map(|s| s.trim_start_matches('/'))
        .filter(|s| !s.is_empty())
    {
        rel.to_owned()
    } else {
        let canon_root = canonicalize_allowing_missing(repo_root);
        let canon_file = canonicalize_allowing_missing(Path::new(&file_diff.resource.path));
        if let Ok(rel) = canon_file.strip_prefix(&canon_root) {
            rel.to_string_lossy().replace('\\', "/")
        } else {
            file_diff.resource.path.clone()
        }
    };

    let toplevel_rel = if prefix.is_empty() {
        workspace_rel.clone()
    } else {
        format!("{prefix}{workspace_rel}")
    };
    let raw_old_ref = file_diff.old_path.as_deref().unwrap_or(&workspace_rel);
    let read_head_old = |repo: &Path| -> Result<Vec<u8>, DiffError> {
        if !prefix.is_empty() {
            let scoped_spec = format!("HEAD:{prefix}{raw_old_ref}");
            if let Some(bytes) = git_show_bytes(repo, &scoped_spec)? {
                return Ok(bytes);
            }
        }
        Ok(git_show_bytes(repo, &format!("HEAD:{raw_old_ref}"))?.unwrap_or_default())
    };
    let has_head = git_has_head(repo_root)?;

    let (old_bytes, new_bytes) = match scope {
        DiffScope::Staged => {
            let old_b = if !has_head || file_diff.change_kind == FileChangeKind::Added {
                Vec::new()
            } else {
                read_head_old(repo_root)?
            };
            let new_b = if file_diff.change_kind == FileChangeKind::Deleted {
                Vec::new()
            } else {
                git_show_bytes(repo_root, &format!(":{toplevel_rel}"))?.unwrap_or_default()
            };
            (old_b, new_b)
        }
        DiffScope::Working => {
            let old_b = if file_diff.change_kind == FileChangeKind::Untracked {
                Vec::new()
            } else {
                match git_show_bytes(repo_root, &format!(":{toplevel_rel}"))? {
                    Some(b) => b,
                    None if has_head => read_head_old(repo_root)?,
                    None => Vec::new(),
                }
            };
            let new_b = if file_diff.change_kind == FileChangeKind::Deleted {
                Vec::new()
            } else {
                read_worktree_bytes(repo_root, &workspace_rel)?
            };
            (old_b, new_b)
        }
        DiffScope::All => {
            let old_b = if !has_head
                || matches!(
                    file_diff.change_kind,
                    FileChangeKind::Untracked | FileChangeKind::Added
                ) {
                Vec::new()
            } else {
                read_head_old(repo_root)?
            };
            let new_b = if file_diff.change_kind == FileChangeKind::Deleted {
                Vec::new()
            } else {
                read_worktree_bytes(repo_root, &workspace_rel)?
            };
            (old_b, new_b)
        }
    };

    Ok((
        String::from_utf8_lossy(&old_bytes).into_owned(),
        String::from_utf8_lossy(&new_bytes).into_owned(),
    ))
}

const MAX_DIFF_BLOB_BYTES: usize = 8 * 1024 * 1024;

fn is_unmerged_porcelain(index_status: char, worktree_status: char) -> bool {
    index_status == 'U'
        || worktree_status == 'U'
        || (index_status == 'A' && worktree_status == 'A')
        || (index_status == 'D' && worktree_status == 'D')
}

fn canonicalize_allowing_missing(path: &Path) -> PathBuf {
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

fn git_repo_prefix(repo_root: &Path) -> String {
    Command::new("git")
        .env("LC_ALL", "C")
        .args(["--no-optional-locks", "rev-parse", "--show-prefix"])
        .current_dir(repo_root)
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
        .unwrap_or_default()
}

fn git_has_head(repo_root: &Path) -> Result<bool, DiffError> {
    let output = Command::new("git")
        .env("LC_ALL", "C")
        .args(["--no-optional-locks", "rev-parse", "--verify", "--quiet", "HEAD"])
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
        .env("LC_ALL", "C")
        .args([
            "--no-optional-locks",
            "-c",
            "core.quotePath=false",
            "status",
            "--porcelain=v1",
            "-z",
            "-uall",
        ])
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

        if record.len() < 4 || record.get(2) != Some(&b' ') {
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

fn git_cat_file_batch(
    repo_root: &Path,
    specs: &[String],
) -> Result<HashMap<String, Vec<u8>>, DiffError> {
    if specs.is_empty() {
        return Ok(HashMap::new());
    }

    let valid_specs: Vec<&String> = specs
        .iter()
        .filter(|s| !s.contains('\n') && !s.contains('\r'))
        .collect();
    if valid_specs.is_empty() {
        return Ok(HashMap::new());
    }

    let mut child = Command::new("git")
        .env("LC_ALL", "C")
        .args(["--no-optional-locks", "cat-file", "--batch"])
        .current_dir(repo_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|source| DiffError::GitSpawn {
            repo_root: repo_root.to_path_buf(),
            source,
        })?;

    let mut stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let mut results: HashMap<String, Vec<u8>> = HashMap::with_capacity(valid_specs.len());

    std::thread::scope(|scope| {
        let specs_for_writer = &valid_specs;
        let writer_handle = scope.spawn(move || {
            if let Some(mut sin) = stdin.take() {
                for spec in specs_for_writer {
                    let _ = sin.write_all(spec.as_bytes());
                    let _ = sin.write_all(b"\n");
                }
                let _ = sin.flush();
            }
        });

        if let Some(sout) = stdout {
            let mut reader = BufReader::new(sout);
            let mut header_bytes = Vec::new();
            let mut nl = [0u8; 1];

            for &spec in &valid_specs {
                header_bytes.clear();
                match reader.read_until(b'\n', &mut header_bytes) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let header = String::from_utf8_lossy(&header_bytes);
                let trimmed = header.trim_end_matches(['\r', '\n']);
                if trimmed.ends_with(" missing") || trimmed.ends_with(" ambiguous") {
                    continue;
                }
                let mut parts = trimmed.split_whitespace();
                let (_oid, obj_type, size_str) =
                    match (parts.next(), parts.next(), parts.next()) {
                        (Some(o), Some(t), Some(s)) => (o, t, s),
                        _ => continue,
                    };
                let Ok(size) = size_str.parse::<usize>() else {
                    continue;
                };
                if size > MAX_DIFF_BLOB_BYTES {
                    let mut limited = (&mut reader).take(size as u64);
                    if std::io::copy(&mut limited, &mut std::io::sink()).is_err() {
                        break;
                    }
                    let _ = reader.read_exact(&mut nl);
                    if obj_type == "blob" {
                        results.insert(spec.clone(), vec![0u8]);
                    }
                    continue;
                }
                let mut buf = vec![0u8; size];
                if reader.read_exact(&mut buf).is_err() {
                    break;
                }
                let _ = reader.read_exact(&mut nl);
                if obj_type == "blob" {
                    results.insert(spec.clone(), buf);
                }
            }
        }

        let _ = writer_handle.join();
    });

    let _ = child.wait();
    Ok(results)
}

fn git_show_bytes(repo_root: &Path, spec: &str) -> Result<Option<Vec<u8>>, DiffError> {
    let output = Command::new("git")
        .env("LC_ALL", "C")
        .args(["--no-optional-locks", "show", spec])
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
    let meta = match fs::symlink_metadata(&full) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(source) => return Err(DiffError::ReadFile { path: full, source }),
    };
    let ft = meta.file_type();
    if ft.is_symlink() {
        return match fs::read_link(&full) {
            Ok(target) => Ok(target.to_string_lossy().into_owned().into_bytes()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(source) => Err(DiffError::ReadFile { path: full, source }),
        };
    }
    if ft.is_dir() || !ft.is_file() {
        return Ok(Vec::new());
    }
    if meta.len() > MAX_DIFF_BLOB_BYTES as u64 {
        return Ok(vec![0u8]);
    }
    match fs::read(&full) {
        Ok(bytes) => Ok(bytes),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(source) => Err(DiffError::ReadFile { path: full, source }),
    }
}
