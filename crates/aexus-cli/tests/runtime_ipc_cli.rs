use std::fs;
use std::io::Write as _;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aexus_cli::cli::{Cli, EditorCommand, TopCommand, build_ipc_command, execute_cli_with_runtime, run_cli};
use aexus_cli::{AexusRuntime, IpcClient, IpcServer, RuntimeUiEvent};
use aexus_surface::{SURFACE_EXTERNAL_SLOT_ID, SURFACE_WELCOME_ID};
use aexus_contract::{
    AppLayoutState, CenterViewKind, ContextChip, ContextChipKind, DocumentId, EngineKind,
    ExcerptSliceRequest, HostId, HostSource, HostSpec, HunkId, IpcCommand, LayoutPreset, OsKind,
    PanelId, ResourceId, ReviewNoteId, SessionId, SessionState, SurfaceId, TerminalGridSpec,
    TerminalId, ThemeKind, ThinkingEffort, WorkbenchMode, WorkspaceId,
};
use clap::Parser;
use serde_json::{Value, json};

fn make_temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "aexus-cli-test-{prefix}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn make_short_socket_path(tag: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos()
        % 1_000_000_000;
    format!("/tmp/axc-{tag}-{}-{nanos}.sock", std::process::id())
}

async fn send_ok(sock: &str, cmd: IpcCommand) -> Value {
    let resp = IpcClient::send(sock, cmd).await.expect("IPC send failed");
    assert!(
        resp.ok,
        "IPC command returned error: {:?}",
        resp.error.as_deref()
    );
    resp.data
}

