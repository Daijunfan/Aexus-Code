use aexus_contract::{HostId, HostSource, OsKind, SessionId, WorkspaceId};
use rusqlite::Connection;

use crate::{AexusStore, LEGACY_IMPORT_DONE_KEY};

use super::TempDirGuard;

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
        (
            "aexus.ideSessions.engineOrder",
            r#"{"__default":["claude","antigravity"]}"#,
        ),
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

    // Verify allowed prefs exist AND customTitles mirrored to session_overrides
    assert_eq!(
        store
            .get_pref::<String>("aexus.themeToggle.lastDarkTheme")
            .unwrap()
            .as_deref(),
        Some("Aexus Dark")
    );
    assert!(
        store
            .get_pref_raw("aexus.ideSessions.customTitles")
            .unwrap()
            .is_some()
    );
    assert_eq!(
        store
            .get_session_override(&SessionId::new("s1"))
            .unwrap()
            .and_then(|o| o.custom_title)
            .as_deref(),
        Some("Custom Title")
    );
    assert!(
        store
            .get_pref_raw("aexus.terminal.gridLayouts")
            .unwrap()
            .is_some()
    );
    assert_eq!(
        store.get_pref::<bool>(LEGACY_IMPORT_DONE_KEY).unwrap(),
        Some(true)
    );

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
