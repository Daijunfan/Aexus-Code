mod legacy_import_tests;
mod v2_lifecycle_tests;
mod v2_migration_tests;

use std::path::PathBuf;
use std::sync::{Arc, Barrier};
use std::thread;

use aexus_contract::{
    AppLayoutState, CenterViewKind, ContextChip, ContextChipKind, EngineKind, HostId, HostSource,
    HostSpec, HunkId, LayoutEpoch, ModeLayoutMemory, OsKind, PanelId, ResourceId, ReviewNote,
    ReviewNoteId, SessionEvent, SessionEventKind, SessionId, SessionRuntimeMode, SessionState,
    SessionSummary, SurfaceId, ThemeKind, ThinkingEffort, WorkbenchMode, WorkspaceId,
};
use chrono::Utc;
use uuid::Uuid;

use crate::{AexusStore, SCHEMA_VERSION, WorkspaceRecord};

pub(super) struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    pub(super) fn new(label: &str) -> Self {
        let path =
            std::env::temp_dir().join(format!("aexus-store-test-{label}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    pub(super) fn path(&self) -> &std::path::Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

pub(super) fn sample_session(id: &str, title: &str, engine: EngineKind) -> SessionSummary {
    SessionSummary {
        id: SessionId::new(id),
        title: title.into(),
        original_title: Some(title.into()),
        custom_title: None,
        engine,
        model: Some("claude-sonnet-4".into()),
        effort: None,
        host: HostId::local(),
        cwd: "/tmp".into(),
        state: SessionState::Idle,
        pinned: false,
        hidden: false,
        hidden_at_ms: None,
        workspace_id: None,
        source_path: None,
        runtime_mode: Some(SessionRuntimeMode::NativePty),
        pty_terminal_id: None,
        pid: None,
        last_activity_at_ms: None,
        context_used_tokens: 0,
        context_window_tokens: 200_000,
        external_session_id: None,
        updated_at_ms: 1_700_000_000_000,
        context_chips: Vec::new(),
    }
}

#[test]
fn wal_mode_and_concurrent_reads_plus_writes() {
    let tmp = TempDirGuard::new("wal-concurrency");
    let db_path = tmp.path().join("aexus-code.db");

    let store = AexusStore::open(&db_path).expect("open WAL store");
    assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
    assert_eq!(store.journal_mode().unwrap().to_ascii_lowercase(), "wal");
    assert_eq!(store.read_pool_size(), 4);

    // Seed initial key
    store.set_pref("counter", &0u64).unwrap();

    let writer_threads = 4usize;
    let reader_threads = 6usize;
    let barrier = Arc::new(Barrier::new(writer_threads + reader_threads));
    let mut handles = Vec::new();

    for w in 0..writer_threads {
        let s = store.clone();
        let b = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            b.wait();
            for i in 0..25 {
                let key = format!("w{w}.k{i}");
                s.set_pref(&key, &(w * 100 + i)).unwrap();
                let ws = WorkspaceRecord {
                    id: WorkspaceId::new(format!("ws-{w}-{i}")),
                    name: format!("proj-{w}-{i}"),
                    host: HostId::local(),
                    path: format!("/tmp/proj-{w}-{i}"),
                    sort_order: (w * 100 + i) as i64,
                    collapsed: i % 2 == 0,
                    created_at: 1_700_000_000_000 + i as i64,
                    updated_at: 1_700_000_000_000 + i as i64,
                };
                s.upsert_workspace(&ws).unwrap();
            }
        }));
    }

    for _ in 0..reader_threads {
        let s = store.clone();
        let b = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            b.wait();
            for _ in 0..40 {
                let _ = s.list_workspaces().unwrap();
                let _ = s.get_pref::<u64>("counter").unwrap();
                let _ = s.list_prefs_with_prefix("w").unwrap();
            }
        }));
    }

    for h in handles {
        h.join().expect("worker thread panicked");
    }

    let workspaces = store.list_workspaces().unwrap();
    assert_eq!(workspaces.len(), writer_threads * 25);
    assert_eq!(
        store.list_prefs_with_prefix("w").unwrap().len(),
        writer_threads * 25
    );
}

