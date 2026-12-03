//! Transport-abstracted remote SSH Git diff collection.
//!
//! Absorbs remote Git diff inspection from `aexus-ui` while keeping `aexus-review`
//! completely decoupled from `aexus-remote`, `aexus-ui`, and any specific async runtime.

use std::future::Future;

use aexus_contract::{DiffScope, HostId, ResourceId};

use super::histogram::compute_histogram_diff;
use super::{DiffError, FileChangeKind, FileDiff};

/// Default maximum number of remote files diffed in a single refresh pass.
pub const DEFAULT_MAX_REMOTE_DIFF_FILES: usize = 30;

const REMOTE_STATUS_TIMEOUT_MS: u64 = 10_000;
const REMOTE_SHOW_TIMEOUT_MS: u64 = 8_000;

/// Minimal remote command execution result decoupled from `aexus-remote`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteGitExecOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// Async transport abstraction for collecting Git diffs over remote hosts (`aexus-ssh://`).
///
/// Consumers with an `aexus_remote::RemoteService` can implement this trait on a thin adapter
/// or call [`collect_remote_git_diff_with`] with async closures.
pub trait RemoteGitTransport {
    fn exec<'a>(
        &'a self,
        host: &'a HostId,
        command: &'a str,
        cwd: Option<&'a str>,
        timeout_ms: Option<u64>,
    ) -> impl Future<Output = Result<RemoteGitExecOutput, String>> + 'a;

    fn read_text<'a>(
        &'a self,
        resource: &'a ResourceId,
    ) -> impl Future<Output = Result<String, String>> + 'a;
}

/// Collects live Git diffs for a remote workspace (`aexus-ssh://<host>/<path>`) using
/// [`DEFAULT_MAX_REMOTE_DIFF_FILES`] as the file cap.
pub async fn collect_remote_git_diff<T: RemoteGitTransport>(
    transport: &T,
    root: &ResourceId,
    scope: DiffScope,
) -> Result<Vec<FileDiff>, DiffError> {
    collect_remote_git_diff_with_limit(transport, root, scope, DEFAULT_MAX_REMOTE_DIFF_FILES).await
}

/// Collects live Git diffs for a remote workspace with an explicit `max_files` cap.
pub async fn collect_remote_git_diff_with_limit<T: RemoteGitTransport>(
    transport: &T,
    root: &ResourceId,
    scope: DiffScope,
    max_files: usize,
) -> Result<Vec<FileDiff>, DiffError> {
    collect_remote_git_diff_with(
        root,
        scope,
        max_files,
        |host, cmd, cwd, timeout| async move {
            transport
                .exec(&host, &cmd, cwd.as_deref(), timeout)
                .await
        },
        |resource| async move { transport.read_text(&resource).await },
    )
    .await
}

