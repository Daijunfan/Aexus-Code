use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use aexus_contract::GitFileStatus;
use aexus_fs::{
    CompiledLineMatcher, GitHeadBaseline, WorktreeManager, detect_git_branch,
    fuzzy_highlight_byte_ranges, fuzzy_match_byte_indices, fuzzy_match_ranges, git_commit,
    git_discard_paths, git_head_baseline_for_file, git_head_file_content, git_stage_all,
    git_stage_paths, git_status_short_and_diff, git_status_summary, git_unstage_all,
    git_unstage_paths, git_worktree_prune, git_worktree_remove_or_prune,
    parse_git_status_porcelain_branch_z, write_string_atomic,
};

static COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "aexus-fs-git-test-{prefix}-{}-{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run_git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

fn init_repo(prefix: &str) -> TempDir {
    let dir = TempDir::new(prefix);
    run_git(dir.path(), &["init", "-b", "main"]);
    run_git(dir.path(), &["config", "user.email", "test@aexus.dev"]);
    run_git(dir.path(), &["config", "user.name", "Aexus Test"]);
    run_git(dir.path(), &["config", "commit.gpgsign", "false"]);
    dir
}

#[test]
fn git_branch_detection_supports_normal_subdir_and_linked_worktree() {
    let repo = init_repo("branch");
    let root = repo.path();

    // Unborn branch read straight from .git/HEAD
    assert_eq!(detect_git_branch(root).as_deref(), Some("main"));

    write_string_atomic(root.join("src/lib.rs"), "pub fn a() {}\n").unwrap();
    git_stage_all(root).unwrap();
    let msg = git_commit(root, "initial commit", false).unwrap();
    assert!(msg.contains("initial commit"));

    // Subdirectory resolves upward to .git/HEAD
    assert_eq!(detect_git_branch(&root.join("src")).as_deref(), Some("main"));

    // Linked worktree `.git` file resolution
    let wt_parent = TempDir::new("branch-wt");
    let wt_dir = wt_parent.path().join("feat-wt");
    let mgr = WorktreeManager::new(root);
    mgr.create_worktree(&wt_dir, Some("feat/git-mod"), true, None)
        .unwrap();
    assert_eq!(detect_git_branch(&wt_dir).as_deref(), Some("feat/git-mod"));

    // Remove and prune via unified helper
    git_worktree_remove_or_prune(root, &wt_dir).unwrap();
    assert!(!wt_dir.exists());
    git_worktree_prune(root).unwrap();

    // Outside git repo returns None
    let non_repo = TempDir::new("no-git");
    assert_eq!(detect_git_branch(non_repo.path()), None);
}

#[test]
fn git_status_stage_unstage_discard_head_and_commit_end_to_end() {
    let repo = init_repo("ops");
    let root = repo.path();

    write_string_atomic(root.join(".gitignore"), "*.log\n").unwrap();
    write_string_atomic(root.join("a.txt"), "v1\n").unwrap();
    write_string_atomic(root.join("b.txt"), "keep\n").unwrap();
    git_stage_paths(root, &[".gitignore", "a.txt", "b.txt"]).unwrap();
    git_commit(root, "seed", false).unwrap();

    // Modify a.txt, modify b.txt, create untracked c.txt and ignored debug.log
    write_string_atomic(root.join("a.txt"), "v2\n").unwrap();
    write_string_atomic(root.join("b.txt"), "dirty\n").unwrap();
    write_string_atomic(root.join("c.txt"), "new\n").unwrap();
    write_string_atomic(root.join("debug.log"), "ignored\n").unwrap();

    // HEAD baseline checks
    assert_eq!(
        git_head_file_content(root, Path::new("a.txt")).unwrap().as_deref(),
        Some("v1\n")
    );
    assert_eq!(
        git_head_file_content(root, Path::new("c.txt")).unwrap(),
        None
    );
    assert_eq!(
        git_head_baseline_for_file(&root.join("a.txt")),
        GitHeadBaseline::Tracked("v1\n".to_owned())
    );
    assert_eq!(
        git_head_baseline_for_file(&root.join("c.txt")),
        GitHeadBaseline::Untracked
    );
    assert_eq!(
        git_head_baseline_for_file(&root.join("debug.log")),
        GitHeadBaseline::NotInRepo
    );

    // Stage a.txt only
    git_stage_paths(root, &["a.txt"]).unwrap();
    let summary = git_status_summary(root).unwrap();
    assert_eq!(summary.branch.as_deref(), Some("main"));
    assert_eq!(summary.staged_files, vec!["a.txt"]);
    assert_eq!(summary.unstaged_files, vec!["b.txt"]);
    assert_eq!(summary.untracked_files, vec!["c.txt"]);

    // Short status & diff summary
    let (short_st, diff_txt) = git_status_short_and_diff(root, true, 4_000).unwrap();
    assert!(short_st.contains("main"));
    assert!(diff_txt.contains("dirty"));

    // Unstage a.txt
    git_unstage_paths(root, &["a.txt"]).unwrap();
    let after_unstage = git_status_summary(root).unwrap();
    assert!(after_unstage.staged_files.is_empty());
    assert!(after_unstage.unstaged_files.contains(&"a.txt".to_owned()));

    // Discard tracked b.txt + untracked c.txt together
    git_discard_paths(root, &["b.txt", "c.txt"]).unwrap();
    assert_eq!(fs::read_to_string(root.join("b.txt")).unwrap(), "keep\n");
    assert!(!root.join("c.txt").exists());

    // Stage all & unstage all, then commit with stage_all = true
    git_stage_all(root).unwrap();
    assert_eq!(git_status_summary(root).unwrap().staged_files, vec!["a.txt"]);
    git_unstage_all(root).unwrap();
    assert!(git_status_summary(root).unwrap().staged_files.is_empty());

    let commit_summary = git_commit(root, "update a.txt", true).unwrap();
    assert!(commit_summary.contains("update a.txt"));
    let clean = git_status_summary(root).unwrap();
    assert!(clean.entries.is_empty());
    assert_eq!(
        git_head_file_content(root, Path::new("a.txt")).unwrap().as_deref(),
        Some("v2\n")
    );
}

