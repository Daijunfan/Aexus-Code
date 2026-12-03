mod common;

use std::fs;
use std::io::Write as _;
use std::process::{Command, Stdio};
use std::sync::Arc;

use aexus_cli::cli::{
    Cli, EditorCommand, TopCommand, build_ipc_command, execute_cli_with_runtime, run_cli,
};
use aexus_cli::{AexusRuntime, IpcServer};
use aexus_contract::{DocumentId, IpcCommand, ResourceId, SurfaceId};
use aexus_surface::{SURFACE_EXTERNAL_SLOT_ID, SURFACE_WELCOME_ID};
use clap::Parser;
use common::{make_short_socket_path, make_temp_dir, send_ok};
use serde_json::{Value, json};

#[tokio::test]
async fn cli_parses_all_8_families_and_executes_headless() {
    let runtime = AexusRuntime::boot_in_memory(tokio::runtime::Handle::current())
        .expect("boot in-memory runtime");

    let cases: &[&[&str]] = &[
        &["aexus-code", "--json", "app", "ping"],
        &["aexus-code", "app", "status"],
        &["aexus-code", "app", "mode", "ade"],
        &["aexus-code", "app", "theme", "light"],
        &["aexus-code", "app", "panel", "left", "hide"],
        &["aexus-code", "app", "resize", "right", "500"],
        &["aexus-code", "app", "preset", "2"],
        &["aexus-code", "app", "view", "cloud-hosts"],
        &["aexus-code", "app", "jump", "toggle"],
        &["aexus-code", "workspace", "list"],
        &["aexus-code", "editor", "tabs"],
        &["aexus-code", "editor", "review", "notes"],
        &["aexus-code", "host", "list"],
        &[
            "aexus-code",
            "host",
            "add",
            "--alias",
            "dev1",
            "--hostname",
            "192.168.1.10",
            "--user",
            "alice",
            "--port",
            "22",
            "--os",
            "linux",
        ],
        &["aexus-code", "host", "get", "dev1"],
        &["aexus-code", "terminal", "list"],
        &["aexus-code", "terminal", "grid", "get"],
        &["aexus-code", "terminal", "grid", "set", "2", "3"],
        &["aexus-code", "terminal", "broadcast", "on"],
        &["aexus-code", "engine", "list"],
        &["aexus-code", "session", "list"],
        &[
            "aexus-code",
            "session",
            "create",
            "--engine",
            "codex",
            "--cwd",
            "/tmp",
            "--title",
            "CLI Session",
        ],
        &["aexus-code", "surface", "list"],
        &["aexus-code", "surface", "mount", SURFACE_WELCOME_ID],
        &[
            "aexus-code",
            "surface",
            "action",
            SURFACE_WELCOME_ID,
            "ping",
            "--payload",
            "{\"from\":\"cli\"}",
        ],
        &["aexus-code", "surface", "snapshot", SURFACE_WELCOME_ID],
        &["aexus-code", "surface", "unmount", SURFACE_WELCOME_ID],
    ];

    for argv in cases {
        let cli = Cli::try_parse_from(*argv)
            .unwrap_or_else(|e| panic!("failed to parse argv {argv:?}: {e}"));
        let _ipc = build_ipc_command(&cli.command)
            .unwrap_or_else(|e| panic!("failed to build IPC cmd for {argv:?}: {e}"));
        let res = execute_cli_with_runtime(&cli, &runtime)
            .await
            .unwrap_or_else(|e| panic!("failed to execute {argv:?}: {e}"));
        assert!(!res.is_null(), "expected non-null result for {argv:?}");
    }
}

#[tokio::test]
async fn explicit_missing_socket_fails_fast_without_standalone_fallback() {
    let missing_sock = "/tmp/definitely-missing-aexus.sock";
    let _ = fs::remove_file(missing_sock);

    // 1. Direct `run_cli` call returns an error with actionable message.
    let cli = Cli::try_parse_from(["aexus-code", "--socket", missing_sock, "app", "ping"])
        .expect("parse CLI args");
    let err = run_cli(cli)
        .await
        .expect_err("explicit missing --socket must fail fast");
    let msg = err.to_string();
    assert!(
        msg.contains(missing_sock) && msg.contains("--standalone"),
        "unexpected error message: {msg}"
    );

    // 2. Binary invocation exits non-zero (plain mode).
    let bin = env!("CARGO_BIN_EXE_aexus-code");
    let out_plain = Command::new(bin)
        .args(["--socket", missing_sock, "app", "ping"])
        .output()
        .expect("spawn aexus-code binary");
    assert!(
        !out_plain.status.success(),
        "expected non-zero exit for missing explicit socket"
    );
    let stderr_plain = String::from_utf8_lossy(&out_plain.stderr);
    assert!(
        stderr_plain.contains(missing_sock) && stderr_plain.contains("--standalone"),
        "unexpected plain stderr: {stderr_plain}"
    );

    // 3. Binary invocation with `--json` exits non-zero and emits structured JSON error.
    let out_json = Command::new(bin)
        .args(["--socket", missing_sock, "--json", "app", "ping"])
        .output()
        .expect("spawn aexus-code binary with --json");
    assert!(
        !out_json.status.success(),
        "expected non-zero exit for missing explicit socket with --json"
    );
    let stderr_json = String::from_utf8_lossy(&out_json.stderr);
    let parsed: Value = serde_json::from_str(stderr_json.trim())
        .unwrap_or_else(|e| panic!("expected valid JSON error on stderr, got '{stderr_json}': {e}"));
    assert_eq!(parsed["ok"], json!(false));
    assert!(
        parsed["error"]
            .as_str()
            .is_some_and(|e| e.contains(missing_sock) && e.contains("--standalone")),
        "unexpected JSON error payload: {parsed}"
    );
}

