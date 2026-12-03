mod common;

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use aexus_cli::cli::{Cli, execute_cli_with_runtime};
use aexus_cli::{AexusRuntime, IpcClient, IpcServer};
use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, EngineKind, HostId, HostSource, HostSpec,
    IpcCommand, OsKind, ResourceId, SessionEventKind, SessionId, SessionRuntimeMode, SessionState,
    TerminalId, ThinkingEffort, WorkspaceId,
};
use aexus_session::local_discovery::{DiscoveredSession, discovered_session_id};
use aexus_session::{
    EngineProbeCache, LocalLiveSessionActivity, RemoteLiveSessionActivity, SessionManager,
    discovered_session_id_for_host,
};
use aexus_store::AexusStore;
use clap::Parser;
use common::{StubTurnRuntime, make_short_socket_path, make_temp_dir, send_ok};
use serde_json::json;

#[tokio::test]
async fn cli_colon_line_jump_workspace_selector_rss_and_session_persistence() {
    let temp_dir = make_temp_dir("l10-roundtrip");
    let db_path = temp_dir.join("persisted.db");
    let target_file = temp_dir.join("jump_target.rs");
    fs::write(&target_file, "line1\nline2\nline3\nfn jump_here() {}\n").unwrap();

    let sock = make_short_socket_path("l10-rt");

    // Boot runtime #1 backed by `db_path` + stub engine
    let sid = {
        let store = Arc::new(AexusStore::open(&db_path).expect("open db"));
        let sess_mgr = Arc::new(SessionManager::with_runtime(
            Arc::new(StubTurnRuntime::default()),
            Arc::new(EngineProbeCache::new()),
        ));
        let runtime = Arc::new(
            AexusRuntime::boot_with_store_options(
                Arc::clone(&store),
                sess_mgr,
                false,
                false,
                false,
                tokio::runtime::Handle::current(),
            )
            .expect("boot runtime #1"),
        );
        let server = IpcServer::bind_and_serve(sock.clone(), Arc::clone(&runtime))
            .await
            .expect("bind ipc #1");

        // 1. Verify real non-zero RSS reporting on macOS/Linux
        let status = send_ok(&sock, IpcCommand::AppStatus).await;
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        assert!(
            status["rss_bytes"].as_u64().unwrap_or(0) > 100_000,
            "expected real process rss_bytes > 100KB, got {}",
            status["rss_bytes"]
        );

        // 2. Verify `editor open file:line:col` shorthand & `runtime.jump_to_line_request`
        let spec_with_line = format!("{}:4:3", target_file.display());
        let parsed_open = Cli::try_parse_from(["aexus-code", "editor", "open", &spec_with_line])
            .expect("parse colon file:line:col");
        let open_res = execute_cli_with_runtime(&parsed_open, &runtime)
            .await
            .expect("execute editor open file:line:col");
        assert_eq!(open_res["line"], json!(4));
        assert_eq!(open_res["column"], json!(3));
        let jump_req = runtime.jump_to_line_request.read().unwrap().clone();
        assert!(matches!(jump_req, Some((_, 4))));

        // 3. Verify `--workspace <name>` selector on `workspace files` and `workspace search`
        send_ok(
            &sock,
            IpcCommand::WorkspaceOpen {
                root: ResourceId::local(temp_dir.to_string_lossy().into_owned()),
                name: Some("MyTargetWS".to_owned()),
            },
        )
        .await;
        let ws_files_cli = Cli::try_parse_from([
            "aexus-code",
            "workspace",
            "files",
            "--workspace",
            "MyTargetWS",
        ])
        .unwrap();
        let files_val = execute_cli_with_runtime(&ws_files_cli, &runtime)
            .await
            .unwrap();
        assert!(
            files_val
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["name"] == json!("jump_target.rs"))
        );

        // 4. Create session, run a turn, and verify live SQLite WAL persistence via turn_observer
        let created = send_ok(
            &sock,
            IpcCommand::SessionCreate {
                engine: EngineKind::Claude,
                model: Some("deepseek-flash".to_owned()),
                effort: Some(ThinkingEffort::Low),
                host: Some(HostId::local()),
                cwd: temp_dir.to_string_lossy().into_owned(),
                title: Some("Persisted Turn Session".to_owned()),
            },
        )
        .await;
        let sid = SessionId::new(created["id"].as_str().unwrap());

        send_ok(
            &sock,
            IpcCommand::SessionSend {
                session_id: sid.clone(),
                text: "Verify WAL persistence".to_owned(),
                chips: vec![],
            },
        )
        .await;

        tokio::time::sleep(Duration::from_millis(60)).await;
        store.flush().expect("flush WAL writer");
        server.shutdown().await;
        sid
    };

    // Boot runtime #2 from the SAME `db_path` -> session & full event log MUST hydrate cleanly!
    let runtime2 = AexusRuntime::boot_with_options(
        Some(db_path.clone()),
        PathBuf::from(&sock),
        tokio::runtime::Handle::current(),
    )
    .expect("boot runtime #2 from persisted db");

    let got = runtime2
        .execute(IpcCommand::SessionGet {
            session_id: sid.clone(),
        })
        .await
        .expect("get hydrated session");
    assert_eq!(got["title"], json!("Persisted Turn Session"));
    assert_eq!(got["state"], json!("idle"));
    assert_eq!(got["context_used_tokens"], json!(450));
    assert_eq!(got["external_session_id"], json!("ext-persisted-99"));

    let history = runtime2
        .execute(IpcCommand::SessionEvents {
            session_id: sid,
            since_seq: None,
            limit: None,
        })
        .await
        .expect("get hydrated session events");
    let ev_arr = history.as_array().unwrap();
    assert!(
        ev_arr.len() >= 4,
        "expected persisted user + delta + usage + done events, got {ev_arr:?}"
    );

    let _ = fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn external_session_tombstone_survives_rediscovery_and_restart_and_preview_pins_on_open() {
    let temp_dir = make_temp_dir("tombstone-preview");
    let db_path = temp_dir.join("tombstone.db");
    let sock = make_short_socket_path("tmb");
    let preview_file = temp_dir.join("preview_me.rs");
    fs::write(&preview_file, "pub fn preview() {}\n").unwrap();

    let ext_sid = discovered_session_id(EngineKind::Claude, "ext-dead-1");
    let keep_sid = discovered_session_id(EngineKind::Claude, "ext-keep-2");
    let batch = vec![
        DiscoveredSession {
            engine: EngineKind::Claude,
            external_session_id: "ext-dead-1".to_owned(),
            title: "Delete Me".to_owned(),
            cwd: temp_dir.to_string_lossy().into_owned(),
            created_at_ms: 1_700_000_000_000,
            updated_at_ms: 1_700_000_005_000,
            source_path: None,
        },
        DiscoveredSession {
            engine: EngineKind::Claude,
            external_session_id: "ext-keep-2".to_owned(),
            title: "Original External Title".to_owned(),
            cwd: temp_dir.to_string_lossy().into_owned(),
            created_at_ms: 1_700_000_010_000,
            updated_at_ms: 1_700_000_015_000,
            source_path: None,
        },
    ];

    {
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

        // 1. Open file as preview tab first, then call EditorOpen -> must pin it!
        let doc_id = runtime.docs.open_local_preview(&preview_file).unwrap();
        assert!(runtime.docs.is_preview(&doc_id));
        runtime
            .execute(IpcCommand::EditorOpen {
                resource: ResourceId::local(preview_file.to_string_lossy().into_owned()),
                line: Some(1),
                column: None,
            })
            .await
            .unwrap();
        assert!(
            !runtime.docs.is_preview(&doc_id),
            "EditorOpen via CLI/IPC must promote preview tab to pinned"
        );

        // 2. Merge discovered external sessions, delete one, rename & pin the other
        assert_eq!(
            runtime.sessions.merge_discovered_sessions(batch.clone()).await,
            2
        );
        runtime
            .execute(IpcCommand::SessionDelete {
                session_id: ext_sid.clone(),
                permanent: false,
                force_local_only: false,
            })
            .await
            .unwrap();
        runtime
            .execute(IpcCommand::SessionRename {
                session_id: keep_sid.clone(),
                title: "Custom User Title".to_owned(),
                reset: false,
                sync_native: false,
            })
            .await
            .unwrap();
        runtime
            .execute(IpcCommand::SessionPin {
                session_id: keep_sid.clone(),
                pinned: true,
            })
            .await
            .unwrap();

        // Unchanged rediscovery must skip the tombstone and preserve the retained session
        // without reporting a change (which would trigger an unnecessary UI refresh).
        assert_eq!(
            runtime.sessions.merge_discovered_sessions(batch.clone()).await,
            0
        );
        assert!(runtime.sessions.get(&ext_sid).await.is_none());
        let kept = runtime.sessions.get(&keep_sid).await.unwrap();
        assert_eq!(kept.title, "Custom User Title");
        assert!(kept.pinned);

        store.flush().unwrap();
    }

    // 3. Restart runtime on the same DB and re-merge discovered sessions:
    //    `ext_sid` MUST stay dismissed and `keep_sid` MUST keep its custom title + pinned flag!
    let store2 = Arc::new(AexusStore::open(&db_path).expect("open db #2"));
    let runtime2 = AexusRuntime::boot_with_store_options(
        store2,
        Arc::new(SessionManager::new()),
        false,
        false,
        false,
        tokio::runtime::Handle::current(),
    )
    .unwrap();
    // Persisted summaries are already hydrated during boot.
    assert_eq!(runtime2.sessions.merge_discovered_sessions(batch).await, 0);
    assert!(
        runtime2.sessions.get(&ext_sid).await.is_none(),
        "deleted external session must never resurrect after restart"
    );
    let kept2 = runtime2.sessions.get(&keep_sid).await.unwrap();
    assert_eq!(kept2.title, "Custom User Title");
    assert!(kept2.pinned);

    let _ = fs::remove_file(&sock);
    let _ = fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
#[ignore = "live real-engine streaming smoke test using ONLY Antigravity (Hydrogen Medium) and Claude Code (Deepseek Flash low)"]
async fn real_antigravity_hydrogen_medium_and_claude_deepseek_flash_low_live_streaming() {
    let temp_dir = make_temp_dir("live-engines");
    let db_path = temp_dir.join("live.db");
    let sock = make_short_socket_path("liv");

    let runtime = Arc::new(
        AexusRuntime::boot_with_options(
            Some(db_path.clone()),
            PathBuf::from(&sock),
            tokio::runtime::Handle::current(),
        )
        .expect("boot live runtime"),
    );
    let server = IpcServer::bind_and_serve(&sock, Arc::clone(&runtime))
        .await
        .expect("bind live IPC");

    // 1. Live Antigravity (`gemini-4-hydrogen`, `medium`) streaming session
    let agy_created = send_ok(
        &sock,
        IpcCommand::SessionCreate {
            engine: EngineKind::Antigravity,
            model: Some("gemini-4-hydrogen".to_owned()),
            effort: Some(ThinkingEffort::Medium),
            host: Some(HostId::local()),
            cwd: temp_dir.to_string_lossy().into_owned(),
            title: Some("Live Antigravity Hydrogen Medium".to_owned()),
        },
    )
    .await;
    let agy_sid = SessionId::new(agy_created["id"].as_str().unwrap());
    send_ok(
        &sock,
        IpcCommand::SessionSend {
            session_id: agy_sid.clone(),
            text: "Reply with only the single word PONG.".to_owned(),
            chips: vec![],
        },
    )
    .await;

    let mut agy_streamed = Vec::new();
    IpcClient::stream_session_events(&sock, agy_sid.clone(), None, 35, |ev| {
        agy_streamed.push(ev.clone());
    })
    .await
    .expect("stream live Antigravity events");
    let agy_summary = send_ok(
        &sock,
        IpcCommand::SessionGet {
            session_id: agy_sid.clone(),
        },
    )
    .await;
    assert_eq!(agy_summary["state"], json!("idle"));
    assert!(
        agy_streamed.iter().any(|e| matches!(
            &e.kind,
            SessionEventKind::AssistantDone { text, .. } if text.to_uppercase().contains("PONG")
        )),
        "expected PONG from Antigravity Hydrogen Medium, got: {agy_streamed:?}"
    );

    // 2. Live Claude Code (`deepseek-flash`, `low`) streaming session
    let claude_created = send_ok(
        &sock,
        IpcCommand::SessionCreate {
            engine: EngineKind::Claude,
            model: Some("deepseek-flash".to_owned()),
            effort: Some(ThinkingEffort::Low),
            host: Some(HostId::local()),
            cwd: temp_dir.to_string_lossy().into_owned(),
            title: Some("Live Claude DeepSeek Flash Low".to_owned()),
        },
    )
    .await;
    let claude_sid = SessionId::new(claude_created["id"].as_str().unwrap());
    send_ok(
        &sock,
        IpcCommand::SessionSend {
            session_id: claude_sid.clone(),
            text: "Reply with only the single word PONG.".to_owned(),
            chips: vec![],
        },
    )
    .await;

    let mut claude_streamed = Vec::new();
    IpcClient::stream_session_events(&sock, claude_sid.clone(), None, 35, |ev| {
        claude_streamed.push(ev.clone());
    })
    .await
    .expect("stream live Claude events");
    let claude_summary = send_ok(
        &sock,
        IpcCommand::SessionGet {
            session_id: claude_sid.clone(),
        },
    )
    .await;
    assert_eq!(claude_summary["state"], json!("idle"));
    assert!(
        claude_streamed.iter().any(|e| matches!(
            &e.kind,
            SessionEventKind::AssistantDone { text, .. } if text.to_uppercase().contains("PONG")
        )),
        "expected PONG from Claude DeepSeek Flash Low, got: {claude_streamed:?}"
    );

    runtime.store.flush().unwrap();
    server.shutdown().await;
    let _ = fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn cold_boot_sqlite_recovery_resets_stale_running_and_detached_preserving_overrides() {
    let temp_dir = make_temp_dir("cold-boot-zombie-recovery");
    let db_path = temp_dir.join("cold_recovery.db");
    let ws_dir = temp_dir.join("recovery-proj");
    fs::create_dir_all(&ws_dir).unwrap();

    let (ws_id, sid_running, sid_detached, sid_error) = {
        let store = Arc::new(AexusStore::open(&db_path).expect("open db #1"));
        let runtime = Arc::new(
            AexusRuntime::boot_with_store_options(
                Arc::clone(&store),
                Arc::new(SessionManager::new()),
                false,
                false,
                false,
                tokio::runtime::Handle::current(),
            )
            .expect("boot runtime #1"),
        );

        let ws_val = runtime
            .execute(IpcCommand::WorkspaceOpen {
                root: ResourceId::local(ws_dir.to_string_lossy().into_owned()),
                name: Some("RecoveryWorkspace".to_owned()),
            })
            .await
            .unwrap();
        let ws_id = WorkspaceId::new(ws_val["id"].as_str().unwrap());

        let c_run = runtime
            .execute(IpcCommand::SessionCreate {
                engine: EngineKind::Antigravity,
                model: None,
                effort: None,
                host: Some(HostId::local()),
                cwd: ws_dir.to_string_lossy().into_owned(),
                title: Some("Original Running Title".to_owned()),
            })
            .await
            .unwrap();
        let sid_running = SessionId::new(c_run["id"].as_str().unwrap());

        let c_det = runtime
            .execute(IpcCommand::SessionCreate {
                engine: EngineKind::Claude,
                model: None,
                effort: None,
                host: Some(HostId::local()),
                cwd: ws_dir.to_string_lossy().into_owned(),
                title: Some("Original Detached Title".to_owned()),
            })
            .await
            .unwrap();
        let sid_detached = SessionId::new(c_det["id"].as_str().unwrap());

        let c_err = runtime
            .execute(IpcCommand::SessionCreate {
                engine: EngineKind::Codex,
                model: None,
                effort: None,
                host: Some(HostId::local()),
                cwd: ws_dir.to_string_lossy().into_owned(),
                title: Some("Persisted Error Session".to_owned()),
            })
            .await
            .unwrap();
        let sid_error = SessionId::new(c_err["id"].as_str().unwrap());

        // Apply custom_title, pinned, and workspace_id overrides to both Running and Detached sessions.
        runtime
            .execute(IpcCommand::SessionRename {
                session_id: sid_running.clone(),
                title: "Custom Running Survivor".to_owned(),
                reset: false,
                sync_native: false,
            })
            .await
            .unwrap();
        runtime
            .execute(IpcCommand::SessionPin {
                session_id: sid_running.clone(),
                pinned: true,
            })
            .await
            .unwrap();
        runtime
            .execute(IpcCommand::SessionAssignWorkspace {
                session_id: sid_running.clone(),
                workspace_id: ws_id.clone(),
                group_id: None,
            })
            .await
            .unwrap();

        runtime
            .execute(IpcCommand::SessionRename {
                session_id: sid_detached.clone(),
                title: "Custom Detached Survivor".to_owned(),
                reset: false,
                sync_native: false,
            })
            .await
            .unwrap();
        runtime
            .execute(IpcCommand::SessionPin {
                session_id: sid_detached.clone(),
                pinned: true,
            })
            .await
            .unwrap();
        runtime
            .execute(IpcCommand::SessionAssignWorkspace {
                session_id: sid_detached.clone(),
                workspace_id: ws_id.clone(),
                group_id: None,
            })
            .await
            .unwrap();
        runtime
            .execute(IpcCommand::SessionDetachUi {
                session_id: sid_detached.clone(),
            })
            .await
            .unwrap();

        // Simulate abrupt process termination leaving stale Running / Detached states and dead PID/PTY handles.
        let mut stale_run = runtime.sessions.get(&sid_running).await.unwrap();
        stale_run.state = SessionState::Running;
        stale_run.pid = Some(91_919);
        stale_run.pty_terminal_id = Some(TerminalId::new("term-dead-1"));
        stale_run.last_activity_at_ms = Some(1_700_000_050_000);
        store.upsert_session(&stale_run).unwrap();

        let mut stale_det = runtime.sessions.get(&sid_detached).await.unwrap();
        stale_det.state = SessionState::Detached;
        stale_det.pid = Some(92_929);
        stale_det.pty_terminal_id = Some(TerminalId::new("term-dead-2"));
        store.upsert_session(&stale_det).unwrap();

        let mut persisted_err = runtime.sessions.get(&sid_error).await.unwrap();
        persisted_err.state = SessionState::Error;
        store.upsert_session_async(&persisted_err).unwrap();

        // Omit explicit `store.flush()` so `StoreWriter::drop` is also exercised cleanly.
        (ws_id, sid_running, sid_detached, sid_error)
    };

    // 1. Cold reopen of `AexusStore` normalizes both `Running` and `Detached` in SQLite immediately.
    let store2 = Arc::new(AexusStore::open(&db_path).expect("reopen db #2"));
    assert_eq!(
        store2.get_session(&sid_running).unwrap().unwrap().state,
        SessionState::Idle
    );
    assert_eq!(
        store2.get_session(&sid_detached).unwrap().unwrap().state,
        SessionState::Idle
    );
    assert_eq!(
        store2.get_session(&sid_error).unwrap().unwrap().state,
        SessionState::Error
    );

    // 2. Also seed live-connection `Running` + `Detached` rows right before `AexusRuntime` boot
    //    to verify `boot_with_store_options` sanitizes both zombie states while keeping all overrides!
    {
        let mut raw_run = store2.get_session(&sid_running).unwrap().unwrap();
        raw_run.state = SessionState::Running;
        raw_run.pid = Some(88_888);
        store2.upsert_session(&raw_run).unwrap();

        let mut raw_det = store2.get_session(&sid_detached).unwrap().unwrap();
        raw_det.state = SessionState::Detached;
        raw_det.pid = Some(88_889);
        store2.upsert_session(&raw_det).unwrap();
    }

    let runtime2 = AexusRuntime::boot_with_store_options(
        Arc::clone(&store2),
        Arc::new(SessionManager::new()),
        false,
        false,
        false,
        tokio::runtime::Handle::current(),
    )
    .expect("boot runtime #2");

    let got_run = runtime2
        .execute(IpcCommand::SessionGet {
            session_id: sid_running.clone(),
        })
        .await
        .unwrap();
    assert_eq!(got_run["state"], json!("idle"));
    assert!(got_run["pid"].is_null());
    assert!(got_run["pty_terminal_id"].is_null());
    assert_eq!(got_run["custom_title"], json!("Custom Running Survivor"));
    assert_eq!(got_run["title"], json!("Custom Running Survivor"));
    assert_eq!(got_run["pinned"], json!(true));
    assert_eq!(got_run["workspace_id"], json!(ws_id.as_str()));

    let got_det = runtime2
        .execute(IpcCommand::SessionGet {
            session_id: sid_detached.clone(),
        })
        .await
        .unwrap();
    assert_eq!(got_det["state"], json!("idle"));
    assert!(got_det["pid"].is_null());
    assert!(got_det["pty_terminal_id"].is_null());
    assert_eq!(got_det["custom_title"], json!("Custom Detached Survivor"));
    assert_eq!(got_det["title"], json!("Custom Detached Survivor"));
    assert_eq!(got_det["pinned"], json!(true));
    assert_eq!(got_det["workspace_id"], json!(ws_id.as_str()));

    let got_err = runtime2
        .execute(IpcCommand::SessionGet {
            session_id: sid_error.clone(),
        })
        .await
        .unwrap();
    assert_eq!(got_err["state"], json!("error"));

    let active_after_cold_boot = runtime2
        .execute(IpcCommand::SessionList {
            engine: None,
            cwd: None,
            include_hidden: false,
            hidden_only: false,
            active_only: true,
            workspace_id: None,
        })
        .await
        .unwrap();
    assert!(
        active_after_cold_boot.as_array().unwrap().is_empty(),
        "stale dead Running/Detached sessions must never appear active after cold boot"
    );

    store2.flush().unwrap();
    let _ = fs::remove_dir_all(&temp_dir);
}

#[tokio::test]
async fn live_external_local_and_remote_activity_propagates_across_session_list_and_active_ipc() {
    let temp_dir = make_temp_dir("ext-live-ipc");
    let local_ws_dir = temp_dir.join("local-proj");
    fs::create_dir_all(&local_ws_dir).unwrap();
    let sock = make_short_socket_path("exlv");

    let store = Arc::new(AexusStore::open_in_memory().expect("in-memory db"));
    let runtime = Arc::new(
        AexusRuntime::boot_with_store_options(
            store,
            Arc::new(SessionManager::new()),
            false,
            false,
            false,
            tokio::runtime::Handle::current(),
        )
        .expect("boot isolated runtime"),
    );
    let server = IpcServer::bind_and_serve(sock.clone(), Arc::clone(&runtime))
        .await
        .expect("bind ipc server");

    // Register local workspace + remote SSH host + remote workspace
    send_ok(
        &sock,
        IpcCommand::WorkspaceOpen {
            root: ResourceId::local(local_ws_dir.to_string_lossy().into_owned()),
            name: Some("LocalLiveWS".to_owned()),
        },
    )
    .await;

    let remote_host = HostId::new("gpu-live-box");
    send_ok(
        &sock,
        IpcCommand::HostAdd {
            spec: HostSpec {
                id: remote_host.clone(),
                alias: "gpulive".to_owned(),
                name: "GPU Live Box".to_owned(),
                hostname: "10.0.99.8".to_owned(),
                port: 22,
                user: Some("researcher".to_owned()),
                identity_file: None,
                os: OsKind::Ubuntu,
                default_dir: Some("/srv/work".to_owned()),
                source: HostSource::User,
                proxy_jump: None,
            },
        },
    )
    .await;
    send_ok(
        &sock,
        IpcCommand::WorkspaceOpen {
            root: ResourceId::remote(remote_host.clone(), "/srv/work".to_owned()),
            name: Some("RemoteLiveWS".to_owned()),
        },
    )
    .await;

    let local_cwd = fs::canonicalize(&local_ws_dir)
        .unwrap_or_else(|_| local_ws_dir.clone())
        .to_string_lossy()
        .into_owned();

    // Seed 1 idle local session + 1 live local Antigravity session (pid 42424) + 1 live remote Claude session (pid 53535)
    let idle_sid = discovered_session_id(EngineKind::Codex, "codex-idle-bg");
    runtime
        .sessions
        .merge_discovered_sessions(vec![DiscoveredSession {
            engine: EngineKind::Codex,
            external_session_id: "codex-idle-bg".to_owned(),
            title: "Idle Historical Codex".to_owned(),
            cwd: local_cwd.clone(),
            created_at_ms: 1_700_000_001_000,
            updated_at_ms: 1_700_000_002_000,
            source_path: None,
        }])
        .await;

    let local_live_sid = discovered_session_id(EngineKind::Antigravity, "agy-live-turn-1");
    let local_live_ts: i64 = 1_700_000_123_456;
    assert!(
        runtime
            .sessions
            .set_local_external_activity(vec![LocalLiveSessionActivity {
                session: DiscoveredSession {
                    engine: EngineKind::Antigravity,
                    external_session_id: "agy-live-turn-1".to_owned(),
                    title: "Live Antigravity Agent".to_owned(),
                    cwd: local_cwd.clone(),
                    created_at_ms: 1_700_000_100_000,
                    updated_at_ms: 1_700_000_110_000,
                    source_path: None,
                },
                pid: Some(42_424),
                last_activity_at_ms: local_live_ts,
            }])
            .await
    );

    let remote_live_sid =
        discovered_session_id_for_host(&remote_host, EngineKind::Claude, "claude-remote-turn-1");
    let remote_live_ts: i64 = 1_700_000_234_567;
    assert!(
        runtime
            .sessions
            .update_remote_live_activity(
                &remote_host,
                vec![RemoteLiveSessionActivity {
                    session: DiscoveredSession {
                        engine: EngineKind::Claude,
                        external_session_id: "claude-remote-turn-1".to_owned(),
                        title: "Remote Claude Agent".to_owned(),
                        cwd: "/srv/work/sub".to_owned(),
                        created_at_ms: 1_700_000_200_000,
                        updated_at_ms: 1_700_000_210_000,
                        source_path: None,
                    },
                    pid: Some(42_424),
                    last_activity_at_ms: remote_live_ts,
                }],
            )
            .await
    );

    // 1. `SessionList(active_only: false)` returns all 3 with exact running states, PIDs, and timestamps.
    let all_list = send_ok(
        &sock,
        IpcCommand::SessionList {
            engine: None,
            cwd: None,
            include_hidden: false,
            hidden_only: false,
            active_only: false,
            workspace_id: None,
        },
    )
    .await;
    let all_arr = all_list.as_array().unwrap();
    assert_eq!(all_arr.len(), 3);

    let local_item = all_arr
        .iter()
        .find(|s| s["id"] == json!(local_live_sid.as_str()))
        .expect("local live session in SessionList");
    assert_eq!(local_item["state"], json!("running"));
    assert_eq!(local_item["pid"], json!(42_424));
    assert_eq!(local_item["last_activity_at_ms"], json!(local_live_ts));

    let remote_item = all_arr
        .iter()
        .find(|s| s["id"] == json!(remote_live_sid.as_str()))
        .expect("remote live session in SessionList");
    assert_eq!(remote_item["state"], json!("running"));
    assert_eq!(remote_item["pid"], json!(42_424));
    assert_eq!(remote_item["last_activity_at_ms"], json!(remote_live_ts));

    let idle_item = all_arr
        .iter()
        .find(|s| s["id"] == json!(idle_sid.as_str()))
        .expect("idle session in SessionList");
    assert_eq!(idle_item["state"], json!("idle"));
    assert!(idle_item["pid"].is_null());

    // 2. `SessionList(active_only: true)` returns ONLY the 2 running external sessions!
    let active_only_list = send_ok(
        &sock,
        IpcCommand::SessionList {
            engine: None,
            cwd: None,
            include_hidden: false,
            hidden_only: false,
            active_only: true,
            workspace_id: None,
        },
    )
    .await;
    let active_only_arr = active_only_list.as_array().unwrap();
    assert_eq!(active_only_arr.len(), 2);
    for item in active_only_arr {
        assert_eq!(item["state"], json!("running"));
        assert_eq!(item["pid"], json!(42_424));
    }

    // 3. `SessionListActive` returns both external sessions with `Streaming`, `externally_managed == true`, PID, and workspace mapping.
    let active_snaps: Vec<ActiveSessionSnapshot> = serde_json::from_value(
        send_ok(
            &sock,
            IpcCommand::SessionListActive {
                engine: None,
                host: None,
                workspace_id: None,
            },
        )
        .await,
    )
    .unwrap();
    assert_eq!(active_snaps.len(), 2);
    // Remote has higher `last_activity_at_ms` -> sorts first!
    assert_eq!(active_snaps[0].session_id, remote_live_sid);
    assert_eq!(active_snaps[0].activity, ActiveSessionActivity::Streaming);
    assert_eq!(active_snaps[0].runtime_mode, SessionRuntimeMode::NativePty);
    assert!(active_snaps[0].externally_managed);
    assert_eq!(active_snaps[0].pid, Some(42_424));
    assert_eq!(active_snaps[0].last_activity_at_ms, remote_live_ts);
    assert_eq!(
        active_snaps[0].workspace_name.as_deref(),
        Some("RemoteLiveWS")
    );

    assert_eq!(active_snaps[1].session_id, local_live_sid);
    assert_eq!(active_snaps[1].activity, ActiveSessionActivity::Streaming);
    assert!(active_snaps[1].externally_managed);
    assert_eq!(active_snaps[1].pid, Some(42_424));
    assert_eq!(active_snaps[1].last_activity_at_ms, local_live_ts);
    assert_eq!(
        active_snaps[1].workspace_name.as_deref(),
        Some("LocalLiveWS")
    );

    let app_status = send_ok(&sock, IpcCommand::AppStatus).await;
    assert_eq!(app_status["active_sessions"], json!(2));
    assert_eq!(app_status["total_sessions"], json!(3));

    // Guard against hijacking a session currently running in another external client!
    let hijack_err = runtime
        .execute(IpcCommand::SessionOpenNative {
            session_id: local_live_sid.clone(),
            cols: Some(80),
            rows: Some(24),
            focus: false,
        })
        .await
        .expect_err("SessionOpenNative must refuse externally running session");
    assert!(
        hijack_err.contains("already running in another"),
        "unexpected error: {hijack_err}"
    );

    // 4. External turns complete -> clear local & remote live tables -> immediate recovery to `idle` + `pid: null`!
    assert!(runtime.sessions.set_local_external_activity(vec![]).await);
    assert!(
        runtime
            .sessions
            .update_remote_live_activity(&remote_host, vec![])
            .await
    );

    let after_clear_active_only = send_ok(
        &sock,
        IpcCommand::SessionList {
            engine: None,
            cwd: None,
            include_hidden: false,
            hidden_only: false,
            active_only: true,
            workspace_id: None,
        },
    )
    .await;
    assert!(after_clear_active_only.as_array().unwrap().is_empty());

    let after_clear_snaps = send_ok(
        &sock,
        IpcCommand::SessionListActive {
            engine: None,
            host: None,
            workspace_id: None,
        },
    )
    .await;
    assert!(after_clear_snaps.as_array().unwrap().is_empty());

    let after_clear_all = send_ok(
        &sock,
        IpcCommand::SessionList {
            engine: None,
            cwd: None,
            include_hidden: false,
            hidden_only: false,
            active_only: false,
            workspace_id: None,
        },
    )
    .await;
    for s in after_clear_all.as_array().unwrap() {
        assert_eq!(s["state"], json!("idle"));
        assert!(s["pid"].is_null());
    }

    let local_got = send_ok(
        &sock,
        IpcCommand::SessionGet {
            session_id: local_live_sid,
        },
    )
    .await;
    assert_eq!(local_got["state"], json!("idle"));
    assert!(local_got["pid"].is_null());

    let remote_got = send_ok(
        &sock,
        IpcCommand::SessionGet {
            session_id: remote_live_sid,
        },
    )
    .await;
    assert_eq!(remote_got["state"], json!("idle"));
    assert!(remote_got["pid"].is_null());

    server.shutdown().await;
    let _ = fs::remove_dir_all(&temp_dir);
}
