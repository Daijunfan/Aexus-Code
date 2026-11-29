use std::path::PathBuf;
use std::sync::{Arc, Barrier};
use std::thread;

use aexus_contract::{
    AppLayoutState, CenterViewKind, ContextChip, ContextChipKind, EngineKind, HostId, HostSource,
    HostSpec, HunkId, LayoutEpoch, ModeLayoutMemory, OsKind, PanelId, ResourceId, ReviewNote,
    ReviewNoteId, SessionEvent, SessionEventKind, SessionId, SessionState, SessionSummary,
    SurfaceId, ThemeKind, ThinkingEffort, WorkbenchMode, WorkspaceId,
};
use chrono::Utc;
use rusqlite::Connection;
use uuid::Uuid;

use crate::{AexusStore, LEGACY_IMPORT_DONE_KEY, SCHEMA_VERSION, WorkspaceRecord};

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("aexus-store-test-{label}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn path(&self) -> &std::path::Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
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
    assert_eq!(store.list_prefs_with_prefix("w").unwrap().len(), writer_threads * 25);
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
        engine: EngineKind::Claude,
        model: Some("deepseek-flash".into()),
        effort: Some(ThinkingEffort::Low),
        host: HostId::local(),
        cwd: "/Users/dev/Aexus-Code".into(),
        state: SessionState::Running,
        pinned: true,
        context_used_tokens: 12_345,
        context_window_tokens: 200_000,
        external_session_id: Some("ext-uuid-1".into()),
        updated_at_ms: 1_700_000_000_500,
        context_chips: vec![ContextChip {
            id: "chip-1".into(),
            label: "store.rs".into(),
            kind: ContextChipKind::File,
            payload: "file:///Users/dev/Aexus-Code/crates/aexus-store/src/store.rs".into(),
        }],
    };
    store.upsert_session(&session).unwrap();
    assert_eq!(store.get_session(&session.id).unwrap(), Some(session.clone()));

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

    let after_one = store.list_session_events(&session.id, Some(1), Some(1)).unwrap();
    assert_eq!(after_one.len(), 1);
    assert_eq!(after_one[0].seq, 2);

    // Deleting session cascades to session_events
    assert!(store.delete_session(&session.id).unwrap());
    assert!(store.list_session_events(&session.id, None, None).unwrap().is_empty());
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
        resource: res_remote.clone(),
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
fn legacy_importer_handles_missing_dir_gracefully() {
    let tmp = TempDirGuard::new("legacy-missing");
    let nonexistent = tmp.path().join("does-not-exist");

    let store = AexusStore::open_in_memory().unwrap();
    let report = store.import_legacy_from_dir_if_needed(&nonexistent).unwrap();
    assert!(!report.already_done);
    assert_eq!(report.hosts_imported, 0);
    assert_eq!(report.workspaces_imported, 0);
    assert_eq!(report.prefs_imported, 0);

    // Second run is an idempotent no-op
    let second = store.import_legacy_from_dir_if_needed(&nonexistent).unwrap();
    assert!(second.already_done);
}

