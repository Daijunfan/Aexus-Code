mod common;

use std::collections::HashMap;
use std::fs;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use aexus_cli::cli::{
    Cli, build_acp_request, build_ipc_command, encode_terminal_keys, execute_cli_with_runtime,
    extract_acp_text_delta, format_output,
};
use aexus_cli::{AexusRuntime, RuntimeUiEvent, UiHarnessBridge};
use aexus_contract::{
    CenterViewKind, IpcCommand, PanelId, ThemeKind, UiBoundsRect, UiInputModifiers,
    UiInspectSnapshot, UiKeyInput, UiMouseButton, UiMouseEventKind, UiMouseInput, WorkbenchMode,
};
use clap::Parser;
use common::make_temp_dir;
use serde_json::{Value, json};

#[tokio::test]
async fn ui_harness_bridge_delegation_headless_fallback_and_runtime_ui_events() {
    struct MockBridge {
        calls: Mutex<Vec<String>>,
    }

    impl UiHarnessBridge for MockBridge {
        fn inspect(
            &self,
            include_bounds: bool,
        ) -> Pin<Box<dyn Future<Output = Result<UiInspectSnapshot, String>> + Send + '_>> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("inspect:{include_bounds}"));
            Box::pin(async move {
                let mut bounds = HashMap::new();
                if include_bounds {
                    bounds.insert(
                        "title-bar".to_owned(),
                        UiBoundsRect {
                            x: 0.0,
                            y: 0.0,
                            width: 1440.0,
                            height: 36.0,
                        },
                    );
                }
                Ok(UiInspectSnapshot {
                    mode: WorkbenchMode::Ade,
                    theme: ThemeKind::Dark,
                    zoom_percent: 120,
                    window_width: 1440.0,
                    window_height: 900.0,
                    focused_selector: Some("editor".to_owned()),
                    active_center_view: CenterViewKind::Editor,
                    open_tabs: vec![],
                    active_session_ids: vec![],
                    workspace_ids: vec![],
                    bounds,
                })
            })
        }

        fn mouse(
            &self,
            input: UiMouseInput,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("mouse:{:?}:{},{}", input.kind, input.x, input.y));
            Box::pin(async { Ok(json!({"dispatched": "mouse"})) })
        }

        fn key(
            &self,
            input: UiKeyInput,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("key:{}", input.key));
            Box::pin(async { Ok(json!({"dispatched": "key"})) })
        }

        fn resize(
            &self,
            width: u32,
            height: u32,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("resize:{width}x{height}"));
            Box::pin(async move { Ok(json!({"width": width, "height": height})) })
        }

        fn screenshot(
            &self,
            path: String,
            settle_ms: u64,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("screenshot:{path}:{settle_ms}"));
            Box::pin(async move { Ok(json!({"saved": path})) })
        }
    }

    let runtime = AexusRuntime::boot_in_memory(tokio::runtime::Handle::current())
        .expect("boot in-memory runtime");
    let mut ui_rx = runtime.subscribe_ui_events();

    // 1. Without a bridge attached: `AppInspect` returns headless fallback; `UiMouse` returns error.
    let headless_snap = runtime
        .execute(IpcCommand::AppInspect {
            include_bounds: true,
        })
        .await
        .expect("headless inspect fallback");
    assert_eq!(headless_snap["zoom_percent"], json!(100));
    assert!(
        runtime
            .execute(IpcCommand::UiMouse(UiMouseInput {
                kind: UiMouseEventKind::Down,
                x: 10.0,
                y: 20.0,
                button: Some(UiMouseButton::Left),
                click_count: Some(1),
                dx: None,
                dy: None,
                modifiers: UiInputModifiers::default(),
            }))
            .await
            .is_err()
    );

    // 2. `AppSetZoom` and `AppFocus` emit `ZoomChanged` and `FocusChanged` events!
    let zoomed = runtime
        .execute(IpcCommand::AppSetZoom {
            zoom_percent: Some(120),
            delta: None,
        })
        .await
        .unwrap();
    assert_eq!(zoomed["zoom_percent"], json!(120));
    runtime
        .execute(IpcCommand::AppFocus {
            panel: Some(PanelId::Right),
        })
        .await
        .unwrap();

    let mut saw_zoom = false;
    let mut saw_focus = false;
    while let Ok(ev) = ui_rx.try_recv() {
        match ev {
            RuntimeUiEvent::ZoomChanged(120) => saw_zoom = true,
            RuntimeUiEvent::FocusChanged(Some(PanelId::Right)) => saw_focus = true,
            _ => {}
        }
    }
    assert!(saw_zoom && saw_focus);

    // 3. Attach mock `UiHarnessBridge` -> all 5 bridge methods delegate cleanly!
    let bridge = Arc::new(MockBridge {
        calls: Mutex::new(Vec::new()),
    });
    runtime.set_ui_harness_bridge(Arc::clone(&bridge) as Arc<dyn UiHarnessBridge>);

    let bridged = runtime
        .execute(IpcCommand::AppInspect {
            include_bounds: true,
        })
        .await
        .unwrap();
    assert_eq!(bridged["bounds"]["title-bar"]["height"], json!(36.0));
    runtime
        .execute(IpcCommand::UiMouse(UiMouseInput {
            kind: UiMouseEventKind::Down,
            x: 12.0,
            y: 34.0,
            button: Some(UiMouseButton::Left),
            click_count: Some(1),
            dx: None,
            dy: None,
            modifiers: UiInputModifiers::default(),
        }))
        .await
        .unwrap();
    runtime
        .execute(IpcCommand::UiKey(UiKeyInput {
            key: "cmd-k".to_owned(),
            text: None,
            modifiers: UiInputModifiers::default(),
        }))
        .await
        .unwrap();
    runtime
        .execute(IpcCommand::UiResize {
            width: 1600,
            height: 1000,
        })
        .await
        .unwrap();
    runtime
        .execute(IpcCommand::UiScreenshot {
            path: "/tmp/mock-shot.png".to_owned(),
            settle_ms: Some(50),
        })
        .await
        .unwrap();

    let calls = bridge.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 5);
    assert_eq!(calls[0], "inspect:true");
    assert_eq!(calls[1], "mouse:Down:12,34");
    assert_eq!(calls[2], "key:cmd-k");
    assert_eq!(calls[3], "resize:1600x1000");
    assert_eq!(calls[4], "screenshot:/tmp/mock-shot.png:50");
}