#[test]
fn porcelain_branch_parser_extracts_ahead_behind_and_renames() {
    let raw = concat!(
        "## feat/refactor...origin/feat/refactor [ahead 3, behind 1]\0",
        "M  src/lib.rs\0",
        " M src/main.rs\0",
        "R  src/new_name.rs\0src/old_name.rs\0",
        "?? scratch.txt\0",
    );
    let parsed = parse_git_status_porcelain_branch_z(raw);
    assert_eq!(parsed.branch.as_deref(), Some("feat/refactor"));
    assert_eq!(parsed.upstream.as_deref(), Some("origin/feat/refactor"));
    assert_eq!(parsed.ahead, 3);
    assert_eq!(parsed.behind, 1);
    assert_eq!(parsed.staged_files, vec!["src/lib.rs", "src/new_name.rs"]);
    assert_eq!(parsed.unstaged_files, vec!["src/main.rs"]);
    assert_eq!(parsed.untracked_files, vec!["scratch.txt"]);

    let renamed = parsed
        .entries
        .iter()
        .find(|e| e.path == "src/new_name.rs")
        .unwrap();
    assert_eq!(renamed.old_path.as_deref(), Some("src/old_name.rs"));
    assert_eq!(renamed.status, GitFileStatus::Renamed);
}

#[test]
fn compiled_line_matcher_and_fuzzy_ergonomics_work_with_unicode() {
    // CompiledLineMatcher regex + whole-word + replace
    let re = CompiledLineMatcher::new(r"foo_\d+", true, Some(true), false).unwrap();
    assert!(re.is_match("let x = foo_42 + foo_99;"));
    assert_eq!(re.find_ranges("foo_1 and foo_22").len(), 2);
    let (replaced, count) = re.replace_all_literal("foo_1 + foo_22", "BAR");
    assert_eq!(count, 2);
    assert_eq!(replaced, "BAR + BAR");

    let ww = CompiledLineMatcher::new("cat", false, Some(false), true).unwrap();
    assert_eq!(ww.find_ranges("Cat category CAT").len(), 2);

    // Ergonomic fuzzy helpers for sidebar & OmniJump
    let (score, ranges) = fuzzy_match_ranges("oj", "OmniJump.rs").unwrap();
    assert!(score > 0);
    assert_eq!(ranges, fuzzy_highlight_byte_ranges("oj", "OmniJump.rs"));

    let (idx_score, byte_indices) = fuzzy_match_byte_indices("搜索rs", "中文搜索_main.rs").unwrap();
    assert!(idx_score > 0);
    assert_eq!(byte_indices.len(), 4);
    for idx in byte_indices {
        assert!("中文搜索_main.rs".is_char_boundary(idx));
    }
    assert!(fuzzy_match_byte_indices("zzz", "OmniJump.rs").is_none());
}

