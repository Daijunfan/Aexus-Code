use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use aexus_contract::{
    ContextChip, ContextChipKind, EngineKind, HostId, SessionEventKind, SessionOverrideRecord,
    SessionRuntimeMode, SessionState, ThinkingEffort, WorkspaceId,
};
use anyhow::Result;
use tokio::sync::{Mutex, mpsc};

use super::{CreateSessionParams, SessionListFilter, SessionManager};
use crate::adapters::{AdapterEvent, EngineRuntime, TurnCommand, TurnHandle, TurnRequest};
use crate::discovery::EngineProbeCache;
use crate::discovery::local::{
    DiscoveredSession, discovered_session_id, discovered_session_id_for_host,
};

struct FakeRuntime {
    starts: Arc<AtomicUsize>,
    native_steer: bool,
    steers_received: Arc<Mutex<Vec<String>>>,
    resumed_ext_ids: Arc<Mutex<Vec<Option<String>>>>,
    hold_turn: bool,
}

impl EngineRuntime for FakeRuntime {
    fn start_turn(
        &self,
        req: TurnRequest,
        event_tx: mpsc::UnboundedSender<AdapterEvent>,
    ) -> Pin<Box<dyn Future<Output = Result<TurnHandle>> + Send + '_>> {
        let starts = Arc::clone(&self.starts);
        let native_steer = self.native_steer;
        let steers_received = Arc::clone(&self.steers_received);
        let resumed_ext_ids = Arc::clone(&self.resumed_ext_ids);
        let hold_turn = self.hold_turn;

        Box::pin(async move {
            starts.fetch_add(1, Ordering::SeqCst);
            resumed_ext_ids.lock().await.push(req.external_session_id.clone());
            let ext_id = req
                .external_session_id
                .clone()
                .unwrap_or_else(|| "ext-session-42".to_owned());
            let _ = event_tx.send(AdapterEvent::ExternalSessionId(ext_id));

            let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<TurnCommand>();
            let handle = TurnHandle::new(native_steer, cmd_tx);

            tokio::spawn(async move {
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                    text: format!("# Reply\n\nEcho: {}", req.prompt),
                    is_thinking: false,
                }));
                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::UsageUpdate {
                    non_cached_input_tokens: 100,
                    cache_read_tokens: 400,
                    cache_write_tokens: 0,
                    output_tokens: 50,
                    total_tokens: 550,
                    context_window_tokens: Some(128_000),
                }));

                if hold_turn {
                    loop {
                        tokio::select! {
                            Some(cmd) = cmd_rx.recv() => match cmd {
                                TurnCommand::Steer(s) => {
                                    steers_received.lock().await.push(s.clone());
                                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                                        text: format!("\n\nSteered: {s}"),
                                        is_thinking: false,
                                    }));
                                }
                                TurnCommand::Interrupt | TurnCommand::Kill => {
                                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                                        text: "interrupted".to_owned(),
                                        stop_reason: Some("interrupted".to_owned()),
                                    }));
                                    break;
                                }
                            },
                            _ = tokio::time::sleep(Duration::from_millis(120)) => {
                                let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                                    text: format!("Echo: {}", req.prompt),
                                    stop_reason: Some("end_turn".to_owned()),
                                }));
                                break;
                            }
                        }
                    }
                } else {
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                        text: format!("Echo: {}", req.prompt),
                        stop_reason: Some("end_turn".to_owned()),
                    }));
                }
            });
            Ok(handle)
        })
    }
}

fn mk_params(
    engine: EngineKind,
    model: Option<&str>,
    effort: Option<ThinkingEffort>,
) -> CreateSessionParams {
    CreateSessionParams {
        engine,
        model: model.map(ToOwned::to_owned),
        effort,
        host: HostId::local(),
        cwd: "/tmp".to_owned(),
        title: None,
    }
}

