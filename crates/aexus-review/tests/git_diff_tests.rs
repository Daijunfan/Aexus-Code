use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use aexus_contract::DiffScope;
use aexus_review::{FileChangeKind, collect_git_diff};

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
fn collect_git_diff_handles_staged_working_all_and_untracked() {
    let repo = make_temp_dir("git-scopes");
    run_git(&repo, &["init"]);
    fs::write(repo.join("a.txt"), "one\ntwo\nthree\n").unwrap();
    fs::write(repo.join("b.txt"), "keep\nremove_me\n").unwrap();
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "initial"]);

    fs::write(repo.join("a.txt"), "one\ntwo_staged\nthree\n").unwrap();
    run_git(&repo, &["add", "a.txt"]);
    fs::write(repo.join("b.txt"), "keep\nworking_edit\n").unwrap();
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

#[test]
fn collect_git_diff_batched_cat_file_handles_25_mixed_files_accurately() {
    let repo = make_temp_dir("git-batch-25");
    run_git(&repo, &["init"]);
    for i in 0..20 {
        fs::write(
            repo.join(format!("file_{i:02}.rs")),
            format!("fn f_{i}() -> i32 {{\n    {i}\n}}\n"),
        )
        .unwrap();
    }
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-m", "seed 20 files"]);

    for i in 0..10 {
        fs::write(
            repo.join(format!("file_{i:02}.rs")),
            format!("fn f_{i}() -> i32 {{\n    {}\n}}\n", i + 100),
        )
        .unwrap();
        run_git(&repo, &["add", &format!("file_{i:02}.rs")]);
    }
    for i in 10..15 {
        fs::write(
            repo.join(format!("file_{i:02}.rs")),
            format!("fn f_{i}() -> i32 {{\n    {}\n}}\n", i + 200),
        )
        .unwrap();
    }
    for i in 15..20 {
        fs::remove_file(repo.join(format!("file_{i:02}.rs"))).unwrap();
    }
    for i in 20..25 {
        fs::write(
            repo.join(format!("new_{i:02}.rs")),
            format!("pub const N_{i}: usize = {i};\n"),
        )
        .unwrap();
    }

    let staged = collect_git_diff(&repo, DiffScope::Staged).unwrap();
    assert_eq!(staged.len(), 10);
    assert!(staged.iter().all(|d| d.additions == 1 && d.deletions == 1));

    let working = collect_git_diff(&repo, DiffScope::Working).unwrap();
    assert_eq!(working.len(), 15);
    assert_eq!(
        working
            .iter()
            .filter(|d| d.change_kind == FileChangeKind::Deleted)
            .count(),
        5
    );
    assert_eq!(
        working
            .iter()
            .filter(|d| d.change_kind == FileChangeKind::Untracked)
            .count(),
        5
    );

    let all = collect_git_diff(&repo, DiffScope::All).unwrap();
    assert_eq!(all.len(), 25);

    let _ = fs::remove_dir_all(&repo);
}