#[test]
fn layout_state_ide_and_ade_independent_persistence() {
    let tmp = TempDirGuard::new("layout-state");
    let db_path = tmp.path().join("layout.db");

    let mut state = AppLayoutState {
        ide: ModeLayoutMemory {
            left_open: true,
            bottom_open: false,
            right_open: true,
            left_width: 300.0,
            bottom_height: 220.0,
            right_width: 480.0,
            right_user_resized: true,
            active_center_view: CenterViewKind::Multibuffer,
            active_tab_uri: Some("file:///Users/dev/app/src/lib.rs".into()),
            focused_panel: Some(PanelId::Right),
        },
        ade: ModeLayoutMemory {
            left_open: false,
            bottom_open: true,
            right_open: true,
            left_width: 240.0,
            bottom_height: 360.0,
            right_width: 520.0,
            right_user_resized: false,
            active_center_view: CenterViewKind::Surface {
                surface_id: SurfaceId::new("surface.terminal-grid"),
            },
            active_tab_uri: None,
            focused_panel: Some(PanelId::Bottom),
        },
        epoch: LayoutEpoch::new(12),
        mode: WorkbenchMode::Ade,
        theme: ThemeKind::Light,
        zoom_level: 1.0,
    };
    state.bump_epoch();

    {
        let store = AexusStore::open(&db_path).unwrap();
        assert!(store.load_layout_state().unwrap().is_none());
        store.save_layout_state(&state).unwrap();
    }

    // Reopen from disk and verify exact roundtrip
    let reopened = AexusStore::open(&db_path).unwrap();
    let loaded = reopened.load_layout_state().unwrap().expect("saved layout");
    assert_eq!(loaded, state);
    assert_eq!(loaded.epoch, LayoutEpoch::new(13));
    assert_eq!(loaded.mode, WorkbenchMode::Ade);
    assert_eq!(loaded.theme, ThemeKind::Light);
    assert_eq!(loaded.ide.active_center_view, CenterViewKind::Multibuffer);
    assert_eq!(
        loaded.ade.active_center_view,
        CenterViewKind::Surface {
            surface_id: SurfaceId::new("surface.terminal-grid")
        }
    );
}