#[tokio::test]
async fn overrides_survive_rediscovery_and_support_rename_reset_hide_restore_workspace_mode() {
    let mgr = SessionManager::new();
    let ws_a = WorkspaceId::new("ws-alpha");
    let ws_b = WorkspaceId::new("ws-beta");
    let sid = discovered_session_id(EngineKind::Claude, "ext-ov-1");

    mgr.hydrate_overrides(vec![SessionOverrideRecord {
        session_id: sid.clone(),
        engine: EngineKind::Claude,
        host: HostId::local(),
        external_session_id: Some("ext-ov-1".to_owned()),
        custom_title: Some("My Custom Name".to_owned()),
        pinned: true,
        hidden: false,
        hidden_at_ms: None,
        workspace_id: Some(ws_a.clone()),
        group_id: None,
        sort_order: None,
        updated_at_ms: 5000,
    }])
    .await;

    let disc = vec![DiscoveredSession {
        engine: EngineKind::Claude,
        external_session_id: "ext-ov-1".to_owned(),
        title: "Original Disk Title".to_owned(),
        cwd: "/tmp/proj".to_owned(),
        created_at_ms: 1000,
        updated_at_ms: 2000,
        source_path: Some(PathBuf::from("/tmp/fake.jsonl")),
    }];
    mgr.merge_discovered_sessions(disc.clone()).await;

    let s = mgr.get(&sid).await.unwrap();
    assert_eq!(s.title, "My Custom Name");
    assert_eq!(s.custom_title.as_deref(), Some("My Custom Name"));
    assert_eq!(s.original_title.as_deref(), Some("Original Disk Title"));
    assert!(s.pinned);
    assert_eq!(s.workspace_id, Some(ws_a.clone()));

    let mut disc2 = disc;
    disc2[0].title = "Updated Disk Title".to_owned();
    disc2[0].updated_at_ms = 9000;
    mgr.merge_discovered_sessions(disc2).await;
    let s2 = mgr.get(&sid).await.unwrap();
    assert_eq!(s2.title, "My Custom Name");
    assert_eq!(s2.original_title.as_deref(), Some("Updated Disk Title"));

    let reset = mgr.rename_session(&sid, String::new(), true).await.unwrap();
    assert_eq!(reset.title, "Updated Disk Title");
    assert!(reset.custom_title.is_none());

    mgr.set_active_ui_session(Some(sid.clone()));
    let hidden = mgr.hide_session(&sid, Some(ws_b.clone())).await.unwrap();
    assert!(hidden.hidden && hidden.hidden_at_ms.is_some());
    assert_eq!(hidden.workspace_id, Some(ws_b.clone()));
    assert!(mgr.active_ui_session().is_none());

    assert!(mgr.list(None, None).await.is_empty());
    assert_eq!(
        mgr.list_sessions(SessionListFilter {
            hidden_only: true,
            workspace_id: Some(&ws_b),
            ..Default::default()
        })
        .await
        .len(),
        1
    );
    assert_eq!(
        mgr.list_filtered(SessionListFilter {
            include_hidden: true,
            ..Default::default()
        })
        .await
        .len(),
        1
    );

    let restored = mgr.restore_all_hidden(Some(&ws_b)).await;
    assert_eq!(restored.len(), 1);
    assert!(!mgr.get(&sid).await.unwrap().hidden);

    let assigned = mgr.assign_workspace(&sid, Some(ws_a.clone())).await.unwrap();
    assert_eq!(assigned.workspace_id, Some(ws_a));
    let mode_sw = mgr
        .set_mode(&sid, SessionRuntimeMode::HeadlessRpc)
        .await
        .unwrap();
    assert_eq!(mode_sw.runtime_mode, Some(SessionRuntimeMode::HeadlessRpc));
}

