use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use aexus_contract::{
    EngineKind, GitFileStatus, HostId, HostSource, HostSpec, JumpItemKind, OsKind,
    SessionId, SessionState, SessionSummary, TerminalId, TerminalSummary, WorkspaceFolder,
    WorkspaceId,
};
use aexus_fs::{
    CloneMethod, FsChangeKind, OmniJumpIndex, WorktreeManager, WorkspaceWatcher,
    classify_porcelain_xy, clone_directory_cow, format_worktree_label, fuzzy_score,
    join_normalized, list_directory, local_resource, normalize_local_path, normalize_remote_path,
    parse_git_status_porcelain_z, parse_worktree_porcelain, read_file_string,
    relative_display_path, relative_display_str, remote_resource, resource_to_local_path,
    search_workspace, search_workspace_async, write_file_atomic, write_string_atomic,
};

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let id = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let path = std::env::temp_dir().join(format!("aexus-fs-test-{prefix}-{pid}-{id}"));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp test dir");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn run_git(dir: &Path, args: &[&str]) {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("invoke git");
    assert!(
        out.status.success(),
        "git {:?} failed: stdout={}, stderr={}",
        args,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

fn init_temp_git_repo(prefix: &str) -> TempDir {
    let dir = TempDir::new(prefix);
    run_git(dir.path(), &["init"]);
    run_git(dir.path(), &["config", "user.email", "test@aexus.dev"]);
    run_git(dir.path(), &["config", "user.name", "Aexus Test"]);
    run_git(dir.path(), &["config", "commit.gpgsign", "false"]);
    dir
}

#[test]
fn path_normalization_mac_and_windows() {
    // Unix / macOS
    assert_eq!(
        normalize_local_path("/Users/djf/develop//Aexus-Code/./crates/../Cargo.toml"),
        "/Users/djf/develop/Aexus-Code/Cargo.toml"
    );
    assert_eq!(normalize_local_path("/"), "/");
    assert_eq!(normalize_local_path("/tmp/dir/"), "/tmp/dir");

    // Windows drive letters, backslashes, extended-length prefixes, URI leading slash
    assert_eq!(
        normalize_local_path(r"c:\Users\dev\project\..\src\main.rs"),
        "C:/Users/dev/src/main.rs"
    );
    assert_eq!(normalize_local_path(r"\\?\C:\Users\dev\repo\"), "C:/Users/dev/repo");
    assert_eq!(normalize_local_path("/d:/work/file.txt"), "D:/work/file.txt");
    assert_eq!(normalize_local_path(r"C:\"), "C:/");

    // UNC paths
    assert_eq!(
        normalize_local_path(r"\\server\share\dir\..\file.txt"),
        "//server/share/file.txt"
    );
    assert_eq!(
        normalize_local_path(r"\\?\UNC\filesrv\code\a\b\"),
        "//filesrv/code/a/b"
    );

    // Remote POSIX paths
    assert_eq!(
        normalize_remote_path("/home/ubuntu//app/./src/../Cargo.toml"),
        "/home/ubuntu/app/Cargo.toml"
    );
    assert_eq!(normalize_remote_path("~/projects//aexus/"), "~/projects/aexus");
    assert_eq!(normalize_remote_path(""), "/");

    // Relative display and join helpers
    assert_eq!(
        relative_display_str(r"C:\Users\dev\repo", r"c:/Users/dev/repo/src/lib.rs"),
        "src/lib.rs"
    );
    assert_eq!(
        relative_display_str("/Users/djf/repo", "/Users/djf/repo/crates/aexus-fs"),
        "crates/aexus-fs"
    );
    assert_eq!(
        join_normalized("/Users/djf/repo/", r"src\main.rs"),
        "/Users/djf/repo/src/main.rs"
    );

    // ResourceId helpers
    let local = local_resource(Path::new("/tmp/aexus/../demo/file.rs"));
    assert!(local.is_local());
    assert_eq!(local.path, "/tmp/demo/file.rs");
    assert_eq!(
        resource_to_local_path(&local),
        Some(PathBuf::from("/tmp/demo/file.rs"))
    );

    let remote = remote_resource("prod-box", "/srv/app//config/../main.rs");
    assert!(!remote.is_local());
    assert_eq!(remote.path, "/srv/app/main.rs");
    assert_eq!(resource_to_local_path(&remote), None);
}

#[test]
fn atomic_file_read_write_roundtrip() {
    let dir = TempDir::new("atomic-io");
    let nested = dir.path().join("deep/nested/config.json");

    write_string_atomic(&nested, "{\"ok\":true}\n").expect("atomic write");
    assert_eq!(read_file_string(&nested).expect("read"), "{\"ok\":true}\n");

    // Overwrite existing file atomically and ensure no leftover temp files remain.
    write_file_atomic(&nested, b"updated-content").expect("atomic overwrite");
    assert_eq!(
        read_file_string(&nested).expect("read overwritten"),
        "updated-content"
    );

    let siblings: Vec<String> = fs::read_dir(nested.parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(siblings, vec!["config.json".to_owned()]);
}

#[test]
fn tree_listing_honors_gitignore_sorts_folders_first_and_enriches_git_status() {
    let repo = init_temp_git_repo("tree");
    let root = repo.path();

    write_string_atomic(root.join(".gitignore"), "ignored_dir/\n*.log\n").unwrap();
    write_string_atomic(root.join("z_file.txt"), "hello").unwrap();
    write_string_atomic(root.join("a_file.txt"), "world").unwrap();
    write_string_atomic(root.join("debug.log"), "should be ignored").unwrap();
    write_string_atomic(root.join("ignored_dir/secret.txt"), "ignored").unwrap();
    write_string_atomic(root.join("src/lib.rs"), "pub fn init() {}").unwrap();
    write_string_atomic(root.join("beta_dir/readme.md"), "# Beta").unwrap();

    run_git(root, &["add", ".gitignore", "a_file.txt", "src/lib.rs"]);
    run_git(root, &["commit", "-m", "initial"]);

    // Modify tracked file and leave z_file.txt & beta_dir/readme.md untracked.
    write_string_atomic(root.join("src/lib.rs"), "pub fn init() { println!(\"hi\"); }").unwrap();

    let entries = list_directory(root, None, 1).expect("list_directory");
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();

    // Folders first alphabetically: beta_dir, src; then files: .gitignore, a_file.txt, z_file.txt.
    // .git, ignored_dir, and debug.log must be excluded.
    assert!(!names.contains(&".git"));
    assert!(!names.contains(&"ignored_dir"));
    assert!(!names.contains(&"debug.log"));
    assert_eq!(
        names,
        vec!["beta_dir", "src", ".gitignore", "a_file.txt", "z_file.txt"]
    );

    let src_dir = entries.iter().find(|e| e.name == "src").unwrap();
    assert!(src_dir.is_dir);
    assert_eq!(src_dir.git_status, Some(GitFileStatus::Modified));

    let z_file = entries.iter().find(|e| e.name == "z_file.txt").unwrap();
    assert!(!z_file.is_dir);
    assert_eq!(z_file.git_status, Some(GitFileStatus::Untracked));

    let a_file = entries.iter().find(|e| e.name == "a_file.txt").unwrap();
    assert_eq!(a_file.git_status, None);

    // Scoped subdirectory listing
    let src_entries = list_directory(root, Some("src"), 1).expect("list src");
    assert_eq!(src_entries.len(), 1);
    assert_eq!(src_entries[0].path, "src/lib.rs");
    assert_eq!(src_entries[0].git_status, Some(GitFileStatus::Modified));

    // Porcelain parser unit checks
    let parsed = parse_git_status_porcelain_z(
        " M src/lib.rs\0A  src/new.rs\0R  src/renamed.rs\0src/old.rs\0?? notes.md\0UU conflict.rs\0",
    );
    assert_eq!(parsed.get("src/lib.rs"), Some(&GitFileStatus::Modified));
    assert_eq!(parsed.get("src/new.rs"), Some(&GitFileStatus::Added));
    assert_eq!(parsed.get("src/renamed.rs"), Some(&GitFileStatus::Renamed));
    assert_eq!(parsed.get("notes.md"), Some(&GitFileStatus::Untracked));
    assert_eq!(parsed.get("conflict.rs"), Some(&GitFileStatus::Conflicted));
    assert_eq!(classify_porcelain_xy('D', ' '), Some(GitFileStatus::Deleted));
}

#[tokio::test]
async fn search_workspace_supports_literal_regex_and_skips_binary_and_ignored() {
    let dir = TempDir::new("search");
    let root = dir.path();

    write_string_atomic(root.join(".gitignore"), "ignored.txt\n").unwrap();
    write_string_atomic(
        root.join("src/main.rs"),
        "fn main() {\n    let token = \"AEXUS_NEEDLE_42\";\n    println!(\"{token}\");\n}\n",
    )
    .unwrap();
    write_string_atomic(
        root.join("src/other.rs"),
        "// another AEXUS_NEEDLE_99 reference\n",
    )
    .unwrap();
    // Should be skipped: .gitignore, target/, node_modules/, .git/, and binary file with NUL.
    write_string_atomic(root.join("ignored.txt"), "AEXUS_NEEDLE_IGNORED\n").unwrap();
    write_string_atomic(root.join("target/out.txt"), "AEXUS_NEEDLE_TARGET\n").unwrap();
    write_string_atomic(root.join("node_modules/pkg/index.js"), "AEXUS_NEEDLE_NM\n").unwrap();
    write_string_atomic(root.join(".git/HEAD"), "AEXUS_NEEDLE_GIT\n").unwrap();
    write_file_atomic(root.join("bin.dat"), b"AEXUS_NEEDLE_BIN\x00binarydata").unwrap();

    // Literal search
    let literal = search_workspace(root, "AEXUS_NEEDLE_42", false, 50).expect("literal search");
    assert_eq!(literal.len(), 1);
    assert_eq!(literal[0].line, 2);
    assert!(literal[0].column > 1);
    assert!(literal[0].line_text.contains("AEXUS_NEEDLE_42"));
    assert!(literal[0].resource.path.ends_with("src/main.rs"));

    // Regex search via async wrapper
    let regex_matches = search_workspace_async(
        root.to_path_buf(),
        r"AEXUS_NEEDLE_\d+".to_owned(),
        true,
        50,
    )
    .await
    .expect("regex search");
    assert_eq!(regex_matches.len(), 2);

    // Max results capping
    let capped = search_workspace(root, r"AEXUS_NEEDLE_\d+", true, 1).expect("capped search");
    assert_eq!(capped.len(), 1);
}

#[tokio::test]
async fn workspace_watcher_debounces_and_broadcasts_events() {
    let dir = TempDir::new("watcher");
    let root = dir.path();

    let watcher = WorkspaceWatcher::new(root, Duration::from_millis(60)).expect("start watcher");
    let mut rx = watcher.subscribe();

    // Give the OS watcher a brief moment to register.
    tokio::time::sleep(Duration::from_millis(50)).await;

    let file_path = root.join("watched.txt");
    write_string_atomic(&file_path, "v1").unwrap();

    let event = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match rx.recv().await {
                Ok(ev) if ev.paths.iter().any(|p| p.ends_with("watched.txt")) => return ev,
                Ok(_) => continue,
                Err(e) => panic!("watcher broadcast error: {e}"),
            }
        }
    })
    .await
    .expect("timed out waiting for filesystem watch event");

    assert!(event.paths.iter().any(|p| p.ends_with("watched.txt")));
    assert_ne!(event.kind, FsChangeKind::Removed);
}

#[test]
fn worktree_porcelain_parsing_and_detached_label_formatting() {
    let sample = "\
worktree /Users/djf/repo
HEAD 1234567890abcdef1234567890abcdef12345678
branch refs/heads/main

worktree /Users/djf/wt-detached
HEAD a1b2c3d4e5f60718293a4b5c6d7e8f9012345678
detached
";

    let wts = parse_worktree_porcelain(sample);
    assert_eq!(wts.len(), 2);

    assert!(wts[0].is_main);
    assert!(!wts[0].is_detached);
    assert_eq!(wts[0].branch.as_deref(), Some("main"));
    assert_eq!(format_worktree_label(&wts[0]), "main");

    assert!(!wts[1].is_main);
    assert!(wts[1].is_detached);
    assert_eq!(wts[1].branch, None);
    assert_eq!(format_worktree_label(&wts[1]), "wt-detached @a1b2c3d");
}

#[test]
fn worktree_manager_list_create_remove_and_cow_clone() {
    let repo = init_temp_git_repo("worktree-repo");
    let root = repo.path();

    write_string_atomic(root.join("README.md"), "# Worktree Test\n").unwrap();
    run_git(root, &["add", "README.md"]);
    run_git(root, &["commit", "-m", "initial commit"]);

    let mgr = WorktreeManager::new(root);
    let initial = mgr.list_worktrees().expect("list initial worktrees");
    assert_eq!(initial.len(), 1);
    assert!(initial[0].is_main);
    assert!(!initial[0].is_detached);

    let wt_parent = TempDir::new("worktree-targets");
    let feat_path = wt_parent.path().join("wt-feat");
    let detached_path = wt_parent.path().join("wt-detached");

    // Create branch worktree
    let feat_wt = mgr
        .create_worktree(&feat_path, Some("feat/test-branch"), true, None)
        .expect("create branch worktree");
    assert!(!feat_wt.is_main);
    assert!(!feat_wt.is_detached);
    assert_eq!(feat_wt.branch.as_deref(), Some("feat/test-branch"));
    assert_eq!(format_worktree_label(&feat_wt), "feat/test-branch");

    // Create detached HEAD worktree
    let detached_wt = mgr
        .create_worktree(&detached_path, None, false, None)
        .expect("create detached worktree");
    assert!(!detached_wt.is_main);
    assert!(detached_wt.is_detached);
    assert_eq!(detached_wt.branch, None);
    let expected_detached_label = format!("wt-detached @{}", &detached_wt.head_sha[..7]);
    assert_eq!(format_worktree_label(&detached_wt), expected_detached_label);

    let all = mgr.list_worktrees().expect("list all worktrees");
    assert_eq!(all.len(), 3);

    // Remove both secondary worktrees
    mgr.remove_worktree(&feat_path, false)
        .expect("remove feat worktree");
    mgr.remove_worktree(&detached_path, false)
        .expect("remove detached worktree");

    let after = mgr.list_worktrees().expect("list after removal");
    assert_eq!(after.len(), 1);

    // Test CoW template clone (APFS clonefile on macOS, recursive copy fallback elsewhere)
    let src_tpl = wt_parent.path().join("tpl-src");
    let dst_tpl = wt_parent.path().join("tpl-dst");
    write_string_atomic(src_tpl.join("nested/data.txt"), "cow-payload").unwrap();

    let method = clone_directory_cow(&src_tpl, &dst_tpl).expect("clone_directory_cow");
    #[cfg(target_os = "macos")]
    assert!(matches!(
        method,
        CloneMethod::ApfsClonefile | CloneMethod::RecursiveCopy
    ));
    #[cfg(not(target_os = "macos"))]
    assert_eq!(method, CloneMethod::RecursiveCopy);

    assert_eq!(
        read_file_string(dst_tpl.join("nested/data.txt")).unwrap(),
        "cow-payload"
    );
}

#[test]
fn omni_jump_fuzzy_ranking_and_multi_source_index() {
    // Direct fuzzy scorer checks: camelCase, path boundaries, exact vs loose match
    let exact = fuzzy_score("OmniJump", "OmniJump").unwrap();
    let camel = fuzzy_score("oj", "OmniJump").unwrap();
    let mid_word = fuzzy_score("oj", "foo_project").unwrap();
    assert!(exact > camel);
    assert!(camel > mid_word);
    assert!(fuzzy_score("zzz", "OmniJump").is_none());

    let dir = TempDir::new("omni-jump");
    let root = dir.path();
    write_string_atomic(root.join("crates/aexus-fs/src/omni_jump.rs"), "").unwrap();
    write_string_atomic(root.join("crates/aexus-fs/src/worktree.rs"), "").unwrap();
    write_string_atomic(root.join("README.md"), "").unwrap();

    let mut index = OmniJumpIndex::with_builtin_commands();
    let indexed_files = index.index_workspace(root).expect("index workspace");
    assert_eq!(indexed_files, 3);

    index.set_workspaces(&[WorkspaceFolder {
        id: WorkspaceId::new("ws-1"),
        name: "Aexus Code".into(),
        root: local_resource(root),
        active: true,
        added_at_ms: 1,
    }]);

    index.set_hosts(&[HostSpec {
        id: HostId::new("prod-ubuntu"),
        alias: "prod-ubuntu".into(),
        name: "Production Ubuntu".into(),
        hostname: "10.0.0.10".into(),
        port: 22,
        user: Some("ubuntu".into()),
        identity_file: None,
        os: OsKind::Ubuntu,
        default_dir: Some("/srv/app".into()),
        source: HostSource::User,
        proxy_jump: None,
    }]);

    index.set_terminals(&[TerminalSummary {
        id: TerminalId::new("term-1"),
        title: "Build Terminal".into(),
        host: HostId::local(),
        cwd: relative_display_path(root, root),
        cols: 120,
        rows: 40,
        running: true,
        exit_code: None,
        attached_cell: Some(0),
        unread_output: false,
        kind: Default::default(),
        pid: None,
        started_at_ms: 0,
        last_output_at_ms: 0,
        last_input_at_ms: 0,
        last_bell_at_ms: None,
    }]);

    index.set_sessions(&[SessionSummary {
        id: SessionId::new("sess-1"),
        title: "Refactor Worktree Manager".into(),
        original_title: None,
        custom_title: None,
        engine: EngineKind::Claude,
        model: Some("deepseek-flash".into()),
        effort: None,
        host: HostId::local(),
        cwd: root.to_string_lossy().into_owned(),
        state: SessionState::Idle,
        pinned: false,
        hidden: false,
        hidden_at_ms: None,
        workspace_id: None,
        source_path: None,
        runtime_mode: None,
        pty_terminal_id: None,
        pid: None,
        last_activity_at_ms: None,
        context_used_tokens: 0,
        context_window_tokens: 200_000,
        external_session_id: None,
        updated_at_ms: 1,
        context_chips: Vec::new(),
    }]);

    // File path-segment fuzzy match
    let file_hits = index.query("oj.rs", 5);
    assert!(!file_hits.is_empty());
    assert_eq!(file_hits[0].kind, JumpItemKind::File);
    assert_eq!(file_hits[0].title, "omni_jump.rs");

    // Host match
    let host_hits = index.query("prod ub", 5);
    assert!(!host_hits.is_empty());
    assert_eq!(host_hits[0].kind, JumpItemKind::Host);
    assert_eq!(host_hits[0].title, "Production Ubuntu");

    // Session match
    let sess_hits = index.query("refactor wt", 5);
    assert!(!sess_hits.is_empty());
    assert_eq!(sess_hits[0].kind, JumpItemKind::Session);

    // Command-only `>` prefix filter
    let cmd_hits = index.query("> theme", 5);
    assert!(!cmd_hits.is_empty());
    assert!(cmd_hits.iter().all(|i| i.kind == JumpItemKind::Command));
    assert_eq!(cmd_hits[0].title, "Toggle Theme");

    // Limit respected
    let limited = index.query("", 3);
    assert_eq!(limited.len(), 3);
}

#[test]
fn omni_jump_prefixes_line_jump_highlights_mru_dedup_and_keycaps() {
    use aexus_contract::JumpItem;
    use aexus_fs::omni_jump::{
        OmniPrefix, command_shortcut_keycaps, fuzzy_highlight_byte_ranges, parse_omni_query,
    };

    // 1. `:line` and `:line:col` Go-to-Line parsing
    let g1 = parse_omni_query(":42");
    assert_eq!(g1.prefix, OmniPrefix::GoToLine);
    assert_eq!(g1.target_line, Some(42));
    assert_eq!(g1.target_column, None);

    let g2 = parse_omni_query(":128:9");
    assert_eq!(g2.prefix, OmniPrefix::GoToLine);
    assert_eq!(g2.target_line, Some(128));
    assert_eq!(g2.target_column, Some(9));

    // 2. `file:line` and `file:line:col` parsing (preserving Windows drive letters)
    let f1 = parse_omni_query("workbench.rs:512");
    assert_eq!(f1.prefix, OmniPrefix::All);
    assert_eq!(f1.filter_text, "workbench.rs");
    assert_eq!(f1.target_line, Some(512));
    assert_eq!(f1.target_column, None);

    let f2 = parse_omni_query("/src/omni_jump.rs:88:4");
    assert_eq!(f2.prefix, OmniPrefix::Files);
    assert_eq!(f2.filter_text, "src/omni_jump.rs");
    assert_eq!(f2.target_line, Some(88));
    assert_eq!(f2.target_column, Some(4));

    let win = parse_omni_query("C:/repo/main.rs:25");
    assert_eq!(win.filter_text, "C:/repo/main.rs");
    assert_eq!(win.target_line, Some(25));

    // 3. `@`, `$`, `~`, `%`, `>` prefixes matching legacy `adeOmniJump.ts`
    assert_eq!(parse_omni_query("@claude").prefix, OmniPrefix::Sessions);
    assert_eq!(parse_omni_query("$bupt").prefix, OmniPrefix::Hosts);
    assert_eq!(parse_omni_query("~feat").prefix, OmniPrefix::Workspaces);
    assert_eq!(parse_omni_query("%zsh").prefix, OmniPrefix::Terminals);
    assert_eq!(parse_omni_query("> zoom").prefix, OmniPrefix::Commands);

    // 4. Fuzzy character highlight byte ranges (camelCase + CJK UTF-8 boundary safety)
    let camel_ranges = fuzzy_highlight_byte_ranges("oj", "OmniJump.rs");
    let highlighted: String = camel_ranges
        .iter()
        .map(|r| &("OmniJump.rs"[r.clone()]))
        .collect();
    assert_eq!(highlighted, "OJ");

    let cjk = "中文搜索测试_main.rs";
    let cjk_ranges = fuzzy_highlight_byte_ranges("搜索rs", cjk);
    assert!(!cjk_ranges.is_empty());
    for r in &cjk_ranges {
        assert!(cjk.is_char_boundary(r.start) && cjk.is_char_boundary(r.end));
    }

    // 5. MRU open-tab deduplication & priority boosting + `file:line` query filtering
    let dir = TempDir::new("omni-mru");
    let root = dir.path();
    let alpha = root.join("src/alpha.rs");
    let beta = root.join("src/beta.rs");
    write_string_atomic(&alpha, "fn alpha() {}\n").unwrap();
    write_string_atomic(&beta, "fn beta() {}\n").unwrap();

    let mut idx = OmniJumpIndex::with_builtin_commands();
    idx.index_workspace(root).unwrap();

    let beta_uri = local_resource(&beta).to_uri();
    let untitled_uri = local_resource(Path::new("Untitled-1")).to_uri();
    idx.set_open_and_recent_files(
        std::slice::from_ref(&beta_uri),
        vec![
            JumpItem {
                kind: JumpItemKind::File,
                title: "beta.rs".into(),
                subtitle: Some("src".into()),
                target_uri: beta_uri.clone(),
                score: 0,
            },
            JumpItem {
                kind: JumpItemKind::File,
                title: "Untitled-1".into(),
                subtitle: Some("Unsaved Buffer".into()),
                target_uri: untitled_uri.clone(),
                score: 0,
            },
        ],
    );

    let all_empty = idx.query("", 50);
    // `beta.rs` must appear FIRST (MRU rank 0) and MUST NOT be duplicated!
    assert_eq!(all_empty[0].target_uri, beta_uri);
    assert_eq!(
        all_empty.iter().filter(|i| i.target_uri == beta_uri).count(),
        1
    );
    assert!(all_empty.iter().any(|i| i.target_uri == untitled_uri));

    // `beta.rs:10` still matches `beta.rs` cleanly!
    let line_hits = idx.query("beta.rs:10", 5);
    assert_eq!(line_hits.len(), 1);
    assert_eq!(line_hits[0].title, "beta.rs");

    // 6. Built-in command shortcuts
    assert_eq!(
        command_shortcut_keycaps("aexus-cmd://app.toggle-mode", true),
        &["⌥", "⌘", "A"]
    );
    assert_eq!(
        command_shortcut_keycaps("aexus-cmd://editor.goto-line", true),
        &["⌃", "G"]
    );
    assert_eq!(
        command_shortcut_keycaps("aexus-cmd://tab.close-all", true),
        &["⌘K", "⌘W"]
    );
    assert_eq!(
        command_shortcut_keycaps("aexus-cmd://nav.back", true),
        &["⌃", "-"]
    );
}

#[test]
fn dir_git_status_bubbling_whole_word_search_and_watcher_noise_filter() {
    use std::collections::HashMap;
    use aexus_fs::search::{SearchOptions, find_line_match_ranges, search_workspace_with_options};
    use aexus_fs::tree::build_dir_git_status_map;
    use aexus_fs::watcher::is_ignored_watch_path;

    // 1. O(1) ancestor directory git status bubbling (`Ignored` never taints parent folder)
    let mut file_map = HashMap::new();
    file_map.insert("crates/aexus-ui/src/omni_jump.rs".to_owned(), GitFileStatus::Modified);
    file_map.insert("crates/aexus-ui/src/new.rs".to_owned(), GitFileStatus::Untracked);
    file_map.insert("docs/ignored.log".to_owned(), GitFileStatus::Ignored);

    let dir_map = build_dir_git_status_map(&file_map);
    assert_eq!(dir_map.get("crates/aexus-ui/src"), Some(&GitFileStatus::Modified));
    assert_eq!(dir_map.get("crates/aexus-ui"), Some(&GitFileStatus::Modified));
    assert_eq!(dir_map.get("crates"), Some(&GitFileStatus::Modified));
    assert_eq!(dir_map.get("docs"), None);

    // 2. Whole-word search & line match highlight ranges
    let dir = TempDir::new("whole-word");
    write_string_atomic(
        dir.path().join("code.rs"),
        "let cat = category + cat;\n",
    )
    .unwrap();
    let ww_opts = SearchOptions::new("cat", false, 20).with_whole_word(true);
    let hits = search_workspace_with_options(dir.path(), &ww_opts).unwrap();
    assert_eq!(hits.len(), 1);
    let ranges = find_line_match_ranges(&hits[0].line_text, &ww_opts);
    assert_eq!(ranges.len(), 2); // matches the two standalone `cat` tokens, not `category`!

    // 3. Watcher noise filtering
    assert!(is_ignored_watch_path(Path::new("/repo/.git/index.lock")));
    assert!(is_ignored_watch_path(Path::new("/repo/target/debug/deps")));
    assert!(is_ignored_watch_path(Path::new("/repo/src/.main.rs.aexus-tmp.123.1")));
    assert!(is_ignored_watch_path(Path::new("/repo/.DS_Store")));
    assert!(!is_ignored_watch_path(Path::new("/repo/crates/aexus-fs/src/tree.rs")));
}

#[test]
fn omni_jump_50k_items_perf_regression_and_ranking() {
    use aexus_contract::{JumpItem, JumpItemKind};
    use std::time::Instant;

    let mut files = Vec::with_capacity(50_003);
    for i in 0..50_000usize {
        let dir = format!("packages/mod_{:02}/sub_{:02}", i % 50, (i / 50) % 40);
        let title = format!("component_{i:05}.rs");
        let target_uri = format!("file:///workspace/{dir}/{title}");
        files.push(JumpItem {
            kind: JumpItemKind::File,
            title,
            subtitle: Some(dir),
            target_uri,
            score: 0,
        });
    }
    files.push(JumpItem {
        kind: JumpItemKind::File,
        title: "omni_jump.rs".into(),
        subtitle: Some("crates/aexus-fs/src".into()),
        target_uri: "file:///workspace/crates/aexus-fs/src/omni_jump.rs".into(),
        score: 0,
    });
    files.push(JumpItem {
        kind: JumpItemKind::File,
        title: "workbench.rs".into(),
        subtitle: Some("crates/aexus-ui/src".into()),
        target_uri: "file:///workspace/crates/aexus-ui/src/workbench.rs".into(),
        score: 0,
    });
    files.push(JumpItem {
        kind: JumpItemKind::File,
        title: "架构设计.md".into(),
        subtitle: Some("docs".into()),
        target_uri: "file:///workspace/docs/架构设计.md".into(),
        score: 0,
    });

    let mut index = OmniJumpIndex::with_builtin_commands();
    index.set_files(files);

    // 1. Subsequence fuzzy query over 50k items
    let t0 = Instant::now();
    let hits = index.query("omnijump", 25);
    let fuzzy_ms = t0.elapsed().as_secs_f64() * 1000.0;
    assert!(!hits.is_empty());
    assert_eq!(hits[0].title, "omni_jump.rs");

    // 2. Multi-token query over 50k items
    let t1 = Instant::now();
    let multi = index.query("fs omni", 25);
    let multi_ms = t1.elapsed().as_secs_f64() * 1000.0;
    assert!(!multi.is_empty());
    assert_eq!(multi[0].title, "omni_jump.rs");

    // 3. Empty query top-K selection over 50k items (must NOT clone all 50k!)
    let t2 = Instant::now();
    let empty = index.query("", 25);
    let empty_ms = t2.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(empty.len(), 25);

    // 4. Unicode query over 50k items
    let uni = index.query("架构", 10);
    assert_eq!(uni.len(), 1);
    assert_eq!(uni[0].title, "架构设计.md");

    eprintln!(
        "[perf] OmniJump 50k items: fuzzy={fuzzy_ms:.2}ms, multi={multi_ms:.2}ms, empty_top25={empty_ms:.2}ms"
    );

    #[cfg(not(debug_assertions))]
    {
        assert!(fuzzy_ms < 5.0, "release fuzzy query took {fuzzy_ms:.2}ms");
        assert!(multi_ms < 10.0, "release multi query took {multi_ms:.2}ms");
        assert!(empty_ms < 5.0, "release empty query took {empty_ms:.2}ms");
    }
    #[cfg(debug_assertions)]
    {
        assert!(fuzzy_ms < 100.0, "debug fuzzy query took {fuzzy_ms:.2}ms");
        assert!(multi_ms < 150.0, "debug multi query took {multi_ms:.2}ms");
        assert!(empty_ms < 100.0, "debug empty query took {empty_ms:.2}ms");
    }
}