#[tokio::test]
async fn editor_write_supports_file_and_stdin_and_rejects_invalid_combinations() {
    let temp_dir = make_temp_dir("editor-write");
    let target_file = temp_dir.join("target.rs");
    let source_file = temp_dir.join("source.rs");
    fs::write(&target_file, "fn old() {}\n").unwrap();
    let payload_from_file = "fn from_file() {\n    println!(\"large payload ok\");\n}\n";
    fs::write(&source_file, payload_from_file).unwrap();

    // 1. Parse check for `--file` and `--stdin`.
    let parsed_file = Cli::try_parse_from([
        "aexus-code",
        "editor",
        "write",
        target_file.to_str().unwrap(),
        "--file",
        source_file.to_str().unwrap(),
    ])
    .expect("parse editor write --file");
    assert!(matches!(
        parsed_file.command,
        TopCommand::Editor {
            command: EditorCommand::Write {
                content: None,
                file: Some(_),
                stdin: false,
                ..
            }
        }
    ));

    let parsed_stdin = Cli::try_parse_from([
        "aexus-code",
        "editor",
        "write",
        target_file.to_str().unwrap(),
        "--stdin",
    ])
    .expect("parse editor write --stdin");
    assert!(matches!(
        parsed_stdin.command,
        TopCommand::Editor {
            command: EditorCommand::Write {
                content: None,
                file: None,
                stdin: true,
                ..
            }
        }
    ));

    // Conflicting flags are rejected by clap.
    assert!(
        Cli::try_parse_from([
            "aexus-code",
            "editor",
            "write",
            target_file.to_str().unwrap(),
            "--content",
            "abc",
            "--stdin",
        ])
        .is_err()
    );

    // Missing all content flags fails in `build_ipc_command`.
    let missing_source = Cli::try_parse_from([
        "aexus-code",
        "editor",
        "write",
        target_file.to_str().unwrap(),
    ])
    .expect("parse without content flags");
    assert!(build_ipc_command(&missing_source.command).is_err());

    // 2. End-to-end execution of `--file` against in-memory runtime.
    let runtime = Arc::new(
        AexusRuntime::boot_in_memory(tokio::runtime::Handle::current())
            .expect("boot in-memory runtime"),
    );
    execute_cli_with_runtime(&parsed_file, &runtime)
        .await
        .expect("execute editor write --file");
    let read_after_file = runtime
        .execute(IpcCommand::EditorRead {
            resource: ResourceId::local(target_file.to_string_lossy().into_owned()),
        })
        .await
        .expect("read after --file");
    assert_eq!(read_after_file["content"], json!(payload_from_file));

    // 3. End-to-end execution of `--stdin` via `aexus-code` binary over live IPC socket.
    let sock = make_short_socket_path("stdin-write");
    let server = IpcServer::bind_and_serve(sock.clone(), Arc::clone(&runtime))
        .await
        .expect("bind IPC server");

    let payload_from_stdin = "fn from_stdin() {\n    println!(\"piped content\");\n}\n";
    let bin = env!("CARGO_BIN_EXE_aexus-code").to_owned();
    let sock_for_child = sock.clone();
    let target_for_child = target_file.to_string_lossy().into_owned();
    let stdin_bytes = payload_from_stdin.as_bytes().to_vec();
    let output = tokio::task::spawn_blocking(move || {
        let mut child = Command::new(bin)
            .args([
                "--socket",
                &sock_for_child,
                "--json",
                "editor",
                "write",
                &target_for_child,
                "--stdin",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn aexus-code editor write --stdin");
        child
            .stdin
            .take()
            .expect("stdin pipe")
            .write_all(&stdin_bytes)
            .expect("write stdin payload");
        child.wait_with_output().expect("wait for child")
    })
    .await
    .expect("join blocking child task");
    assert!(
        output.status.success(),
        "editor write --stdin failed: stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );

    let read_after_stdin = send_ok(
        &sock,
        IpcCommand::EditorRead {
            resource: ResourceId::local(target_file.to_string_lossy().into_owned()),
        },
    )
    .await;
    assert_eq!(read_after_stdin["content"], json!(payload_from_stdin));

    // 4. Bonus verification for Bug #4: live IPC socket path propagates to `surface.external-slot`.
    let slot_snap = send_ok(
        &sock,
        IpcCommand::SurfaceSnapshot {
            surface_id: SurfaceId::new(SURFACE_EXTERNAL_SLOT_ID),
        },
    )
    .await;
    assert_eq!(slot_snap["metadata"]["ipc_socket_path"], json!(sock));

    server.shutdown().await;
    let _ = fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn editor_target_resolution_is_symmetric_across_doc_id_and_file_path() {
    let temp_dir = make_temp_dir("editor-symmetric");
    let target_file = temp_dir.join("symmetric.txt");
    fs::write(&target_file, "INITIAL\n").unwrap();
    let target_path = target_file.to_string_lossy().into_owned();

    let runtime = Arc::new(
        AexusRuntime::boot_in_memory(tokio::runtime::Handle::current())
            .expect("boot in-memory runtime"),
    );
    let sock = make_short_socket_path("sym-edit");
    let server = IpcServer::bind_and_serve(sock.clone(), Arc::clone(&runtime))
        .await
        .expect("bind IPC server");

    // Open the file and capture its DocumentId.
    let opened = send_ok(
        &sock,
        IpcCommand::EditorOpen {
            resource: ResourceId::local(&target_path),
            line: None,
            column: None,
        },
    )
    .await;
    let doc_id = opened["document_id"]
        .as_str()
        .expect("document_id")
        .to_owned();

    let run_write_stdin = |sock_str: String, target: String, payload: String| async move {
        let bin = env!("CARGO_BIN_EXE_aexus-code").to_owned();
        tokio::task::spawn_blocking(move || {
            let mut child = Command::new(bin)
                .args([
                    "--socket",
                    &sock_str,
                    "--json",
                    "editor",
                    "write",
                    &target,
                    "--stdin",
                ])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn editor write --stdin");
            child
                .stdin
                .take()
                .expect("stdin pipe")
                .write_all(payload.as_bytes())
                .expect("write stdin");
            child.wait_with_output().expect("wait for write")
        })
        .await
        .expect("join write task")
    };

    let run_cli_cmd = |args: Vec<String>| async move {
        let bin = env!("CARGO_BIN_EXE_aexus-code").to_owned();
        tokio::task::spawn_blocking(move || {
            Command::new(bin)
                .args(&args)
                .output()
                .expect("spawn aexus-code")
        })
        .await
        .expect("join cli task")
    };

    // 1. Write & save by <doc_id>
    let out_w1 = run_write_stdin(sock.clone(), doc_id.clone(), "BY_DOC_ID\n".to_owned()).await;
    assert!(
        out_w1.status.success(),
        "editor write <doc_id> --stdin failed: stderr={}",
        String::from_utf8_lossy(&out_w1.stderr)
    );
    let out_s1 = run_cli_cmd(vec![
        "--socket".into(),
        sock.clone(),
        "--json".into(),
        "editor".into(),
        "save".into(),
        doc_id.clone(),
    ])
    .await;
    assert!(
        out_s1.status.success(),
        "editor save <doc_id> failed: stderr={}",
        String::from_utf8_lossy(&out_s1.stderr)
    );
    assert_eq!(fs::read_to_string(&target_file).unwrap(), "BY_DOC_ID\n");

    // Read by <doc_id>
    let read_by_id = send_ok(
        &sock,
        IpcCommand::EditorRead {
            resource: ResourceId::local(&doc_id),
        },
    )
    .await;
    assert_eq!(read_by_id["content"], json!("BY_DOC_ID\n"));

    // 2. Write & save by <file_path>
    let out_w2 = run_write_stdin(
        sock.clone(),
        target_path.clone(),
        "BY_FILE_PATH\n".to_owned(),
    )
    .await;
    assert!(
        out_w2.status.success(),
        "editor write <file_path> --stdin failed: stderr={}",
        String::from_utf8_lossy(&out_w2.stderr)
    );
    let out_s2 = run_cli_cmd(vec![
        "--socket".into(),
        sock.clone(),
        "--json".into(),
        "editor".into(),
        "save".into(),
        target_path.clone(),
    ])
    .await;
    assert!(
        out_s2.status.success(),
        "editor save <file_path> failed: stderr={}",
        String::from_utf8_lossy(&out_s2.stderr)
    );
    assert_eq!(fs::read_to_string(&target_file).unwrap(), "BY_FILE_PATH\n");

    // 3. Unknown UUID must NOT be treated as a literal path or create a bogus tab.
    let bogus_uuid = "11111111-2222-4333-8444-555555555555".to_owned();
    let out_bad = run_write_stdin(sock.clone(), bogus_uuid, "SHOULD_FAIL\n".to_owned()).await;
    assert!(
        !out_bad.status.success(),
        "editor write <unknown_uuid> should fail instead of creating a bogus buffer"
    );
    let tabs = send_ok(&sock, IpcCommand::EditorListTabs).await;
    assert_eq!(tabs.as_array().unwrap().len(), 1);

    // 4. Close by <file_path> works symmetrically.
    send_ok(
        &sock,
        IpcCommand::EditorClose {
            document_id: DocumentId::new(&target_path),
        },
    )
    .await;
    let tabs_after = send_ok(&sock, IpcCommand::EditorListTabs).await;
    assert!(tabs_after.as_array().unwrap().is_empty());

    server.shutdown().await;
    let _ = fs::remove_dir_all(&temp_dir);
}