#[test]
fn subdirectory_workspace_git_ops_unborn_discard_and_target_named_search_root() {
    use aexus_fs::{git_discard_all, search_workspace, walk_workspace_files};

    // 1. Unborn / empty-index discard_all + unstage_all must not fail
    let unborn = init_repo("unborn-discard");
    write_string_atomic(unborn.path().join("draft.txt"), "scratch\n").unwrap();
    git_unstage_all(unborn.path()).unwrap();
    git_discard_all(unborn.path(), true).unwrap();
    assert!(!unborn.path().join("draft.txt").exists());

    // 2. Monorepo subdirectory workspace root scoping & HEAD content lookup
    let mono = init_repo("monorepo-subdir");
    write_string_atomic(mono.path().join("packages/web/src/app.ts"), "export const v = 1;\n")
        .unwrap();
    write_string_atomic(mono.path().join("packages/api/lib.rs"), "pub fn api() {}\n").unwrap();
    git_stage_all(mono.path()).unwrap();
    git_commit(mono.path(), "seed monorepo", false).unwrap();

    write_string_atomic(mono.path().join("packages/web/src/app.ts"), "export const v = 2;\n")
        .unwrap();
    write_string_atomic(mono.path().join("packages/web/src/new.ts"), "export const n = 1;\n")
        .unwrap();
    write_string_atomic(mono.path().join("packages/api/lib.rs"), "pub fn api_v2() {}\n").unwrap();

    let web_root = mono.path().join("packages/web");
    assert_eq!(
        git_head_file_content(&web_root, Path::new("src/app.ts"))
            .unwrap()
            .as_deref(),
        Some("export const v = 1;\n")
    );
    let sub_summary = git_status_summary(&web_root).unwrap();
    assert_eq!(sub_summary.unstaged_files, vec!["src/app.ts"]);
    assert_eq!(sub_summary.untracked_files, vec!["src/new.ts"]);

    git_stage_paths(&web_root, &sub_summary.unstaged_files).unwrap();
    let after_stage = git_status_summary(&web_root).unwrap();
    assert_eq!(after_stage.staged_files, vec!["src/app.ts"]);

    // 3. Workspace root itself named `target` must not self-filter at depth 0
    let named_parent = TempDir::new("root-named-target");
    let target_ws = named_parent.path().join("target");
    write_string_atomic(target_ws.join("src/main.rs"), "const NEEDLE_ROOT_TARGET: u8 = 7;\n")
        .unwrap();
    let walked = walk_workspace_files(&target_ws, 20).unwrap();
    assert_eq!(walked, vec!["src/main.rs"]);
    let hits = search_workspace(&target_ws, "NEEDLE_ROOT_TARGET", false, 10).unwrap();
    assert_eq!(hits.len(), 1);

    // 4. Staged deletion (`git rm`) restored cleanly by `git_discard_paths`
    write_string_atomic(mono.path().join("packages/web/keep.txt"), "precious\n").unwrap();
    git_stage_paths(mono.path(), &["packages/web/keep.txt"]).unwrap();
    git_commit(mono.path(), "add keep.txt", false).unwrap();
    run_git(mono.path(), &["rm", "packages/web/keep.txt"]);
    assert!(!mono.path().join("packages/web/keep.txt").exists());
    git_discard_paths(&web_root, &["keep.txt"]).unwrap();
    assert_eq!(
        fs::read_to_string(mono.path().join("packages/web/keep.txt")).unwrap(),
        "precious\n"
    );

    // 5. `.git/HEAD` & `.git/index` allowed through watcher filter while `.git/index.lock` & objects are ignored
    assert!(!aexus_fs::watcher::is_ignored_watch_path(Path::new("/repo/.git/HEAD")));
    assert!(!aexus_fs::watcher::is_ignored_watch_path(Path::new("/repo/.git/index")));
    assert!(aexus_fs::watcher::is_ignored_watch_path(Path::new("/repo/.git/index.lock")));
    assert!(aexus_fs::watcher::is_ignored_watch_path(Path::new("/repo/.git/objects/aa/bb")));

    // 6. Search column is 1-based character column on UTF-8 lines + OmniJump async tab dedup
    write_string_atomic(
        target_ws.join("src/utf8.rs"),
        "const 中文前缀 = UTF8_COL_TARGET;\n",
    )
    .unwrap();
    let utf8_hits = search_workspace(&target_ws, "UTF8_COL_TARGET", false, 10).unwrap();
    assert_eq!(utf8_hits.len(), 1);
    assert_eq!(utf8_hits[0].column, "const 中文前缀 = ".chars().count() + 1);

    let mut oj = aexus_fs::OmniJumpIndex::new();
    let file_uri = "file:///workspace/src/main.rs".to_owned();
    let item = aexus_contract::JumpItem {
        kind: aexus_contract::JumpItemKind::File,
        title: "main.rs".to_owned(),
        subtitle: Some("src".to_owned()),
        target_uri: file_uri.clone(),
        score: 0,
    };
    oj.set_open_and_recent_files(std::slice::from_ref(&file_uri), vec![item.clone()]);
    oj.set_files(vec![item]);
    assert_eq!(oj.query("main.rs", 10).len(), 1);
}
