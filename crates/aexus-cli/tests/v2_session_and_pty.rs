mod common;

use std::fs;
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use aexus_cli::cli::{ExitCode, classify_error};
use aexus_cli::{AexusRuntime, IpcClient, IpcServer, RuntimeUiEvent};
use aexus_contract::{
    ActiveSessionSnapshot, CenterViewKind, EngineKind, HostId, IpcCommand, ResourceId,
    SessionEventKind, SessionId, SessionRuntimeMode, TerminalKind, ThinkingEffort, WorkspaceId,
};
use aexus_session::local_discovery::{DiscoveredSession, discovered_session_id};
use aexus_session::{EngineProbeCache, SessionManager};
use aexus_store::AexusStore;
use aexus_terminal::SpawnTerminalRequest;
use common::{StubTurnRuntime, make_short_socket_path, make_temp_dir, send_ok};
use serde_json::{Value, json};

#[tokio::test]
async fn push_ipc_streaming_delivers_live_and_backlog_events_without_polling() {
    let temp_dir = make_temp_dir("push-stream");
    let sock = make_short_socket_path("push");

    let store = Arc::new(AexusStore::open_in_memory().expect("in-memory db"));
    let sess_mgr = Arc::new(SessionManager::with_runtime(
        Arc::new(StubTurnRuntime { delay_ms: 40 }),
        Arc::new(EngineProbeCache::new()),
    ));
    let runtime = Arc::new(
        AexusRuntime::boot_with_store_options(
            store,
            sess_mgr,
            false,
            false,
            false,
            tokio::runtime::Handle::current(),
        )
        .expect("boot runtime"),
    );
    let server = IpcServer::bind_and_serve(sock.clone(), Arc::clone(&runtime))
        .await
        .expect("bind ipc");

    let created = send_ok(
        &sock,
        IpcCommand::SessionCreate {
            engine: EngineKind::Claude,
            model: Some("deepseek-flash".to_owned()),
            effort: Some(ThinkingEffort::Low),
            host: Some(HostId::local()),
            cwd: temp_dir.to_string_lossy().into_owned(),
            title: Some("Push Stream Session".to_owned()),
        },
    )
    .await;
    let sid = SessionId::new(created["id"].as_str().unwrap());

    send_ok(
        &sock,
        IpcCommand::SessionSend {
            session_id: sid.clone(),
            text: "Hello push stream".to_owned(),
            chips: vec![],
        },
    )
    .await;

    // 1. Live push subscription receives all events rapidly once stub finishes (zero polling).
    let started = Instant::now();
    let mut live_events = Vec::new();
    let count = IpcClient::stream_session_events(&sock, sid.clone(), None, 5, |ev| {
        live_events.push(ev.clone());
    })
    .await
    .expect("push stream live events");
    assert_eq!(count, live_events.len());
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "push stream should complete promptly, took {:?}",
        started.elapsed()
    );
    assert!(live_events.iter().any(|e| matches!(
        &e.kind,
        SessionEventKind::AssistantDone { text, .. } if text.contains("Hello push stream")
    )));

    // 2. Subsequent subscription on an already-idle session replays backlog and ends immediately.
    let mut replay_events = Vec::new();
    let replay_start = Instant::now();
    IpcClient::stream_session_events(&sock, sid, Some(1), 5, |ev| {
        replay_events.push(ev.clone());
    })
    .await
    .expect("push stream backlog");
    assert!(replay_start.elapsed() < Duration::from_millis(500));
    assert!(!replay_events.is_empty());
    assert!(replay_events.iter().all(|e| e.seq > 1));

    server.shutdown().await;
    let _ = fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn cli_ipc_only_exit_codes_json_errors_and_delete_safety_guard() {
    let bin = env!("CARGO_BIN_EXE_aexus-code");
    let dead_sock = "/tmp/nonexistent-aexus-v2-ipc.sock";
    let _ = fs::remove_file(dead_sock);

    // 1. `--ipc-only` against missing socket -> ExitCode::IpcUnavailable (4) + JSON error.
    let out_ipc = Command::new(bin)
        .args(["--ipc-only", "--socket", dead_sock, "--json", "app", "ping"])
        .output()
        .expect("spawn binary --ipc-only");
    assert_eq!(out_ipc.status.code(), Some(ExitCode::IpcUnavailable as i32));
    let err_json: Value =
        serde_json::from_slice(&out_ipc.stderr).expect("parse structured JSON error");
    assert_eq!(err_json["ok"], json!(false));
    assert_eq!(err_json["code"], json!("ipc_unavailable"));
    assert_eq!(err_json["exit_code"], json!(4));

    // 2. Bare `session delete <id>` without `--permanent --yes` -> ExitCode::Usage (2) safety guard!
    let temp_dir = make_temp_dir("safety-guard");
    let db_path = temp_dir.join("guard.db");
    let out_del = Command::new(bin)
        .args([
            "--standalone",
            "--db",
            db_path.to_str().unwrap(),
            "--json",
            "session",
            "delete",
            "fake-session-id",
        ])
        .output()
        .expect("spawn binary session delete");
    assert_eq!(out_del.status.code(), Some(ExitCode::Usage as i32));
    let del_err: Value =
        serde_json::from_slice(&out_del.stderr).expect("parse delete guard JSON error");
    assert_eq!(del_err["code"], json!("usage_error"));
    assert!(
        del_err["error"]
            .as_str()
            .is_some_and(|s| s.contains("--permanent") && s.contains("--yes"))
    );

    // 3. Unknown session on `session get` -> ExitCode::NotFound (3).
    let out_nf = Command::new(bin)
        .args([
            "--standalone",
            "--db",
            db_path.to_str().unwrap(),
            "--json",
            "session",
            "get",
            "nonexistent-session-xyz",
        ])
        .output()
        .expect("spawn binary session get");
    assert_eq!(out_nf.status.code(), Some(ExitCode::NotFound as i32));

    // 4. Unknown non-path subcommand -> ExitCode::Usage (2).
    let out_unknown = Command::new(bin)
        .args([
            "--standalone",
            "--db",
            db_path.to_str().unwrap(),
            "notacommand",
        ])
        .output()
        .expect("spawn binary unknown cmd");
    assert_eq!(out_unknown.status.code(), Some(ExitCode::Usage as i32));

    // 5. Verify `classify_error` maps error messages deterministically.
    assert_eq!(
        classify_error(&anyhow::anyhow!("session not found: abc")).0,
        ExitCode::NotFound
    );
    assert_eq!(
        classify_error(&anyhow::anyhow!("operation timed out after 5s")).0,
        ExitCode::Timeout
    );

    let _ = fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn store_v2_session_lifecycle_hide_restore_rename_reset_assign_mode_clear_and_permanent_delete()
{
    let temp_dir = make_temp_dir("session-v2-life");
    let db_path = temp_dir.join("life.db");
    let ws_a_dir = temp_dir.join("proj-a");
    let ws_b_dir = temp_dir.join("proj-b");
    fs::create_dir_all(&ws_a_dir).unwrap();
    fs::create_dir_all(&ws_b_dir).unwrap();

    // Isolated fake native session file to prove `--permanent` deletes it safely without touching real files.
    let fake_artifact = temp_dir.join("fake-claude-session.jsonl");
    fs::write(&fake_artifact, "{\"type\":\"user\",\"message\":\"hi\"}\n").unwrap();

    let sid_keep = discovered_session_id(EngineKind::Claude, "v2-keep-1");
    let sid_hide = discovered_session_id(EngineKind::Codex, "v2-hide-2");
    let sid_perm = discovered_session_id(EngineKind::Claude, "v2-perm-3");

    let batch = vec![
        DiscoveredSession {
            engine: EngineKind::Claude,
            external_session_id: "v2-keep-1".to_owned(),
            title: "Original Keep Title".to_owned(),
            cwd: ws_a_dir.to_string_lossy().into_owned(),
            created_at_ms: 1_700_000_001_000,
            updated_at_ms: 1_700_000_002_000,
            source_path: None,
        },
        DiscoveredSession {
            engine: EngineKind::Codex,
            external_session_id: "v2-hide-2".to_owned(),
            title: "Hide Me Safely".to_owned(),
            cwd: ws_a_dir.to_string_lossy().into_owned(),
            created_at_ms: 1_700_000_003_000,
            updated_at_ms: 1_700_000_004_000,
            source_path: None,
        },
        DiscoveredSession {
            engine: EngineKind::Claude,
            external_session_id: "v2-perm-3".to_owned(),
            title: "Permanent Delete Fixture".to_owned(),
            cwd: ws_a_dir.to_string_lossy().into_owned(),
            created_at_ms: 1_700_000_005_000,
            updated_at_ms: 1_700_000_006_000,
            source_path: Some(fake_artifact.clone()),
        },
    ];

    let ws_b_id = {
        let store = Arc::new(AexusStore::open(&db_path).expect("open db"));
        let runtime = Arc::new(
            AexusRuntime::boot_with_store_options(
                Arc::clone(&store),
                Arc::new(SessionManager::new()),
                false,
                false,
                false,
                tokio::runtime::Handle::current(),
            )
            .unwrap(),
        );

        runtime
            .execute(IpcCommand::WorkspaceOpen {
                root: ResourceId::local(ws_a_dir.to_string_lossy().into_owned()),
                name: Some("AlphaProj".to_owned()),
            })
            .await
            .unwrap();
        let ws_b = runtime
            .execute(IpcCommand::WorkspaceOpen {
                root: ResourceId::local(ws_b_dir.to_string_lossy().into_owned()),
                name: Some("BetaProj".to_owned()),
            })
            .await
            .unwrap();
        let ws_b_id = WorkspaceId::new(ws_b["id"].as_str().unwrap());

        assert_eq!(
            runtime.sessions.merge_discovered_sessions(batch.clone()).await,
            3
        );

        // 1. Rename + persist + reset back to original title
        let renamed = runtime
            .execute(IpcCommand::SessionRename {
                session_id: sid_keep.clone(),
                title: "My Custom Title".to_owned(),
                reset: false,
                sync_native: false,
            })
            .await
            .unwrap();
        assert_eq!(renamed["custom_title"], json!("My Custom Title"));
        assert_eq!(renamed["title"], json!("My Custom Title"));

        let reset = runtime
            .execute(IpcCommand::SessionRename {
                session_id: sid_keep.clone(),
                title: String::new(),
                reset: true,
                sync_native: false,
            })
            .await
            .unwrap();
        assert!(reset["custom_title"].is_null());
        assert_eq!(reset["title"], json!("Original Keep Title"));

        // Re-apply custom title + assign to BetaProj + set mode + clear history
        runtime
            .execute(IpcCommand::SessionRename {
                session_id: sid_keep.clone(),
                title: "Persisted V2 Title".to_owned(),
                reset: false,
                sync_native: false,
            })
            .await
            .unwrap();
        runtime
            .execute(IpcCommand::SessionAssignWorkspace {
                session_id: sid_keep.clone(),
                workspace_id: WorkspaceId::new("BetaProj"),
                group_id: None,
            })
            .await
            .unwrap();
        runtime
            .execute(IpcCommand::SessionSetMode {
                session_id: sid_keep.clone(),
                mode: "headless".to_owned(),
            })
            .await
            .unwrap();
        runtime
            .execute(IpcCommand::SessionClearHistory {
                session_id: sid_keep.clone(),
            })
            .await
            .unwrap();

        // 2. Soft-hide `sid_hide` -> absent from default list, present in hidden_only, restorable!
        runtime
            .execute(IpcCommand::SessionHide {
                session_id: sid_hide.clone(),
                workspace_id: None,
                stop: false,
            })
            .await
            .unwrap();

        let visible = runtime
            .execute(IpcCommand::SessionList {
                engine: None,
                cwd: None,
                include_hidden: false,
                hidden_only: false,
                active_only: false,
                workspace_id: None,
            })
            .await
            .unwrap();
        assert!(
            !visible
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["id"] == json!(sid_hide.as_str())),
            "hidden session must be excluded from default SessionList"
        );

        let hidden_list = runtime
            .execute(IpcCommand::SessionList {
                engine: None,
                cwd: None,
                include_hidden: true,
                hidden_only: true,
                active_only: false,
                workspace_id: None,
            })
            .await
            .unwrap();
        assert_eq!(hidden_list.as_array().unwrap().len(), 1);
        assert_eq!(hidden_list[0]["id"], json!(sid_hide.as_str()));

        // 3. Permanent delete `sid_perm`:
        //    - First verify path-traversal safety guard rejects deleting a path outside engine root!
        let err_escape = runtime
            .execute(IpcCommand::SessionDelete {
                session_id: sid_perm.clone(),
                permanent: true,
                force_local_only: false,
            })
            .await
            .expect_err("permanent delete must reject source_path escaping engine root");
        assert!(
            err_escape.contains("escapes expected engine root"),
            "unexpected safety guard error: {err_escape}"
        );
        assert!(
            fake_artifact.exists(),
            "rejected permanent delete must leave file untouched"
        );

        //    - With `force_local_only: true`, permanent delete tombstones in SQLite cleanly!
        let perm_res = runtime
            .execute(IpcCommand::SessionDelete {
                session_id: sid_perm.clone(),
                permanent: true,
                force_local_only: true,
            })
            .await
            .unwrap();
        assert_eq!(perm_res["deleted"], json!(true));
        assert_eq!(perm_res["permanent"], json!(true));

        store.flush().unwrap();
        ws_b_id
    };

    // 4. Reboot runtime from same SQLite DB & re-merge discovered batch
    let store2 = Arc::new(AexusStore::open(&db_path).expect("reopen db"));
    let runtime2 = AexusRuntime::boot_with_store_options(
        store2,
        Arc::new(SessionManager::new()),
        false,
        false,
        false,
        tokio::runtime::Handle::current(),
    )
    .unwrap();
    runtime2.sessions.merge_discovered_sessions(batch).await;

    assert!(runtime2.sessions.get(&sid_perm).await.is_none());
    let keep2 = runtime2.sessions.get(&sid_keep).await.unwrap();
    assert_eq!(keep2.effective_title(), "Persisted V2 Title");
    assert_eq!(keep2.workspace_id, Some(ws_b_id));

    let hide2 = runtime2.sessions.get(&sid_hide).await.unwrap();
    assert!(hide2.hidden, "hidden override must survive restart");

    let restored = runtime2
        .execute(IpcCommand::SessionRestore {
            session_id: None,
            all: true,
            workspace_id: None,
        })
        .await
        .unwrap();
    assert_eq!(restored["restored_count"], json!(1));
    assert!(!runtime2.sessions.get(&sid_hide).await.unwrap().hidden);

    let _ = fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn native_agent_pty_lifecycle_active_sessions_merge_and_terminal_filtering() {
    let temp_dir = make_temp_dir("agent-pty");
    let store = Arc::new(AexusStore::open_in_memory().expect("in-memory db"));
    let sess_mgr = Arc::new(SessionManager::with_runtime(
        Arc::new(StubTurnRuntime { delay_ms: 800 }),
        Arc::new(EngineProbeCache::new()),
    ));
    let runtime = Arc::new(
        AexusRuntime::boot_with_store_options(
            store,
            sess_mgr,
            false,
            false,
            false,
            tokio::runtime::Handle::current(),
        )
        .expect("boot runtime"),
    );
    let mut ui_rx = runtime.subscribe_ui_events();

    runtime
        .execute(IpcCommand::WorkspaceOpen {
            root: ResourceId::local(temp_dir.to_string_lossy().into_owned()),
            name: Some("PtyProject".to_owned()),
        })
        .await
        .unwrap();

    let s1 = runtime
        .execute(IpcCommand::SessionCreate {
            engine: EngineKind::Claude,
            model: None,
            effort: None,
            host: Some(HostId::local()),
            cwd: temp_dir.to_string_lossy().into_owned(),
            title: Some("Native PTY Agent".to_owned()),
        })
        .await
        .unwrap();
    let sid1 = SessionId::new(s1["id"].as_str().unwrap());

    let s2 = runtime
        .execute(IpcCommand::SessionCreate {
            engine: EngineKind::Codex,
            model: None,
            effort: None,
            host: Some(HostId::local()),
            cwd: temp_dir.to_string_lossy().into_owned(),
            title: Some("Headless Turn Agent".to_owned()),
        })
        .await
        .unwrap();
    let sid2 = SessionId::new(s2["id"].as_str().unwrap());

    // Spawn a bottom shell PTY + a real deterministic `/bin/sh` Agent PTY for `sid1`.
    let shell_term = runtime
        .execute(IpcCommand::TerminalSpawn {
            host: Some(HostId::local()),
            cwd: Some(temp_dir.to_string_lossy().into_owned()),
            title: Some("Bottom Shell".to_owned()),
            cols: None,
            rows: None,
            cell_index: None,
        })
        .await
        .unwrap();
    let shell_tid = shell_term["id"].as_str().unwrap().to_owned();

    let agent_pty = runtime
        .terminals
        .write()
        .unwrap()
        .spawn(SpawnTerminalRequest {
            host: HostId::local(),
            cwd: Some(temp_dir.to_string_lossy().into_owned()),
            title: Some("Native PTY Agent".to_owned()),
            cols: 100,
            rows: 30,
            program_override: Some(("/bin/sh".to_owned(), vec![])),
            kind: TerminalKind::AgentSession {
                session_id: sid1.clone(),
                engine: EngineKind::Claude,
            },
            ..Default::default()
        })
        .expect("spawn deterministic /bin/sh agent PTY");

    // 1. `SessionOpenNative` reattaches existing live PTY, focuses center tab, emits `OpenCenterSession`.
    let opened = runtime
        .execute(IpcCommand::SessionOpenNative {
            session_id: sid1.clone(),
            cols: Some(110),
            rows: Some(32),
            focus: true,
        })
        .await
        .unwrap();
    assert_eq!(opened["terminal_id"], json!(agent_pty.id.as_str()));
    assert_eq!(opened["resumed"], json!(true));
    assert_eq!(
        runtime.layout.read().unwrap().active_memory().active_center_view,
        CenterViewKind::Session {
            session_id: sid1.clone()
        }
    );

    // 2. Write + read + resize on the Agent PTY
    runtime
        .execute(IpcCommand::SessionPtyWrite {
            session_id: sid1.clone(),
            data: "echo AEXUS_NATIVE_PTY_MARKER\n".to_owned(),
        })
        .await
        .unwrap();
    runtime
        .execute(IpcCommand::SessionPtyResize {
            session_id: sid1.clone(),
            cols: 96,
            rows: 28,
        })
        .await
        .unwrap();

    let mut saw_marker = false;
    for _ in 0..25 {
        tokio::time::sleep(Duration::from_millis(40)).await;
        let pty_read = runtime
            .execute(IpcCommand::SessionPtyRead {
                session_id: sid1.clone(),
                lines: Some(40),
            })
            .await
            .unwrap();
        let lines = pty_read["lines"].as_array().unwrap();
        if lines
            .iter()
            .any(|l| l.as_str().is_some_and(|s| s.contains("AEXUS_NATIVE_PTY_MARKER")))
        {
            saw_marker = true;
            break;
        }
    }
    assert!(saw_marker, "expected marker echoed from native Agent PTY");

    // 3. Start an active headless turn on `sid2` so `SessionListActive` merges BOTH!
    runtime
        .execute(IpcCommand::SessionSend {
            session_id: sid2.clone(),
            text: "long running headless turn".to_owned(),
            chips: vec![],
        })
        .await
        .unwrap();

    let active_json = runtime
        .execute(IpcCommand::SessionListActive {
            engine: None,
            host: None,
            workspace_id: None,
        })
        .await
        .unwrap();
    let active_snaps: Vec<ActiveSessionSnapshot> = serde_json::from_value(active_json).unwrap();
    assert_eq!(active_snaps.len(), 2, "expected 1 native PTY + 1 headless turn");
    let snap1 = active_snaps.iter().find(|s| s.session_id == sid1).unwrap();
    assert_eq!(snap1.runtime_mode, SessionRuntimeMode::NativePty);
    assert!(snap1.open_in_center_tab && snap1.is_focused);
    assert_eq!(snap1.workspace_name.as_deref(), Some("PtyProject"));

    let snap2 = active_snaps.iter().find(|s| s.session_id == sid2).unwrap();
    assert_eq!(snap2.runtime_mode, SessionRuntimeMode::HeadlessRpc);

    // 4. `AppStatus` accurately separates `active_sessions` vs `total_sessions`
    let status = runtime.execute(IpcCommand::AppStatus).await.unwrap();
    assert_eq!(status["active_sessions"], json!(2));
    assert_eq!(status["total_sessions"], json!(2));

    // 5. `TerminalList` excludes Agent PTYs unless `include_agents: true`
    let shells_only = runtime
        .execute(IpcCommand::TerminalList {
            include_agents: false,
        })
        .await
        .unwrap();
    assert_eq!(shells_only.as_array().unwrap().len(), 1);
    assert_eq!(shells_only[0]["id"], json!(shell_tid));

    let all_terms = runtime
        .execute(IpcCommand::TerminalList {
            include_agents: true,
        })
        .await
        .unwrap();
    assert_eq!(all_terms.as_array().unwrap().len(), 2);

    // 6. `SessionDetachUi` closes center tab WITHOUT killing the PTY!
    runtime
        .execute(IpcCommand::SessionDetachUi {
            session_id: sid1.clone(),
        })
        .await
        .unwrap();
    assert_eq!(
        runtime.layout.read().unwrap().active_memory().active_center_view,
        CenterViewKind::Editor
    );
    let after_detach = runtime.list_active_sessions(None, None, None).await;
    let snap1_detached = after_detach.iter().find(|s| s.session_id == sid1).unwrap();
    assert!(!snap1_detached.open_in_center_tab);
    assert!(!snap1_detached.is_focused);

    // 7. `SessionInterrupt` & `SessionKill` preserve session history!
    runtime
        .execute(IpcCommand::SessionInterrupt {
            session_id: sid1.clone(),
        })
        .await
        .unwrap();
    runtime
        .execute(IpcCommand::SessionInterrupt {
            session_id: sid2.clone(),
        })
        .await
        .unwrap();
    let killed = runtime
        .execute(IpcCommand::SessionKill {
            session_id: sid1.clone(),
        })
        .await
        .unwrap();
    assert_eq!(killed["killed"], json!(true));
    assert!(
        runtime.sessions.get(&sid1).await.is_some(),
        "SessionKill must NEVER delete session history"
    );

    let mut saw_open = false;
    let mut saw_detach = false;
    while let Ok(ev) = ui_rx.try_recv() {
        match ev {
            RuntimeUiEvent::OpenCenterSession(id) if id == sid1 => saw_open = true,
            RuntimeUiEvent::DetachCenterSession(id) if id == sid1 => saw_detach = true,
            _ => {}
        }
    }
    assert!(saw_open && saw_detach);

    let _ = fs::remove_dir_all(&temp_dir);
}