/// Closure-driven remote Git diff collector for ergonomic integration without defining a trait impl.
pub async fn collect_remote_git_diff_with<ExecFn, ExecFut, ReadFn, ReadFut>(
    root: &ResourceId,
    scope: DiffScope,
    max_files: usize,
    exec: ExecFn,
    read_text: ReadFn,
) -> Result<Vec<FileDiff>, DiffError>
where
    ExecFn: Fn(HostId, String, Option<String>, Option<u64>) -> ExecFut,
    ExecFut: Future<Output = Result<RemoteGitExecOutput, String>>,
    ReadFn: Fn(ResourceId) -> ReadFut,
    ReadFut: Future<Output = Result<String, String>>,
{
    if max_files == 0 {
        return Ok(Vec::new());
    }

    let status_res = exec(
        root.host.clone(),
        "git --no-optional-locks -c core.quotepath=false status --porcelain=v1 -uall".to_owned(),
        Some(root.path.clone()),
        Some(REMOTE_STATUS_TIMEOUT_MS),
    )
    .await
    .map_err(|message| DiffError::RemoteCommandFailed { message })?;

    if status_res.exit_code != 0 {
        let stderr = status_res.stderr.trim();
        let message = if stderr.is_empty() {
            format!("remote git status exited with status {}", status_res.exit_code)
        } else {
            stderr.to_owned()
        };
        return Err(DiffError::RemoteCommandFailed { message });
    }

    let mut out = Vec::new();
    for raw_line in status_res.stdout.lines() {
        if raw_line.len() < 4 || out.len() >= max_files {
            continue;
        }
        let bytes = raw_line.as_bytes();
        if bytes.get(2) != Some(&b' ') || !raw_line.is_char_boundary(3) {
            continue;
        }
        let idx_st = bytes[0] as char;
        let wt_st = bytes[1] as char;
        if idx_st == '!' || wt_st == '!' {
            continue;
        }

        let is_untracked = idx_st == '?' && wt_st == '?';
        let include = match scope {
            DiffScope::Staged => !is_untracked && idx_st != ' ',
            DiffScope::Working => is_untracked || wt_st != ' ',
            DiffScope::All => true,
        };
        if !include {
            continue;
        }

        let rest = &raw_line[3..];
        let is_rename_or_copy = matches!(idx_st, 'R' | 'C') || matches!(wt_st, 'R' | 'C');
        let (old_rel, rel_path) = if is_rename_or_copy
            && let Some((old_p, new_p)) = rest.split_once(" -> ")
        {
            (
                Some(strip_porcelain_quotes(old_p.trim())),
                strip_porcelain_quotes(new_p.trim()),
            )
        } else {
            (None, strip_porcelain_quotes(rest.trim()))
        };
        if rel_path.is_empty() || rel_path.ends_with('/') {
            continue;
        }

        let change_kind = classify_remote_change(scope, idx_st, wt_st, is_untracked);
        let old_ref = old_rel.as_deref().unwrap_or(&rel_path);

        let old_text = if matches!(
            change_kind,
            FileChangeKind::Untracked | FileChangeKind::Added
        ) {
            String::new()
        } else {
            let spec = match scope {
                DiffScope::Working if idx_st != ' ' => format!(":{rel_path}"),
                _ => format!("HEAD:{old_ref}"),
            };
            let cmd = format!("git --no-optional-locks show {}", sh_quote_single(&spec));
            exec(
                root.host.clone(),
                cmd,
                Some(root.path.clone()),
                Some(REMOTE_SHOW_TIMEOUT_MS),
            )
            .await
            .ok()
            .filter(|r| r.exit_code == 0)
            .map(|r| r.stdout)
            .unwrap_or_default()
        };

        let full_remote_path = format!("{}/{}", root.path.trim_end_matches('/'), rel_path);
        let file_res = ResourceId::remote(root.host.clone(), full_remote_path);

        let mut is_binary = old_text.contains('\0') || old_text.contains('\u{FFFD}');
        let new_text = if change_kind == FileChangeKind::Deleted {
            String::new()
        } else if scope == DiffScope::Staged {
            let spec = format!(":{rel_path}");
            let cmd = format!("git --no-optional-locks show {}", sh_quote_single(&spec));
            exec(
                root.host.clone(),
                cmd,
                Some(root.path.clone()),
                Some(REMOTE_SHOW_TIMEOUT_MS),
            )
            .await
            .ok()
            .filter(|r| r.exit_code == 0)
            .map(|r| r.stdout)
            .unwrap_or_default()
        } else {
            match read_text(file_res.clone()).await {
                Ok(text) => text,
                Err(err) => {
                    let lower = err.to_ascii_lowercase();
                    if lower.contains("utf-8")
                        || lower.contains("utf8")
                        || lower.contains("binary")
                        || lower.contains("invalid data")
                    {
                        is_binary = true;
                    }
                    String::new()
                }
            }
        };
        if new_text.contains('\0') || new_text.contains('\u{FFFD}') {
            is_binary = true;
        }

        let fd = if is_binary {
            FileDiff {
                resource: file_res,
                old_path: old_rel,
                change_kind,
                hunks: Vec::new(),
                additions: 0,
                deletions: 0,
                is_binary: true,
            }
        } else {
            let mut computed = compute_histogram_diff(&old_text, &new_text, file_res);
            computed.old_path = old_rel;
            computed.change_kind = change_kind;
            computed
        };
        if fd.is_binary
            || !fd.hunks.is_empty()
            || matches!(
                fd.change_kind,
                FileChangeKind::Added
                    | FileChangeKind::Deleted
                    | FileChangeKind::Renamed
                    | FileChangeKind::Untracked
            )
        {
            out.push(fd);
        }
    }

    Ok(out)
}