#[test]
fn legacy_importer_imports_hosts_and_allowlisted_vscdb_only() {
    let tmp = TempDirGuard::new("legacy-full");
    let legacy_dir = tmp.path().join("Aexus Code");
    let global_storage = legacy_dir.join("User").join("globalStorage");
    std::fs::create_dir_all(&global_storage).unwrap();

    // 1. Write legacy cloud-hosts.json
    let hosts_json = r#"[
        {
            "id": "host-ubuntu-1",
            "name": "GPU Worker",
            "alias": "gpu-worker",
            "hostName": "192.168.10.42",
            "user": "ubuntu",
            "port": 2222,
            "os": "ubuntu",
            "identityFile": "~/.ssh/gpu_key",
            "proxyJump": "bastion",
            "defaultDirectory": "/workspace",
            "source": "user"
        },
        {
            "alias": "mac-mini",
            "hostName": "mac-mini.local",
            "os": "macos"
        }
    ]"#;
    std::fs::write(legacy_dir.join("cloud-hosts.json"), hosts_json).unwrap();

    // 2. Write legacy state.vscdb with both allowed keys and forbidden orchestration keys
    let vscdb_path = global_storage.join("state.vscdb");
    let vscdb = Connection::open(&vscdb_path).unwrap();
    vscdb
        .execute_batch(
            "CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);",
        )
        .unwrap();

    let allowed_rows = [
        (
            "aexus.ade.projects",
            r#"["file:///Users/dev/repo-a", "aexus-ssh://gpu-worker/workspace/repo-b"]"#,
        ),
        ("aexus.ideSessions.customTitles", r#"{"s1":"Custom Title"}"#),
        ("aexus.ideSessions.engineOrder", r#"{"__default":["claude","antigravity"]}"#),
        ("aexus.ideSessions.sessionOrder", r#"{"__default":["s1"]}"#),
        ("aexus.terminal.gridLayouts", r#"[{"rows":2,"cols":2}]"#),
        ("aexus.themeToggle.lastDarkTheme", "Aexus Dark"),
        ("aexus.themeToggle.lastLightTheme", "Aexus Light"),
    ];
    let forbidden_rows = [
        ("aexus.ade.agents", r#"[{"id":"agent-1"}]"#),
        ("aexus.ade.missions.index.v2", r#"{"missions":[]}"#),
        ("aexus.ade.secretary", r#"{"enabled":true}"#),
        ("aexus.ade.selectedProjectPageId", r#""whiteboard-1""#),
        ("aexus.ade.contextUsageByAgent.v1", r#"{}"#),
        ("aexus.ade.dailyBilling.v1", r#"{"usd":99}"#),
        ("aexus.ade.sessionBilling.v1", r#"{}"#),
        ("aexus.ade.treeState", r#"{}"#),
    ];

    for (k, v) in allowed_rows.iter().chain(forbidden_rows.iter()) {
        vscdb
            .execute("INSERT INTO ItemTable (key, value) VALUES (?1, ?2)", [k, v])
            .unwrap();
    }
    drop(vscdb);

    // 3. Run importer
    let store = AexusStore::open_in_memory().unwrap();
    let report = store.import_legacy_from_dir_if_needed(&legacy_dir).unwrap();
    assert!(!report.already_done);
    assert_eq!(report.hosts_imported, 2);
    assert_eq!(report.workspaces_imported, 2);
    assert_eq!(report.prefs_imported, allowed_rows.len());

    // Verify cloud hosts imported with HostSource::LegacyImport
    let gpu = store.get_cloud_host_by_alias("gpu-worker").unwrap().unwrap();
    assert_eq!(gpu.hostname, "192.168.10.42");
    assert_eq!(gpu.port, 2222);
    assert_eq!(gpu.os, OsKind::Ubuntu);
    assert_eq!(gpu.source, HostSource::LegacyImport);
    assert_eq!(gpu.proxy_jump.as_deref(), Some("bastion"));
    assert_eq!(gpu.default_dir.as_deref(), Some("/workspace"));

    let mini = store.get_cloud_host_by_alias("mac-mini").unwrap().unwrap();
    assert_eq!(mini.port, 22);
    assert_eq!(mini.os, OsKind::MacOs);
    assert_eq!(mini.source, HostSource::LegacyImport);

    // Verify workspaces imported
    let workspaces = store.list_workspaces().unwrap();
    assert_eq!(workspaces.len(), 2);
    assert_eq!(workspaces[0].host, HostId::local());
    assert_eq!(workspaces[0].path, "/Users/dev/repo-a");
    assert_eq!(workspaces[1].host, HostId::new("gpu-worker"));
    assert_eq!(workspaces[1].path, "/workspace/repo-b");

    // Verify allowed prefs exist
    assert_eq!(
        store
            .get_pref::<String>("aexus.themeToggle.lastDarkTheme")
            .unwrap()
            .as_deref(),
        Some("Aexus Dark")
    );
    assert!(store.get_pref_raw("aexus.ideSessions.customTitles").unwrap().is_some());
    assert!(store.get_pref_raw("aexus.terminal.gridLayouts").unwrap().is_some());
    assert_eq!(store.get_pref::<bool>(LEGACY_IMPORT_DONE_KEY).unwrap(), Some(true));

    // Verify ZERO orchestration/whiteboard/billing keys were imported
    for (forbidden_key, _) in &forbidden_rows {
        assert!(
            store.get_pref_raw(forbidden_key).unwrap().is_none(),
            "forbidden legacy key {forbidden_key} must NOT be imported"
        );
    }

    // Verify idempotency on second run
    let second = store.import_legacy_from_dir_if_needed(&legacy_dir).unwrap();
    assert!(second.already_done);
    assert_eq!(second.hosts_imported, 0);
}

#[test]
fn legacy_importer_and_store_open_handle_utf8_ssh_workspace_ids_without_mojibake() {
    let tmp = TempDirGuard::new("utf8-ssh-workspace");
    let legacy_dir = tmp.path().join("Aexus Code");
    let global_storage = legacy_dir.join("User").join("globalStorage");
    std::fs::create_dir_all(&global_storage).unwrap();

    // Legacy state.vscdb containing percent-encoded UTF-8 SSH workspace URI
    let vscdb_path = global_storage.join("state.vscdb");
    let vscdb = Connection::open(&vscdb_path).unwrap();
    vscdb
        .execute_batch("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);")
        .unwrap();
    vscdb
        .execute(
            "INSERT INTO ItemTable (key, value) VALUES (?1, ?2)",
            [
                "aexus.ade.projects",
                r#"["aexus-ssh://kali-linux1/home/kali/Kali%20%E5%9B%A2%E9%98%9F"]"#,
            ],
        )
        .unwrap();
    drop(vscdb);

    let db_path = tmp.path().join("aexus-code.db");
    let store = AexusStore::open(&db_path).unwrap();
    let report = store.import_legacy_from_dir_if_needed(&legacy_dir).unwrap();
    assert_eq!(report.workspaces_imported, 1);

    let expected_id = WorkspaceId::new("aexus-ssh://kali-linux1/home/kali/Kali%20团队");
    let workspaces = store.list_workspaces().unwrap();
    assert_eq!(workspaces.len(), 1);
    assert_eq!(workspaces[0].id, expected_id);
    assert_eq!(workspaces[0].name, "Kali 团队");
    assert_eq!(workspaces[0].host, HostId::new("kali-linux1"));
    assert_eq!(workspaces[0].path, "/home/kali/Kali 团队");
    assert!(!workspaces[0].id.as_str().contains('å'));

    // Also verify idempotent startup repair on an already-persisted mojibake workspace row
    let mojibake_id = "aexus-ssh://kali-linux1/home/kali/Kali%20å\u{009b}¢é\u{0098}\u{009f}";
    drop(store);
    {
        let raw_conn = Connection::open(&db_path).unwrap();
        raw_conn
            .execute(
                "UPDATE workspaces SET id = ?1 WHERE id = ?2",
                [mojibake_id, expected_id.as_str()],
            )
            .unwrap();
    }

    let reopened = AexusStore::open(&db_path).unwrap();
    let repaired = reopened.list_workspaces().unwrap();
    assert_eq!(repaired.len(), 1);
    assert_eq!(repaired[0].id, expected_id);
    assert_eq!(repaired[0].path, "/home/kali/Kali 团队");
    assert!(reopened.get_workspace(&expected_id).unwrap().is_some());
}