#[tokio::test]
async fn v2_project_editor_terminal_host_diag_positional_open_human_format_and_dsh_tui() {
    let temp_dir = make_temp_dir("v2-all-domains");
    let proj_a = temp_dir.join("alpha-repo");
    let proj_b = temp_dir.join("beta-repo");
    fs::create_dir_all(&proj_a).unwrap();
    fs::create_dir_all(&proj_b).unwrap();
    let sample_rs = proj_a.join("lib.rs");
    fs::write(&sample_rs, "pub fn a() {}\npub fn b() {}\n").unwrap();

    let runtime = AexusRuntime::boot_in_memory(tokio::runtime::Handle::current())
        .expect("boot in-memory runtime");

    // 1. `project` alias: add, rename, reorder, collapse, focus, list
    let ws1 = execute_cli_with_runtime(
        &Cli::try_parse_from([
            "aexus-code",
            "project",
            "add",
            proj_a.to_str().unwrap(),
            "--name",
            "Alpha",
        ])
        .unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    let ws2 = execute_cli_with_runtime(
        &Cli::try_parse_from([
            "aexus-code",
            "project",
            "add",
            proj_b.to_str().unwrap(),
            "--name",
            "Beta",
        ])
        .unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    let id1 = ws1["id"].as_str().unwrap().to_owned();
    let id2 = ws2["id"].as_str().unwrap().to_owned();

    execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "project", "rename", "Alpha", "AlphaRenamed"]).unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "project", "collapse", "AlphaRenamed"]).unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "project", "reorder", &id2, &id1]).unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "project", "focus", "Beta"]).unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    let ws_list = execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "project", "list"]).unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    assert_eq!(ws_list[0]["name"], json!("Beta"));
    assert_eq!(ws_list[1]["name"], json!("AlphaRenamed"));
    assert_eq!(ws_list[1]["collapsed"], json!(true));

    // 2. Editor v2: untitled, positional open, close-all, reopen, fs mkdir/create/rename/delete
    execute_cli_with_runtime(
        &Cli::try_parse_from([
            "aexus-code",
            "editor",
            "new",
            "--name",
            "scratch.rs",
            "--content",
            "fn u() {}",
        ])
        .unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    let pos_arg = format!("{}:2:5", sample_rs.display());
    execute_cli_with_runtime(&Cli::try_parse_from(["aexus-code", &pos_arg]).unwrap(), &runtime)
        .await
        .unwrap();
    execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "editor", "close-all"]).unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    let reopened = execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "editor", "reopen"]).unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    assert!(
        reopened["resource"]["path"]
            .as_str()
            .unwrap()
            .ends_with("lib.rs")
    );

    let new_dir = proj_a.join("sub");
    let new_file = new_dir.join("hello.txt");
    let renamed_file = new_dir.join("world.txt");
    execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "editor", "fs", "mkdir", new_dir.to_str().unwrap()])
            .unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    execute_cli_with_runtime(
        &Cli::try_parse_from([
            "aexus-code",
            "editor",
            "fs",
            "create",
            new_file.to_str().unwrap(),
            "--content",
            "hi",
        ])
        .unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    execute_cli_with_runtime(
        &Cli::try_parse_from([
            "aexus-code",
            "editor",
            "fs",
            "rename",
            new_file.to_str().unwrap(),
            renamed_file.to_str().unwrap(),
        ])
        .unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    assert!(renamed_file.exists());
    execute_cli_with_runtime(
        &Cli::try_parse_from([
            "aexus-code",
            "editor",
            "fs",
            "delete",
            renamed_file.to_str().unwrap(),
        ])
        .unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    assert!(!renamed_file.exists());

    // 3. Terminal v2: keys encoder, grid preset, swap, detach
    assert_eq!(
        encode_terminal_keys(&["ctrl+c".into(), "enter".into()]).unwrap(),
        "\x03\r"
    );
    execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "terminal", "grid", "preset", "2x2"]).unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    let g_state = runtime.execute(IpcCommand::TerminalGetGrid).await.unwrap();
    assert_eq!(g_state["rows"], json!(2));
    assert_eq!(g_state["cols"], json!(2));
    execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "terminal", "grid", "swap", "0", "1"]).unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "terminal", "grid", "detach", "0"]).unwrap(),
        &runtime,
    )
    .await
    .unwrap();

    // 4. Host add + key-policy + Diag metrics + Human-readable formatting (NEVER raw pretty JSON!)
    execute_cli_with_runtime(
        &Cli::try_parse_from([
            "aexus-code",
            "host",
            "add",
            "--alias",
            "prod-box",
            "--hostname",
            "10.0.0.5",
            "--user",
            "deploy",
        ])
        .unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    execute_cli_with_runtime(
        &Cli::try_parse_from(["aexus-code", "host", "key-policy", "prod-box", "strict"]).unwrap(),
        &runtime,
    )
    .await
    .unwrap();
    let metrics_cli = Cli::try_parse_from(["aexus-code", "diag", "metrics"]).unwrap();
    let metrics_cmd = build_ipc_command(&metrics_cli.command).unwrap();
    let metrics = execute_cli_with_runtime(&metrics_cli, &runtime)
        .await
        .unwrap();
    assert!(metrics["pid"].as_u64().unwrap_or(0) > 0);

    let human_metrics = format_output(Some(&metrics_cmd), &metrics, false);
    assert!(
        !human_metrics.trim_start().starts_with('{'),
        "human output must NOT dump raw JSON: {human_metrics}"
    );
    let compact_json = format_output(Some(&metrics_cmd), &metrics, true);
    assert!(
        !compact_json.contains('\n'),
        "--json output must be compact single-line JSON"
    );
    assert!(serde_json::from_str::<Value>(&compact_json).is_ok());

    // 5. `dsh_tui` JSON-RPC / ACP framing helpers + `engine doctor` command building
    let acp_req = build_acp_request(7, "session/prompt", json!({"text": "hi"}));
    assert_eq!(acp_req["jsonrpc"], json!("2.0"));
    assert_eq!(acp_req["id"], json!(7));
    assert_eq!(
        extract_acp_text_delta(&json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "hello" }
                }
            }
        })),
        Some("hello")
    );
    assert_eq!(
        extract_acp_text_delta(&json!({"jsonrpc": "2.0", "method": "other/event"})),
        None
    );
    assert!(matches!(
        build_ipc_command(
            &Cli::try_parse_from(["aexus-code", "engine", "doctor"])
                .unwrap()
                .command
        )
        .unwrap(),
        IpcCommand::EngineDoctor { engine: None }
    ));

    let _ = fs::remove_dir_all(&temp_dir);
}
