mod common;

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use aexus_cli::cli::{Cli, execute_cli_with_runtime};
use aexus_cli::{AexusRuntime, IpcClient, IpcServer};
use aexus_contract::{
    EngineKind, HostId, IpcCommand, ResourceId, SessionEventKind, SessionId, ThinkingEffort,
};
use aexus_session::local_discovery::{DiscoveredSession, discovered_session_id};
use aexus_session::{EngineProbeCache, SessionManager};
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