#[tokio::test]
async fn manager_merges_discovered_sessions_and_loads_history_lazily() {
    let dir = std::env::temp_dir().join(format!("aexus-mgr-disc-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let jsonl = dir.join("claude-lazy.jsonl");
    let lines = [
        r#"{"type":"user","uuid":"u1","sessionId":"ext-lazy-1","cwd":"/tmp/proj","timestamp":"2026-05-05T10:00:00Z","message":{"content":"Explain Rust lifetimes"}}"#,
        r##"{"type":"assistant","uuid":"a1","sessionId":"ext-lazy-1","timestamp":"2026-05-05T10:00:05Z","message":{"content":"# Lifetimes\n\nLifetimes ensure references remain valid."}}"##,
    ]
    .join("\n");
    std::fs::write(&jsonl, lines).unwrap();

    let mgr = SessionManager::new();
    let discovered = vec![DiscoveredSession {
        engine: EngineKind::Claude,
        external_session_id: "ext-lazy-1".to_owned(),
        title: "Rust Lifetimes".to_owned(),
        cwd: "/tmp/proj".to_owned(),
        created_at_ms: 1_777_975_200_000,
        updated_at_ms: 1_777_975_205_000,
        source_path: Some(jsonl),
    }];

    assert_eq!(mgr.merge_discovered_sessions(discovered.clone()).await, 1);
    let sid = discovered_session_id(EngineKind::Claude, "ext-lazy-1");
    assert!(mgr.is_external_discovered(&sid));

    mgr.pin(&sid, true).await.unwrap();
    mgr.merge_discovered_sessions(discovered).await;
    let summary = mgr.get(&sid).await.unwrap();
    assert!(summary.pinned);
    assert_eq!(summary.external_session_id.as_deref(), Some("ext-lazy-1"));

    let events = mgr.ensure_history_loaded(&sid).await.unwrap();
    assert_eq!(events.len(), 2);
    assert!(matches!(
        &events[0].kind,
        SessionEventKind::UserMessage { text, .. } if text == "Explain Rust lifetimes"
    ));
    assert!(matches!(
        &events[1].kind,
        SessionEventKind::AssistantDone { text, .. } if text.contains("Lifetimes ensure")
    ));
    assert_eq!(mgr.ensure_history_loaded(&sid).await.unwrap().len(), 2);
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn remote_discovered_sessions_isolate_by_host_persist_cache_and_respect_tombstone() {
    let mgr = SessionManager::new();
    let host_a = HostId::new("ubuntu-target1");
    let host_b = HostId::new("BUPT-Windows");

    let mk = |title: &str, cwd: &str, src: &str| DiscoveredSession {
        engine: EngineKind::Claude,
        external_session_id: "same-uuid-1".to_owned(),
        title: title.to_owned(),
        cwd: cwd.to_owned(),
        created_at_ms: 1000,
        updated_at_ms: 2000,
        source_path: Some(PathBuf::from(src)),
    };
    mgr.merge_discovered_sessions(vec![mk("Local", "/home/lab", "/tmp/local.jsonl")])
        .await;
    mgr.merge_discovered_sessions_for_host(
        host_a.clone(),
        vec![mk("Ubuntu", "/home/lab", "/home/lab/.claude/same-uuid-1.jsonl")],
    )
    .await;
    mgr.merge_discovered_sessions_for_host(
        host_b.clone(),
        vec![mk("Win", r"C:\Users\djf\lab", r"C:\Users\djf\.claude\same-uuid-1.jsonl")],
    )
    .await;

    let list = mgr.list(None, None).await;
    assert_eq!(list.len(), 3);
    let cache = mgr.snapshot_remote_discovered_cache().await;
    assert_eq!(cache.len(), 2);
    let mgr2 = SessionManager::new();
    let restored = tokio::task::spawn_blocking(move || {
        let n = mgr2.hydrate_remote_discovered_cache_sync(cache);
        (mgr2, n)
    })
    .await
    .unwrap();
    assert_eq!(restored.1, 2);
    assert_eq!(restored.0.list(None, None).await.len(), 2);

    let sid_a = discovered_session_id_for_host(&host_a, EngineKind::Claude, "same-uuid-1");
    mgr.delete(&sid_a).await.unwrap();
    mgr.merge_discovered_sessions_for_host(
        host_a.clone(),
        vec![mk("Ubuntu Resurrect", "/home/lab", "/home/lab/.claude/same-uuid-1.jsonl")],
    )
    .await;
    let after = mgr.list(None, None).await;
    assert_eq!(after.len(), 2);
    assert!(!after.iter().any(|s| s.host == host_a));
    assert!(after.iter().any(|s| s.host == host_b));
}

#[tokio::test]
async fn context_drop_attaches_chip_and_never_auto_sends() {
    let starts = Arc::new(AtomicUsize::new(0));
    let runtime = Arc::new(FakeRuntime {
        starts: Arc::clone(&starts),
        native_steer: false,
        steers_received: Arc::new(Mutex::new(vec![])),
        resumed_ext_ids: Arc::new(Mutex::new(vec![])),
        hold_turn: false,
    });
    let mgr = SessionManager::with_runtime(runtime, Arc::new(EngineProbeCache::new()));
    let sess = mgr
        .create(mk_params(EngineKind::Claude, Some("deepseek-flash"), Some(ThinkingEffort::Low)))
        .await;

    let updated = mgr
        .attach_context_chip(
            &sess.id,
            ContextChip {
                id: "chip-1".to_owned(),
                label: "main.rs:1-10".to_owned(),
                kind: ContextChipKind::Selection,
                payload: "fn main() {}".to_owned(),
            },
        )
        .await
        .unwrap();
    assert_eq!(updated.context_chips.len(), 1);
    assert_eq!(updated.state, SessionState::Idle);
    assert_eq!(starts.load(Ordering::SeqCst), 0);
    assert!(mgr.history(&sess.id, None, None).await.unwrap().is_empty());
}

#[tokio::test]
async fn detach_ui_never_kills_a_running_turn() {
    let runtime = Arc::new(FakeRuntime {
        starts: Arc::new(AtomicUsize::new(0)),
        native_steer: false,
        steers_received: Arc::new(Mutex::new(vec![])),
        resumed_ext_ids: Arc::new(Mutex::new(vec![])),
        hold_turn: true,
    });
    let mgr = SessionManager::with_runtime(runtime, Arc::new(EngineProbeCache::new()));
    let sess = mgr
        .create(mk_params(EngineKind::Antigravity, Some("gemini-4-carbon"), Some(ThinkingEffort::XHigh)))
        .await;
    assert_eq!(sess.effort, Some(ThinkingEffort::High));

    mgr.send(&sess.id, "long task".to_owned(), vec![]).await.unwrap();
    assert_eq!(mgr.detach_ui(&sess.id).await.unwrap().state, SessionState::Running);

    tokio::time::sleep(Duration::from_millis(200)).await;
    let final_sess = mgr.get(&sess.id).await.unwrap();
    assert_eq!(final_sess.state, SessionState::Detached);
    assert_eq!(final_sess.context_used_tokens, 550);
}

#[tokio::test]
async fn two_phase_steer_and_native_pi_steer_with_chips() {
    let starts = Arc::new(AtomicUsize::new(0));
    let resumed = Arc::new(Mutex::new(vec![]));
    let mgr = SessionManager::with_runtime(
        Arc::new(FakeRuntime {
            starts: Arc::clone(&starts),
            native_steer: false,
            steers_received: Arc::new(Mutex::new(vec![])),
            resumed_ext_ids: Arc::clone(&resumed),
            hold_turn: true,
        }),
        Arc::new(EngineProbeCache::new()),
    );
    let sess = mgr
        .create(mk_params(EngineKind::Claude, Some("deepseek-flash"), Some(ThinkingEffort::Low)))
        .await;
    mgr.send(&sess.id, "initial".to_owned(), vec![]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    mgr.steer(&sess.id, "pivot now".to_owned()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(starts.load(Ordering::SeqCst), 2);
    assert_eq!(resumed.lock().await.clone(), vec![None, Some("ext-session-42".to_owned())]);

    let pi_starts = Arc::new(AtomicUsize::new(0));
    let pi_steers = Arc::new(Mutex::new(vec![]));
    let pi_mgr = SessionManager::with_runtime(
        Arc::new(FakeRuntime {
            starts: Arc::clone(&pi_starts),
            native_steer: true,
            steers_received: Arc::clone(&pi_steers),
            resumed_ext_ids: Arc::new(Mutex::new(vec![])),
            hold_turn: true,
        }),
        Arc::new(EngineProbeCache::new()),
    );
    let pi_sess = pi_mgr.create(mk_params(EngineKind::Pi, None, None)).await;
    pi_mgr.send(&pi_sess.id, "start".to_owned(), vec![]).await.unwrap();
    pi_mgr
        .attach_context_chip(
            &pi_sess.id,
            ContextChip {
                id: "c1".to_owned(),
                kind: ContextChipKind::Selection,
                label: "lib.rs:10-20".to_owned(),
                payload: "fn answer() -> u32 { 42 }".to_owned(),
            },
        )
        .await
        .unwrap();
    let steered = pi_mgr.steer(&pi_sess.id, "refactor".to_owned()).await.unwrap();
    assert!(steered.context_chips.is_empty());
    tokio::time::sleep(Duration::from_millis(30)).await;
    assert_eq!(pi_starts.load(Ordering::SeqCst), 1);
    let s = pi_steers.lock().await.clone();
    assert!(s[0].contains("lib.rs:10-20") && s[0].contains("refactor"));
}

#[tokio::test]
async fn interrupt_on_killed_process_error_ends_idle_with_zero_error_events() {
    struct KilledRuntime;
    impl EngineRuntime for KilledRuntime {
        fn start_turn(
            &self,
            _req: TurnRequest,
            event_tx: mpsc::UnboundedSender<AdapterEvent>,
        ) -> Pin<Box<dyn Future<Output = Result<TurnHandle>> + Send + '_>> {
            Box::pin(async move {
                let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel();
                tokio::spawn(async move {
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                        text: "working".to_owned(),
                        is_thinking: false,
                    }));
                    if let Some(TurnCommand::Interrupt | TurnCommand::Kill) = cmd_rx.recv().await {
                        let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::Error {
                            message: "process exited with signal 15 (SIGTERM)".to_owned(),
                        }));
                    }
                });
                Ok(TurnHandle::new(false, cmd_tx))
            })
        }
    }
    let mgr = SessionManager::with_runtime(Arc::new(KilledRuntime), Arc::new(EngineProbeCache::new()));
    let sess = mgr.create(mk_params(EngineKind::Claude, Some("deepseek-flash"), None)).await;
    mgr.send(&sess.id, "essay".to_owned(), vec![]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    mgr.interrupt(&sess.id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(mgr.get(&sess.id).await.unwrap().state, SessionState::Idle);
    let events = mgr.history(&sess.id, None, None).await.unwrap();
    assert!(!events.iter().any(|e| matches!(&e.kind, SessionEventKind::Error { .. })));
    assert!(events.iter().any(|e| matches!(
        &e.kind,
        SessionEventKind::AssistantDone { stop_reason: Some(r), .. } if r == "interrupted"
    )));
}

#[tokio::test]
async fn batches_deltas_preserving_tool_order_and_tombstone_preloads_history() {
    struct RapidRuntime;
    impl EngineRuntime for RapidRuntime {
        fn start_turn(
            &self,
            _req: TurnRequest,
            event_tx: mpsc::UnboundedSender<AdapterEvent>,
        ) -> Pin<Box<dyn Future<Output = Result<TurnHandle>> + Send + '_>> {
            Box::pin(async move {
                let (cmd_tx, _cmd_rx) = mpsc::unbounded_channel();
                tokio::spawn(async move {
                    for i in 0..50 {
                        let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                            text: format!("t{i} "),
                            is_thinking: false,
                        }));
                    }
                    tokio::time::sleep(Duration::from_millis(22)).await;
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::ToolCall {
                        call_id: "c1".to_owned(),
                        name: "bash".to_owned(),
                        input: serde_json::Value::Null,
                    }));
                    for i in 50..100 {
                        let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                            text: format!("t{i} "),
                            is_thinking: false,
                        }));
                    }
                    let _ = event_tx.send(AdapterEvent::Session(SessionEventKind::AssistantDone {
                        text: "done".to_owned(),
                        stop_reason: Some("end_turn".to_owned()),
                    }));
                });
                Ok(TurnHandle::new(false, cmd_tx))
            })
        }
    }
    let mgr = SessionManager::with_runtime(Arc::new(RapidRuntime), Arc::new(EngineProbeCache::new()));
    let sess = mgr.create(mk_params(EngineKind::Claude, Some("deepseek-flash"), None)).await;
    mgr.send(&sess.id, "stream".to_owned(), vec![]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(60)).await;
    let events = mgr.history(&sess.id, None, None).await.unwrap();
    let deltas: Vec<_> = events.iter().filter(|e| matches!(e.kind, SessionEventKind::AssistantDelta { .. })).collect();
    assert!(deltas.len() <= 6);
    assert!(mgr.get(&sess.id).await.unwrap().context_used_tokens > 0);

    let mgr2 = SessionManager::with_runtime(
        Arc::new(FakeRuntime {
            starts: Arc::new(AtomicUsize::new(0)),
            native_steer: false,
            steers_received: Arc::new(Mutex::new(vec![])),
            resumed_ext_ids: Arc::new(Mutex::new(vec![])),
            hold_turn: false,
        }),
        Arc::new(EngineProbeCache::new()),
    );
    let agy = mgr2.create(mk_params(EngineKind::Antigravity, Some("Hydrogen Medium"), None)).await;
    assert_eq!(agy.model.as_deref(), Some("gemini-4-hydrogen"));
    assert_eq!(agy.effort, Some(ThinkingEffort::Medium));
    let cl = mgr2.create(mk_params(EngineKind::Claude, Some("claude-sonnet-4-6"), Some(ThinkingEffort::High))).await;
    let sw = mgr2.set_model(&cl.id, "Deepseek Flash low".to_owned(), None).await.unwrap();
    assert_eq!(sw.model.as_deref(), Some("deepseek-flash"));
    assert_eq!(sw.effort, Some(ThinkingEffort::Low));
    mgr2.send(&cl.id, "bind".to_owned(), vec![]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    let bound = mgr2.get(&cl.id).await.unwrap();
    mgr2.delete(&cl.id).await.unwrap();
    assert_eq!(mgr2.hydrate_persisted(vec![bound], HashMap::new()).await, 0);

    let dir = std::env::temp_dir().join(format!("aexus-prehist-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let jsonl = dir.join("prehist.jsonl");
    std::fs::write(
        &jsonl,
        "{\"type\":\"user\",\"uuid\":\"u1\",\"sessionId\":\"ext-ord\",\"cwd\":\"/tmp\",\"timestamp\":\"2026-05-05T10:00:00Z\",\"message\":{\"content\":\"Old Q\"}}\n{\"type\":\"assistant\",\"uuid\":\"a1\",\"sessionId\":\"ext-ord\",\"timestamp\":\"2026-05-05T10:00:02Z\",\"message\":{\"content\":\"Old A\"}}\n",
    )
    .unwrap();
    let ext_sid = discovered_session_id(EngineKind::Claude, "ext-ord");
    mgr2.merge_discovered_sessions(vec![DiscoveredSession {
        engine: EngineKind::Claude,
        external_session_id: "ext-ord".to_owned(),
        title: "Order".to_owned(),
        cwd: "/tmp".to_owned(),
        created_at_ms: 1,
        updated_at_ms: 2,
        source_path: Some(jsonl),
    }])
    .await;
    mgr2.send(&ext_sid, "Follow-up".to_owned(), vec![]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    let evs = mgr2.history(&ext_sid, None, None).await.unwrap();
    assert!(matches!(&evs[0].kind, SessionEventKind::UserMessage { text, .. } if text == "Old Q"));
    assert!(matches!(&evs[2].kind, SessionEventKind::UserMessage { text, .. } if text == "Follow-up"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn reported_title_override_precedence_and_bind_dedup() {
    let mgr = SessionManager::with_runtime(
        Arc::new(FakeRuntime {
            starts: Arc::new(AtomicUsize::new(0)),
            native_steer: false,
            steers_received: Arc::new(Mutex::new(vec![])),
            resumed_ext_ids: Arc::new(Mutex::new(vec![])),
            hold_turn: false,
        }),
        Arc::new(EngineProbeCache::new()),
    );

    let s1 = mgr.create(CreateSessionParams {
        engine: EngineKind::Cline,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: "/tmp/proj/".to_owned(),
        title: None,
    }).await;
    assert_eq!(s1.title, "Cline Session");

    // CWD filter handles trailing slashes & macOS /private/tmp aliases
    let filtered = mgr.list_filtered(SessionListFilter {
        cwd: Some("/private/tmp/proj"),
        ..Default::default()
    }).await;
    assert_eq!(filtered.len(), 1);

    // update_reported_title updates title & original_title without setting custom_title
    let updated = mgr
        .update_reported_title(&s1.id, "Fix WebView Bridge Race".to_owned())
        .await
        .unwrap()
        .expect("reported title must update");
    assert_eq!(updated.title, "Fix WebView Bridge Race");
    assert_eq!(updated.original_title.as_deref(), Some("Fix WebView Bridge Race"));
    assert_eq!(updated.custom_title, None);
    assert!(mgr.get_override(&s1.id).is_none());

    // Unchanged or generic placeholder reported titles are no-ops
    assert!(mgr.update_reported_title(&s1.id, "Fix WebView Bridge Race".to_owned()).await.unwrap().is_none());
    assert!(mgr.update_reported_title(&s1.id, "Cline Session".to_owned()).await.unwrap().is_none());

    // User custom_title takes precedence over reported titles; reset restores latest reported title
    mgr.rename(&s1.id, "Pinned Custom Name".to_owned()).await.unwrap();
    assert!(mgr.update_reported_title(&s1.id, "Newer Engine Title".to_owned()).await.unwrap().is_none());
    let after_custom = mgr.get(&s1.id).await.unwrap();
    assert_eq!(after_custom.title, "Pinned Custom Name");
    assert_eq!(after_custom.original_title.as_deref(), Some("Newer Engine Title"));
    let reset = mgr.rename_session(&s1.id, String::new(), true).await.unwrap();
    assert_eq!(reset.title, "Newer Engine Title");
    assert_eq!(reset.custom_title, None);

    // Pre-discovered ext:<engine>:<id> merges cleanly into live session on bind_external_id
    let ext_id = "cline-task-777";
    let det_id = discovered_session_id(EngineKind::Cline, ext_id);
    mgr.merge_discovered_sessions(vec![DiscoveredSession {
        engine: EngineKind::Cline,
        external_session_id: ext_id.to_owned(),
        title: "Discovered Cline Task".to_owned(),
        cwd: "/tmp/proj".to_owned(),
        created_at_ms: 100,
        updated_at_ms: 200,
        source_path: Some(PathBuf::from("/tmp/cline-task-777/ui_messages.json")),
    }]).await;
    mgr.pin(&det_id, true).await.unwrap();
    mgr.bind_external_id(&s1.id, ext_id.to_owned()).await.unwrap();
    assert!(mgr.get(&det_id).await.is_none(), "duplicate ext:... row must be removed");
    let merged_live = mgr.get(&s1.id).await.unwrap();
    assert!(merged_live.pinned);
    assert_eq!(merged_live.external_session_id.as_deref(), Some(ext_id));

    // Override unpin works even when session updated_at_ms is newer than override updated_at_ms
    mgr.hydrate_overrides(vec![SessionOverrideRecord {
        session_id: s1.id.clone(),
        engine: EngineKind::Cline,
        host: HostId::local(),
        external_session_id: Some(ext_id.to_owned()),
        custom_title: None,
        pinned: false,
        hidden: false,
        hidden_at_ms: None,
        workspace_id: None,
        group_id: None,
        sort_order: None,
        updated_at_ms: 1,
    }]).await;
    assert!(!mgr.get(&s1.id).await.unwrap().pinned);

    // CurrentThread hydrate_remote_discovered_cache_sync never panics even while sessions mutex is held
    let held = mgr.sessions.lock().await;
    let queued = mgr.hydrate_remote_discovered_cache_sync(vec![super::CachedRemoteDiscoveredSession {
        host: HostId::new("gpu-box"),
        session: DiscoveredSession {
            engine: EngineKind::Codex,
            external_session_id: "rem-codex-1".to_owned(),
            title: "Remote Codex".to_owned(),
            cwd: "/home/dev/repo".to_owned(),
            created_at_ms: 10,
            updated_at_ms: 20,
            source_path: None,
        },
    }]);
    assert_eq!(queued, 1);
    drop(held);
    tokio::task::yield_now().await;
    let rem_id = discovered_session_id_for_host(&HostId::new("gpu-box"), EngineKind::Codex, "rem-codex-1");
    assert!(mgr.get(&rem_id).await.is_some());
}