#[tokio::test]
async fn ipc_roundtrip_all_8_families_and_structural_fixes() {
    let runtime = Arc::new(
        AexusRuntime::boot_in_memory(tokio::runtime::Handle::current())
            .expect("boot in-memory runtime"),
    );
    let mut ui_rx = runtime.subscribe_ui_events();
    let sock = make_short_socket_path("all8");
    let server = IpcServer::bind_and_serve(sock.clone(), Arc::clone(&runtime))
        .await
        .expect("bind IPC server");

    assert!(IpcClient::is_alive(&sock).await);

    // -------------------------------------------------------------------------
    // 1. APP + Structural Fix #1 & #2
    // -------------------------------------------------------------------------
    let ping = send_ok(&sock, IpcCommand::AppPing).await;
    assert_eq!(ping["pong"], json!(true));

    let status = send_ok(&sock, IpcCommand::AppStatus).await;
    assert_eq!(status["mode"], json!("ide"));
    assert_eq!(status["theme"], json!("dark"));

    // Structural Fix #1: Collapse left sidebar in IDE mode, switch to ADE, switch back to IDE ->
    // left sidebar MUST remain collapsed, and LayoutEpoch MUST increment monotonically!
    let l1: AppLayoutState = serde_json::from_value(
        send_ok(
            &sock,
            IpcCommand::AppSetPanelVisibility {
                panel: PanelId::Left,
                open: false,
            },
        )
        .await,
    )
    .unwrap();
    assert!(!l1.ide.left_open);
    let epoch_after_collapse = l1.epoch.value();

    let l2: AppLayoutState = serde_json::from_value(
        send_ok(
            &sock,
            IpcCommand::AppSetMode {
                mode: WorkbenchMode::Ade,
            },
        )
        .await,
    )
    .unwrap();
    assert_eq!(l2.mode, WorkbenchMode::Ade);
    assert!(l2.epoch.value() > epoch_after_collapse);
    assert!(l2.ade.left_open); // ADE keeps its own independent memory

    let l3: AppLayoutState =
        serde_json::from_value(send_ok(&sock, IpcCommand::AppToggleMode).await).unwrap();
    assert_eq!(l3.mode, WorkbenchMode::Ide);
    assert!(!l3.ide.left_open, "Structural Fix #1: IDE left sidebar must NOT force-open!");
    assert!(l3.epoch.value() > l2.epoch.value());

    // Structural Fix #2: First-open right panel initialization & user-resize persistence
    // Hide right panel, set narrow un-resized width < 380, then open -> initializes to 420.0
    send_ok(
        &sock,
        IpcCommand::AppSetPanelVisibility {
            panel: PanelId::Right,
            open: false,
        },
    )
    .await;
    send_ok(
        &sock,
        IpcCommand::AppResizePanel {
            panel: PanelId::Right,
            size_px: 300.0,
            user_resized: false,
        },
    )
    .await;
    let opened_first: AppLayoutState = serde_json::from_value(
        send_ok(
            &sock,
            IpcCommand::AppSetPanelVisibility {
                panel: PanelId::Right,
                open: true,
            },
        )
        .await,
    )
    .unwrap();
    assert_eq!(opened_first.ide.right_width, 420.0);

    // User manually widens right panel to 760px (> 45% of 1440px = 648px)
    let resized: AppLayoutState = serde_json::from_value(
        send_ok(
            &sock,
            IpcCommand::AppResizePanel {
                panel: PanelId::Right,
                size_px: 760.0,
                user_resized: true,
            },
        )
        .await,
    )
    .unwrap();
    assert_eq!(resized.ide.right_width, 760.0);
    assert!(resized.ide.right_user_resized);

    // Close and re-open right panel -> MUST preserve 760px, NEVER shrink back to 45%!
    send_ok(
        &sock,
        IpcCommand::AppTogglePanel {
            panel: PanelId::Right,
        },
    )
    .await;
    let reopened: AppLayoutState = serde_json::from_value(
        send_ok(
            &sock,
            IpcCommand::AppTogglePanel {
                panel: PanelId::Right,
            },
        )
        .await,
    )
    .unwrap();
    assert_eq!(
        reopened.ide.right_width, 760.0,
        "Structural Fix #2: user-resized right panel must never shrink back!"
    );

    // Theme toggle, presets, center view
    let themed: AppLayoutState =
        serde_json::from_value(send_ok(&sock, IpcCommand::AppToggleTheme).await).unwrap();
    assert_eq!(themed.theme, ThemeKind::Light);
    let preset4: AppLayoutState = serde_json::from_value(
        send_ok(
            &sock,
            IpcCommand::AppApplyPreset {
                preset: LayoutPreset::Preset4,
            },
        )
        .await,
    )
    .unwrap();
    assert!(!preset4.ide.left_open && !preset4.ide.bottom_open && !preset4.ide.right_open);
    let view_ch: AppLayoutState = serde_json::from_value(
        send_ok(
            &sock,
            IpcCommand::AppSetCenterView {
                view: CenterViewKind::CloudHosts,
            },
        )
        .await,
    )
    .unwrap();
    assert_eq!(view_ch.ide.active_center_view, CenterViewKind::CloudHosts);

    // -------------------------------------------------------------------------
    // 2. WORKSPACE
    // -------------------------------------------------------------------------
    let temp_dir = make_temp_dir("ws");
    let file_a = temp_dir.join("alpha.rs");
    let file_b = temp_dir.join("beta.rs");
    fs::write(&file_a, "fn alpha() {\n    println!(\"hello aexus\");\n}\n").unwrap();
    fs::write(&file_b, "fn beta() {\n    println!(\"second file\");\n}\n").unwrap();

    let ws_val = send_ok(
        &sock,
        IpcCommand::WorkspaceOpen {
            root: ResourceId::local(temp_dir.to_string_lossy().into_owned()),
            name: Some("DemoWS".to_owned()),
        },
    )
    .await;
    let ws_id = WorkspaceId::new(ws_val["id"].as_str().unwrap());

    let ws_list = send_ok(&sock, IpcCommand::WorkspaceList).await;
    assert_eq!(ws_list.as_array().unwrap().len(), 1);

    let files = send_ok(
        &sock,
        IpcCommand::WorkspaceListFiles {
            root: ResourceId::local(temp_dir.to_string_lossy().into_owned()),
            max_depth: Some(1),
        },
    )
    .await;
    assert_eq!(files.as_array().unwrap().len(), 2);

    let search = send_ok(
        &sock,
        IpcCommand::WorkspaceSearch {
            root: ResourceId::local(temp_dir.to_string_lossy().into_owned()),
            query: "hello aexus".to_owned(),
            case_sensitive: false,
            regex: false,
            max_results: Some(10),
        },
    )
    .await;
    assert_eq!(search.as_array().unwrap().len(), 1);

    let jump = send_ok(
        &sock,
        IpcCommand::WorkspaceOmniJump {
            query: "alpha".to_owned(),
            limit: Some(10),
        },
    )
    .await;
    assert!(!jump.as_array().unwrap().is_empty());

    // -------------------------------------------------------------------------
    // 3. EDITOR + Structural Fix #3 (Shared DocumentStore Multibuffer) + Review Basket
    // -------------------------------------------------------------------------
    let res_a = ResourceId::local(file_a.to_string_lossy().into_owned());
    let res_b = ResourceId::local(file_b.to_string_lossy().into_owned());

    let opened_a = send_ok(
        &sock,
        IpcCommand::EditorOpen {
            resource: res_a.clone(),
            line: Some(1),
            column: Some(1),
        },
    )
    .await;
    let doc_a_id = DocumentId::new(opened_a["document_id"].as_str().unwrap());

    let tabs = send_ok(&sock, IpcCommand::EditorListTabs).await;
    assert_eq!(tabs.as_array().unwrap().len(), 1);

    // Structural Fix #3: Open multibuffer across alpha.rs & beta.rs sharing self.docs
    let mb = send_ok(
        &sock,
        IpcCommand::EditorOpenMultibuffer {
            slices: vec![
                ExcerptSliceRequest::new(res_a.clone(), 0, 2),
                ExcerptSliceRequest::new(res_b.clone(), 0, 2),
            ],
        },
    )
    .await;
    assert_eq!(mb["file_count"], json!(2));

    // Write via EditorWrite -> mutates shared DocumentStore -> EditorSaveMultibuffer saves to disk!
    send_ok(
        &sock,
        IpcCommand::EditorWrite {
            resource: res_a.clone(),
            content: "fn alpha() {\n    println!(\"updated via shared store\");\n}\n".to_owned(),
        },
    )
    .await;
    let mb_save = send_ok(&sock, IpcCommand::EditorSaveMultibuffer).await;
    assert!(mb_save.as_array().unwrap().iter().all(|o| o["ok"] == json!(true)));
    let disk_a = fs::read_to_string(&file_a).unwrap();
    assert!(disk_a.contains("updated via shared store"));

    // Review hunk + review note
    send_ok(
        &sock,
        IpcCommand::EditorMarkHunkReviewed {
            hunk_id: HunkId::new("hunk-01"),
            reviewed: true,
        },
    )
    .await;
    let note_val = send_ok(
        &sock,
        IpcCommand::EditorAddReviewNote {
            resource: res_a.clone(),
            hunk_id: Some(HunkId::new("hunk-01")),
            line: 2,
            body: "Check error handling".to_owned(),
        },
    )
    .await;
    let note_id = ReviewNoteId::new(note_val["id"].as_str().unwrap());
    let notes = send_ok(&sock, IpcCommand::EditorListReviewNotes).await;
    assert_eq!(notes.as_array().unwrap().len(), 1);

    // -------------------------------------------------------------------------
    // 4. HOST
    // -------------------------------------------------------------------------
    let host_spec = HostSpec {
        id: HostId::new("gpu-box-1"),
        alias: "gpu1".to_owned(),
        name: "GPU Box 1".to_owned(),
        hostname: "10.0.0.42".to_owned(),
        port: 2222,
        user: Some("ubuntu".to_owned()),
        identity_file: None,
        os: OsKind::Ubuntu,
        default_dir: Some("/workspace".to_owned()),
        source: HostSource::User,
        proxy_jump: None,
    };
    send_ok(
        &sock,
        IpcCommand::HostAdd {
            spec: host_spec.clone(),
        },
    )
    .await;
    let host_list = send_ok(&sock, IpcCommand::HostList).await;
    assert_eq!(host_list.as_array().unwrap().len(), 1);
    let host_got = send_ok(
        &sock,
        IpcCommand::HostGet {
            host_id: HostId::new("gpu1"),
        },
    )
    .await;
    assert_eq!(host_got["hostname"], json!("10.0.0.42"));
    send_ok(
        &sock,
        IpcCommand::HostRemove {
            host_id: HostId::new("gpu-box-1"),
        },
    )
    .await;
    assert!(send_ok(&sock, IpcCommand::HostList).await.as_array().unwrap().is_empty());

    // -------------------------------------------------------------------------
    // 5. TERMINAL + Structural Fix #4 (Grid decoupling never kills PTYs)
    // -------------------------------------------------------------------------
    send_ok(
        &sock,
        IpcCommand::TerminalSetGrid {
            spec: TerminalGridSpec::new(2, 2).unwrap(),
        },
    )
    .await;
    let t1 = send_ok(
        &sock,
        IpcCommand::TerminalSpawn {
            host: Some(HostId::local()),
            cwd: Some(temp_dir.to_string_lossy().into_owned()),
            title: Some("Term 1".to_owned()),
            cols: Some(80),
            rows: Some(24),
            cell_index: Some(0),
        },
    )
    .await;
    let t2 = send_ok(
        &sock,
        IpcCommand::TerminalSpawn {
            host: Some(HostId::local()),
            cwd: Some(temp_dir.to_string_lossy().into_owned()),
            title: Some("Term 2".to_owned()),
            cols: Some(80),
            rows: Some(24),
            cell_index: Some(1),
        },
    )
    .await;
    let t1_id = TerminalId::new(t1["id"].as_str().unwrap());
    let t2_id = TerminalId::new(t2["id"].as_str().unwrap());

    // Shrink grid to 1x1 -> Structural Fix #4: BOTH terminals MUST remain alive!
    send_ok(
        &sock,
        IpcCommand::TerminalSetGrid {
            spec: TerminalGridSpec::new(1, 1).unwrap(),
        },
    )
    .await;
    let term_list = send_ok(&sock, IpcCommand::TerminalList).await;
    assert_eq!(
        term_list.as_array().unwrap().len(),
        2,
        "Structural Fix #4: shrinking grid must NEVER kill detached PTYs"
    );

    // Reassign detached t2 to cell 0
    send_ok(
        &sock,
        IpcCommand::TerminalAssignCell {
            cell_index: 0,
            terminal_id: t2_id.clone(),
        },
    )
    .await;
    send_ok(&sock, IpcCommand::TerminalSetBroadcast { enabled: false }).await;
    send_ok(
        &sock,
        IpcCommand::TerminalResize {
            terminal_id: t1_id.clone(),
            cols: 100,
            rows: 30,
        },
    )
    .await;
    let _buf = send_ok(
        &sock,
        IpcCommand::TerminalReadBuffer {
            terminal_id: t1_id.clone(),
            max_lines: Some(20),
        },
    )
    .await;
    send_ok(&sock, IpcCommand::TerminalKill { terminal_id: t1_id }).await;
    send_ok(&sock, IpcCommand::TerminalKill { terminal_id: t2_id }).await;

    // -------------------------------------------------------------------------
    // 6. ENGINE
    // -------------------------------------------------------------------------
    let engines = send_ok(&sock, IpcCommand::EngineList).await;
    assert_eq!(engines.as_array().unwrap().len(), 8);

    // -------------------------------------------------------------------------
    // 7. SESSION + Structural Fix #5 (Attach chip NEVER auto-sends)
    // -------------------------------------------------------------------------
    let sess = send_ok(
        &sock,
        IpcCommand::SessionCreate {
            engine: EngineKind::Claude,
            model: Some("claude-sonnet-4-6".to_owned()),
            effort: Some(ThinkingEffort::High),
            host: Some(HostId::local()),
            cwd: temp_dir.to_string_lossy().into_owned(),
            title: Some("Review Session".to_owned()),
        },
    )
    .await;
    let sid = SessionId::new(sess["id"].as_str().unwrap());

    // Attach chip -> MUST stay Idle with 0 events!
    let attached = send_ok(
        &sock,
        IpcCommand::SessionAttachChip {
            session_id: sid.clone(),
            chip: ContextChip {
                id: "chip-1".to_owned(),
                label: "alpha.rs".to_owned(),
                kind: ContextChipKind::File,
                payload: file_a.to_string_lossy().into_owned(),
            },
        },
    )
    .await;
    assert_eq!(attached["state"], json!(SessionState::Idle));
    assert_eq!(attached["context_chips"].as_array().unwrap().len(), 1);

    // Send Review Basket to session -> attaches chip, STILL never auto-sends!
    let basket_sent = send_ok(
        &sock,
        IpcCommand::EditorSendReviewBasket {
            session_id: Some(sid.clone()),
        },
    )
    .await;
    assert_eq!(basket_sent["attached"], json!(true));

    let events = send_ok(
        &sock,
        IpcCommand::SessionEvents {
            session_id: sid.clone(),
            since_seq: None,
            limit: None,
        },
    )
    .await;
    assert!(
        events.as_array().unwrap().is_empty(),
        "Structural Fix #5: attaching chips/review basket must NEVER auto-send!"
    );

    send_ok(
        &sock,
        IpcCommand::SessionRemoveChip {
            session_id: sid.clone(),
            chip_id: "chip-1".to_owned(),
        },
    )
    .await;
    let renamed = send_ok(
        &sock,
        IpcCommand::SessionRename {
            session_id: sid.clone(),
            title: "Renamed Session".to_owned(),
        },
    )
    .await;
    assert_eq!(renamed["title"], json!("Renamed Session"));
    let pinned = send_ok(
        &sock,
        IpcCommand::SessionPin {
            session_id: sid.clone(),
            pinned: true,
        },
    )
    .await;
    assert_eq!(pinned["pinned"], json!(true));
    send_ok(
        &sock,
        IpcCommand::SessionSetModel {
            session_id: sid.clone(),
            model: "claude-opus-4-6".to_owned(),
            effort: Some(ThinkingEffort::Max),
        },
    )
    .await;
    send_ok(
        &sock,
        IpcCommand::SessionInterrupt {
            session_id: sid.clone(),
        },
    )
    .await;
    send_ok(&sock, IpcCommand::SessionDelete { session_id: sid }).await;

    // -------------------------------------------------------------------------
    // 8. SURFACE
    // -------------------------------------------------------------------------
    let surfaces = send_ok(&sock, IpcCommand::SurfaceList).await;
    assert_eq!(surfaces.as_array().unwrap().len(), 2);

    let mounted = send_ok(
        &sock,
        IpcCommand::SurfaceMount {
            surface_id: SurfaceId::new(SURFACE_WELCOME_ID),
        },
    )
    .await;
    assert_eq!(mounted["mount_state"], json!("mounted"));

    let action_res = send_ok(
        &sock,
        IpcCommand::SurfaceDispatchAction {
            surface_id: SurfaceId::new(SURFACE_WELCOME_ID),
            action_id: "ping".to_owned(),
            payload: json!({"ok": 1}),
        },
    )
    .await;
    assert_eq!(action_res["pong"], json!(true));

    let snap = send_ok(
        &sock,
        IpcCommand::SurfaceSnapshot {
            surface_id: SurfaceId::new(SURFACE_WELCOME_ID),
        },
    )
    .await;
    assert_eq!(snap["mount_state"], json!("mounted"));

    send_ok(
        &sock,
        IpcCommand::SurfaceUnmount {
            surface_id: SurfaceId::new(SURFACE_WELCOME_ID),
        },
    )
    .await;

    // Cleanup editor & review note & workspace
    send_ok(&sock, IpcCommand::EditorRemoveReviewNote { note_id }).await;
    send_ok(
        &sock,
        IpcCommand::EditorClose {
            document_id: doc_a_id,
        },
    )
    .await;
    send_ok(
        &sock,
        IpcCommand::WorkspaceClose {
            workspace_id: ws_id,
        },
    )
    .await;

    // Verify UI events were broadcast
    let mut saw_layout = false;
    let mut saw_surface = false;
    while let Ok(ev) = tokio::time::timeout(Duration::from_millis(10), ui_rx.recv()).await {
        match ev {
            Ok(RuntimeUiEvent::LayoutChanged) => saw_layout = true,
            Ok(RuntimeUiEvent::SurfaceChanged) => saw_surface = true,
            _ => {}
        }
    }
    assert!(saw_layout && saw_surface);

    server.shutdown().await;
    let _ = fs::remove_dir_all(&temp_dir);
}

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
    let out_w2 = run_write_stdin(sock.clone(), target_path.clone(), "BY_FILE_PATH\n".to_owned()).await;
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