fn classify_remote_change(
    scope: DiffScope,
    idx_st: char,
    wt_st: char,
    is_untracked: bool,
) -> FileChangeKind {
    if is_untracked {
        FileChangeKind::Untracked
    } else if scope == DiffScope::Staged {
        match idx_st {
            'A' => FileChangeKind::Added,
            'D' => FileChangeKind::Deleted,
            'R' => FileChangeKind::Renamed,
            _ => FileChangeKind::Modified,
        }
    } else if idx_st == 'R' || wt_st == 'R' {
        FileChangeKind::Renamed
    } else if idx_st == 'A' {
        FileChangeKind::Added
    } else if wt_st == 'D' || (idx_st == 'D' && wt_st == ' ') {
        FileChangeKind::Deleted
    } else {
        FileChangeKind::Modified
    }
}

fn strip_porcelain_quotes(raw: &str) -> String {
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

fn sh_quote_single(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    fn block_on_ready<F: Future>(fut: F) -> F::Output {
        let mut fut = pin!(fut);
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(val) => val,
            Poll::Pending => panic!("test mock future should resolve immediately"),
        }
    }

    struct MockRemoteTransport {
        status_stdout: String,
        blobs: HashMap<String, String>,
        files: HashMap<String, String>,
    }

    impl RemoteGitTransport for MockRemoteTransport {
        async fn exec<'a>(
            &'a self,
            _host: &'a HostId,
            command: &'a str,
            _cwd: Option<&'a str>,
            _timeout_ms: Option<u64>,
        ) -> Result<RemoteGitExecOutput, String> {
            if command.contains("status --porcelain") {
                return Ok(RemoteGitExecOutput {
                    exit_code: 0,
                    stdout: self.status_stdout.clone(),
                    stderr: String::new(),
                });
            }
            if let Some(rest) = command.split("show ").nth(1) {
                let spec = rest.trim().trim_matches('\'');
                if let Some(content) = self.blobs.get(spec) {
                    return Ok(RemoteGitExecOutput {
                        exit_code: 0,
                        stdout: content.clone(),
                        stderr: String::new(),
                    });
                }
            }
            Ok(RemoteGitExecOutput {
                exit_code: 1,
                stdout: String::new(),
                stderr: "missing".to_owned(),
            })
        }

        async fn read_text<'a>(&'a self, resource: &'a ResourceId) -> Result<String, String> {
            self.files
                .get(&resource.path)
                .cloned()
                .ok_or_else(|| format!("not found: {}", resource.path))
        }
    }

    #[test]
    fn collect_remote_git_diff_supports_staged_working_all_and_renames() {
        let mut blobs = HashMap::new();
        blobs.insert("HEAD:src/lib.rs".to_owned(), "fn a() {}\n".to_owned());
        blobs.insert(":src/lib.rs".to_owned(), "fn a_staged() {}\n".to_owned());
        blobs.insert("HEAD:old.rs".to_owned(), "let v = 1;\n".to_owned());
        blobs.insert(":new.rs".to_owned(), "let v = 2;\n".to_owned());

        let mut files = HashMap::new();
        files.insert("/srv/app/src/lib.rs".to_owned(), "fn a_working() {}\n".to_owned());
        files.insert("/srv/app/new.rs".to_owned(), "let v = 2;\n".to_owned());
        files.insert("/srv/app/untracked.txt".to_owned(), "hello remote\n".to_owned());

        let transport = MockRemoteTransport {
            status_stdout: "MM src/lib.rs\nR  old.rs -> new.rs\n?? untracked.txt\n".to_owned(),
            blobs,
            files,
        };
        let root = ResourceId::remote("prod-box", "/srv/app");

        let staged = block_on_ready(collect_remote_git_diff(&transport, &root, DiffScope::Staged))
            .unwrap();
        assert_eq!(staged.len(), 2);
        assert_eq!(staged[0].resource.host.as_str(), "prod-box");
        assert_eq!(staged[0].resource.path, "/srv/app/src/lib.rs");
        assert_eq!(staged[1].change_kind, FileChangeKind::Renamed);
        assert_eq!(staged[1].old_path.as_deref(), Some("old.rs"));

        let working =
            block_on_ready(collect_remote_git_diff(&transport, &root, DiffScope::Working)).unwrap();
        assert_eq!(working.len(), 2);
        assert_eq!(working[1].change_kind, FileChangeKind::Untracked);
        assert_eq!(working[1].additions, 1);

        let all =
            block_on_ready(collect_remote_git_diff_with_limit(&transport, &root, DiffScope::All, 2))
                .unwrap();
        assert_eq!(all.len(), 2, "max_files limit must be enforced");
    }
}