#[test]
fn workspaces_hosts_sessions_and_events_crud() {
    let store = AexusStore::open_in_memory().unwrap();

    // Workspaces
    let ws = WorkspaceRecord {
        id: WorkspaceId::new("ws-1"),
        name: "Aexus-Code".into(),
        host: HostId::local(),
        path: "/Users/dev/Aexus-Code".into(),
        sort_order: 1,
        collapsed: false,
        created_at: 1000,
        updated_at: 1000,
    };
    store.upsert_workspace(&ws).unwrap();
    assert_eq!(store.get_workspace(&ws.id).unwrap(), Some(ws.clone()));
    assert!(store.set_workspace_collapsed(&ws.id, true).unwrap());
    assert!(store.get_workspace(&ws.id).unwrap().unwrap().collapsed);
    assert!(store.delete_workspace(&ws.id).unwrap());
    assert!(store.get_workspace(&ws.id).unwrap().is_none());

    // Cloud Hosts
    let host = HostSpec {
        id: HostId::new("prod-1"),
        alias: "prod-ubuntu".into(),
        name: "Production Ubuntu".into(),
        hostname: "10.0.1.25".into(),
        port: 2222,
        user: Some("ubuntu".into()),
        identity_file: Some("~/.ssh/id_ed25519".into()),
        os: OsKind::Ubuntu,
        default_dir: Some("/srv/app".into()),
        source: HostSource::User,
        proxy_jump: Some("bastion".into()),
    };
    store.upsert_cloud_host(&host).unwrap();
    assert_eq!(store.get_cloud_host(&host.id).unwrap(), Some(host.clone()));
    assert_eq!(
        store.get_cloud_host_by_alias("prod-ubuntu").unwrap(),
        Some(host.clone())
    );
    assert_eq!(store.list_cloud_hosts().unwrap().len(), 1);
    assert!(store.delete_cloud_host(&host.id).unwrap());
    assert!(store.list_cloud_hosts().unwrap().is_empty());

    // Sessions & Events
    let session = SessionSummary {
        id: SessionId::new("sess-1"),
        title: "Refactor Store".into(),
        original_title: Some("Refactor Store".into()),
        custom_title: None,
        engine: EngineKind::Claude,
        model: Some("deepseek-flash".into()),
        effort: Some(ThinkingEffort::Low),
        host: HostId::local(),
        cwd: "/Users/dev/Aexus-Code".into(),
        state: SessionState::Running,
        pinned: true,
        hidden: false,
        hidden_at_ms: None,
        workspace_id: Some(WorkspaceId::new("ws-1")),
        source_path: Some("/Users/dev/.claude/projects/slug/ext-uuid-1.jsonl".into()),
        runtime_mode: Some(SessionRuntimeMode::HeadlessRpc),
        pty_terminal_id: None,
        pid: None,
        last_activity_at_ms: None,
        context_used_tokens: 12_345,
        context_window_tokens: 200_000,
        external_session_id: Some("ext-uuid-1".into()),
        updated_at_ms: 1_700_000_000_500,
        context_chips: vec![ContextChip {
            id: "chip-1".into(),
            label: "store.rs".into(),
            kind: ContextChipKind::File,
            payload: "file:///Users/dev/Aexus-Code/crates/aexus-store/src/store/mod.rs".into(),
        }],
    };
    store.upsert_session(&session).unwrap();
    assert_eq!(
        store.get_session(&session.id).unwrap(),
        Some(session.clone())
    );

    let events = vec![
        SessionEvent {
            seq: 1,
            session_id: session.id.clone(),
            timestamp_ms: 1_700_000_000_501,
            kind: SessionEventKind::UserMessage {
                text: "Build SQLite WAL store".into(),
                chips: vec![],
            },
        },
        SessionEvent {
            seq: 2,
            session_id: session.id.clone(),
            timestamp_ms: 1_700_000_000_502,
            kind: SessionEventKind::AssistantDelta {
                text: "Working on it".into(),
                is_thinking: false,
            },
        },
        SessionEvent {
            seq: 3,
            session_id: session.id.clone(),
            timestamp_ms: 1_700_000_000_503,
            kind: SessionEventKind::UsageUpdate {
                non_cached_input_tokens: 1000,
                cache_read_tokens: 500,
                cache_write_tokens: 0,
                output_tokens: 200,
                total_tokens: 1700,
                context_window_tokens: Some(200_000),
            },
        },
    ];
    store.append_session_events(&events).unwrap();

    let all = store.list_session_events(&session.id, None, None).unwrap();
    assert_eq!(all, events);

    let after_one = store
        .list_session_events(&session.id, Some(1), Some(1))
        .unwrap();
    assert_eq!(after_one.len(), 1);
    assert_eq!(after_one[0].seq, 2);

    // Deleting session cascades to session_events
    assert!(store.delete_session(&session.id).unwrap());
    assert!(
        store
            .list_session_events(&session.id, None, None)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn review_hunks_and_review_notes_crud() {
    let store = AexusStore::open_in_memory().unwrap();
    let res_local = ResourceId::local("/Users/dev/project/src/main.rs");
    let res_remote = ResourceId::remote("dev-box", "/srv/project/src/lib.rs");

    store
        .set_review_hunk(&res_local, &HunkId::new("hunk-1"), true)
        .unwrap();
    store
        .set_review_hunk(&res_local, &HunkId::new("hunk-2"), false)
        .unwrap();
    let hunks = store.list_review_hunks(&res_local).unwrap();
    assert_eq!(hunks.len(), 2);
    assert!(hunks[0].reviewed);
    assert!(!hunks[1].reviewed);

    // Toggle hunk-2 to reviewed
    store
        .set_review_hunk(&res_local, &HunkId::new("hunk-2"), true)
        .unwrap();
    let hunks = store.list_review_hunks(&res_local).unwrap();
    assert!(hunks[1].reviewed);

    let now_ts = Utc::now();
    let note1 = ReviewNote {
        id: ReviewNoteId::new("rn-1"),
        resource: res_local.clone(),
        hunk_id: Some(HunkId::new("hunk-1")),
        line: 42,
        body: "Handle empty input cleanly".into(),
        created_at: now_ts,
    };
    let note2 = ReviewNote {
        id: ReviewNoteId::new("rn-2"),
        resource: res_remote,
        hunk_id: None,
        line: 10,
        body: "Remote file note".into(),
        created_at: now_ts,
    };

    store.upsert_review_note(&note1).unwrap();
    store.upsert_review_note(&note2).unwrap();

    let fetched = store.get_review_note(&note1.id).unwrap().unwrap();
    assert_eq!(fetched.id, note1.id);
    assert_eq!(fetched.resource, res_local);
    assert_eq!(fetched.hunk_id, Some(HunkId::new("hunk-1")));
    assert_eq!(fetched.line, 42);
    assert_eq!(fetched.body, "Handle empty input cleanly");

    // Update note body
    let mut updated = note1.clone();
    updated.body = "Updated review comment".into();
    store.upsert_review_note(&updated).unwrap();
    assert_eq!(
        store.get_review_note(&note1.id).unwrap().unwrap().body,
        "Updated review comment"
    );

    assert_eq!(store.list_review_notes(Some(&res_local)).unwrap().len(), 1);
    assert_eq!(store.list_review_notes(None).unwrap().len(), 2);

    assert!(store.delete_review_note(&note1.id).unwrap());
    assert!(store.get_review_note(&note1.id).unwrap().is_none());
    assert_eq!(store.list_review_notes(None).unwrap().len(), 1);
    assert_eq!(store.clear_review_hunks(&res_local).unwrap(), 2);
    assert!(store.list_review_hunks(&res_local).unwrap().is_empty());
}

#[test]
fn writer_coalesced_batch_transaction_and_error_isolation() {
    use std::time::Instant;

    let tmp = TempDirGuard::new("writer-batch");
    let db_path = tmp.path().join("batch.db");
    let store = AexusStore::open(&db_path).unwrap();

    // Seed one valid session so valid event appends succeed while unknown session_id hits FK error.
    let valid_sid = SessionId::new("sess-batch-ok");
    let session = sample_session("sess-batch-ok", "Batch Session", EngineKind::Claude);
    store.upsert_session(&session).unwrap();

    // Enqueue a burst of 128 async writes + interleaved FK error writes (which must NOT abort valid writes).
    let start = Instant::now();
    for i in 0..64u64 {
        let ev = SessionEvent {
            seq: i,
            session_id: valid_sid.clone(),
            timestamp_ms: 1_700_000_000_000 + i as i64,
            kind: SessionEventKind::AssistantDelta {
                text: format!("chunk-{i}"),
                is_thinking: false,
            },
        };
        store.append_session_events_async(&[ev]).unwrap();
    }

    // Interleave a failing FK violation (non-existent session_id) right in the middle of a burst.
    let bad_event = SessionEvent {
        seq: 1,
        session_id: SessionId::new("nonexistent-fk-session"),
        timestamp_ms: 1_700_000_000_999,
        kind: SessionEventKind::AssistantDelta {
            text: "should-fail-fk".into(),
            is_thinking: false,
        },
    };
    let fk_err = store.append_session_event(&bad_event);
    assert!(
        fk_err.is_err(),
        "expected foreign key violation for nonexistent session_id"
    );

    // Enqueue 64 more async layout/session writes and flush.
    for i in 64..128u64 {
        let ev = SessionEvent {
            seq: i,
            session_id: valid_sid.clone(),
            timestamp_ms: 1_700_000_000_000 + i as i64,
            kind: SessionEventKind::AssistantDelta {
                text: format!("chunk-{i}"),
                is_thinking: false,
            },
        };
        store.append_session_events_async(&[ev]).unwrap();
    }
    store.flush().unwrap();
    let elapsed = start.elapsed();

    // All 128 valid events must be committed and immediately visible to ReadPool readers.
    let stored = store.list_session_events(&valid_sid, None, None).unwrap();
    assert_eq!(stored.len(), 128);
    assert_eq!(stored[0].seq, 0);
    assert_eq!(stored[127].seq, 127);

    // Nonexistent session must have 0 events.
    assert!(
        store
            .list_session_events(&SessionId::new("nonexistent-fk-session"), None, None)
            .unwrap()
            .is_empty()
    );

    eprintln!(
        "[perf] aexus-store coalesced 128 async batches + FK isolation + flush in {:.2}ms",
        elapsed.as_secs_f64() * 1000.0
    );
}

#[test]
fn zombie_running_state_reset_on_reopen_and_corrupt_row_resilience() {
    use rusqlite::Connection;

    let tmp = TempDirGuard::new("zombie-running");
    let db_path = tmp.path().join("zombie.db");

    let running_sid = SessionId::new("sess-crashed-running");
    let idle_sid = SessionId::new("sess-clean-idle");
    let err_sid = SessionId::new("sess-error");

    {
        let store = AexusStore::open(&db_path).unwrap();
        let mut s_run = sample_session("sess-crashed-running", "Crashed Turn", EngineKind::Claude);
        s_run.state = SessionState::Running;
        store.upsert_session(&s_run).unwrap();
        // While live in the same process, Running state is preserved
        assert_eq!(
            store.get_session(&running_sid).unwrap().unwrap().state,
            SessionState::Running
        );

        let s_idle = sample_session("sess-clean-idle", "Clean Idle", EngineKind::Codex);
        store.upsert_session(&s_idle).unwrap();

        let mut s_err = sample_session("sess-error", "Errored", EngineKind::Opencode);
        s_err.state = SessionState::Error;
        store.upsert_session(&s_err).unwrap();
        store.flush().unwrap();
    }

    // Inject malformed effort / context_chips_json / session_event row to verify graceful resilience
    {
        let raw_conn = Connection::open(&db_path).unwrap();
        raw_conn
            .execute(
                "UPDATE sessions SET effort = 'legacy-unknown-tier', context_chips_json = '{bad-json' WHERE id = ?1",
                [idle_sid.as_str()],
            )
            .unwrap();
        raw_conn
            .execute(
                "INSERT INTO session_events (session_id, seq, timestamp_ms, kind_json) VALUES (?1, 1, 100, '{corrupt')",
                [idle_sid.as_str()],
            )
            .unwrap();
        raw_conn
            .execute(
                r#"INSERT INTO session_events (session_id, seq, timestamp_ms, kind_json) VALUES (?1, 2, 101, '{"type":"user_message","text":"kept","chips":[]}')"#,
                [idle_sid.as_str()],
            )
            .unwrap();
    }

    // Reopening from disk normalizes zombie 'running' -> SessionState::Idle while keeping Error intact
    let reopened = AexusStore::open(&db_path).unwrap();
    assert_eq!(
        reopened.get_session(&running_sid).unwrap().unwrap().state,
        SessionState::Idle
    );
    assert_eq!(
        reopened.get_session(&err_sid).unwrap().unwrap().state,
        SessionState::Error
    );

    let idle_loaded = reopened.get_session(&idle_sid).unwrap().unwrap();
    assert_eq!(idle_loaded.effort, None);
    assert!(idle_loaded.context_chips.is_empty());
    assert_eq!(reopened.list_sessions().unwrap().len(), 3);

    let events = reopened.list_session_events(&idle_sid, None, None).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].seq, 2);
}

#[test]
fn zombie_detached_reset_writer_drop_flush_override_sync_and_u64_saturation() {
    let tmp = TempDirGuard::new("detached-and-overflow");
    let db_path = tmp.path().join("detached.db");
    let ws_id = WorkspaceId::new("ws-persist");
    let detached_sid = SessionId::new("sess-crashed-detached");
    let overflow_sid = SessionId::new("sess-u64-saturation");

    {
        let store = AexusStore::open(&db_path).unwrap();
        let mut s_det = sample_session("sess-crashed-detached", "Raw Detached Title", EngineKind::Antigravity);
        s_det.state = SessionState::Detached;
        s_det.pid = Some(42424);
        s_det.last_activity_at_ms = Some(1_700_000_099_000);
        s_det.external_session_id = Some("agy-det-1".into());
        store.upsert_session(&s_det).unwrap();

        // Apply custom_title, pinned, and workspace_id via session_overrides + async upsert without explicit flush()
        store
            .set_session_custom_title(
                &detached_sid,
                EngineKind::Antigravity,
                &HostId::local(),
                Some("agy-det-1"),
                Some("Pinned Detached Custom Title".into()),
            )
            .unwrap();
        store
            .set_session_pinned(&detached_sid, EngineKind::Antigravity, &HostId::local(), true)
            .unwrap();
        store
            .assign_session_workspace(
                &detached_sid,
                EngineKind::Antigravity,
                &HostId::local(),
                Some(&ws_id),
                None,
            )
            .unwrap();
        // Async upsert with stale custom_title = None and transient pid/last_activity_at_ms must NOT clobber overrides
        store.upsert_session_async(&s_det).unwrap();

        let mut s_ovf = sample_session("sess-u64-saturation", "Overflow Guard", EngineKind::Codex);
        s_ovf.context_used_tokens = u64::MAX;
        s_ovf.context_window_tokens = u64::MAX;
        store.upsert_session_async(&s_ovf).unwrap();
        store
            .append_session_events_async(&[SessionEvent {
                seq: u64::MAX,
                session_id: overflow_sid.clone(),
                timestamp_ms: 1_700_000_100_000,
                kind: SessionEventKind::UserMessage {
                    text: "extreme seq".into(),
                    chips: vec![],
                },
            }])
            .unwrap();
        // Intentionally omit `store.flush()`: `StoreWriter::drop` must drain queued async jobs cleanly without deadlock.
    }

    let reopened = AexusStore::open(&db_path).unwrap();
    let det_loaded = reopened.get_session(&detached_sid).unwrap().unwrap();
    assert_eq!(det_loaded.state, SessionState::Idle);
    assert_eq!(det_loaded.pid, None);
    assert_eq!(det_loaded.last_activity_at_ms, None);
    assert_eq!(
        det_loaded.custom_title.as_deref(),
        Some("Pinned Detached Custom Title")
    );
    assert_eq!(det_loaded.effective_title(), "Pinned Detached Custom Title");
    assert!(det_loaded.pinned);
    assert_eq!(det_loaded.workspace_id, Some(ws_id.clone()));

    let ov = reopened.get_session_override(&detached_sid).unwrap().unwrap();
    assert_eq!(
        ov.custom_title.as_deref(),
        Some("Pinned Detached Custom Title")
    );
    assert!(ov.pinned);
    assert_eq!(ov.workspace_id, Some(ws_id));

    let ovf_loaded = reopened.get_session(&overflow_sid).unwrap().unwrap();
    assert_eq!(ovf_loaded.context_used_tokens, i64::MAX as u64);
    assert_eq!(ovf_loaded.context_window_tokens, i64::MAX as u64);
    let ovf_events = reopened
        .list_session_events(&overflow_sid, None, None)
        .unwrap();
    assert_eq!(ovf_events.len(), 1);
    assert_eq!(ovf_events[0].seq, i64::MAX as u64);
}
