use aexus_contract::{EngineKind, HostId, SessionId, SessionRuntimeMode, WorkspaceId};
use rusqlite::Connection;

use crate::{AexusStore, SCHEMA_VERSION, StoreError};

use super::TempDirGuard;

const V1_SCHEMA_DDL: &str = r#"
CREATE TABLE workspaces (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    host TEXT NOT NULL DEFAULT 'local',
    path TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    collapsed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE cloud_hosts (
    id TEXT PRIMARY KEY NOT NULL,
    alias TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    hostname TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 22,
    user TEXT,
    identity_file TEXT,
    os TEXT NOT NULL DEFAULT 'unknown',
    default_dir TEXT,
    source TEXT NOT NULL DEFAULT 'user',
    proxy_jump TEXT,
    updated_at INTEGER NOT NULL
);
CREATE TABLE sessions (
    id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    engine TEXT NOT NULL,
    model TEXT,
    effort TEXT,
    host TEXT NOT NULL DEFAULT 'local',
    cwd TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'idle',
    pinned INTEGER NOT NULL DEFAULT 0,
    external_session_id TEXT,
    context_used_tokens INTEGER NOT NULL DEFAULT 0,
    context_window_tokens INTEGER NOT NULL DEFAULT 0,
    context_chips_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE session_events (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    timestamp_ms INTEGER NOT NULL,
    kind_json TEXT NOT NULL,
    PRIMARY KEY (session_id, seq),
    FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE CASCADE
);
CREATE TABLE layout_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    state_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE review_hunks (
    resource_uri TEXT NOT NULL,
    hunk_id TEXT NOT NULL,
    reviewed INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (resource_uri, hunk_id)
);
CREATE TABLE review_notes (
    id TEXT PRIMARY KEY NOT NULL,
    resource_uri TEXT NOT NULL,
    hunk_id TEXT,
    line INTEGER NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE kv_prefs (
    key TEXT PRIMARY KEY NOT NULL,
    value_json TEXT NOT NULL
);
PRAGMA user_version = 1;
"#;

#[test]
fn schema_v1_to_v2_migration_migrates_legacy_kv_prefs_and_is_idempotent() {
    let tmp = TempDirGuard::new("v1-to-v2");
    let db_path = tmp.path().join("legacy-v1.db");

    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(V1_SCHEMA_DDL).unwrap();

        conn.execute(
            "INSERT INTO workspaces (id, name, host, path, sort_order, collapsed, created_at, updated_at)
             VALUES ('ws-local', 'Repo A', 'local', '/Users/dev/repo-a', 0, 0, 1000, 1000),
                    ('ws-remote', 'Remote App', 'gpu-box', '/srv/app', 1, 1, 1001, 1001)",
            [],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO sessions (id, title, engine, host, cwd, state, pinned, external_session_id, created_at, updated_at)
             VALUES ('sess-local-1', 'Original Local', 'claude', 'local', '/Users/dev/repo-a', 'idle', 1, 'ext-local-1', 1000, 2000),
                    ('ext:claude:uuid-2', 'Auto Claude', 'claude', 'local', '/Users/dev/repo-a', 'idle', 0, 'uuid-2', 1000, 2100)",
            [],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO session_events (session_id, seq, timestamp_ms, kind_json)
             VALUES ('sess-local-1', 1, 2001, '{\"type\":\"user_message\",\"text\":\"hi\",\"chips\":[]}')",
            [],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO kv_prefs (key, value_json) VALUES (?1, ?2)",
            [
                "aexus.ideSessions.customTitles",
                r#"{
                    "sess-local-1": "Renamed Local",
                    "ext:codex:abc-123": "Codex Refactor",
                    "ext:gpu-box:opencode:oc-9": "Remote OpenCode",
                    "blank-entry": "   "
                }"#,
            ],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO kv_prefs (key, value_json) VALUES (?1, ?2)",
            [
                "aexus.sessions.dismissedExternalIds",
                r#"["ext:claude:uuid-2", "ext:codex:abc-123", "ext:pi:pi-42"]"#,
            ],
        )
        .unwrap();

        conn.execute(
            "INSERT INTO kv_prefs (key, value_json) VALUES (?1, ?2)",
            [
                "aexus.ade.workspaceCuratedSessions",
                r#"{
                    "/Users/dev/repo-a": {
                        "root_session_ids": ["sess-local-1"],
                        "groups": [
                            { "id": "grp-auth", "name": "Auth", "session_ids": ["ext:codex:abc-123"] }
                        ]
                    },
                    "ws-remote": ["ext:gpu-box:opencode:oc-9"],
                    "unknown-primitive": 12345,
                    "unknown-object": { "unexpected": true }
                }"#,
            ],
        )
        .unwrap();
    }

    let store = AexusStore::open(&db_path).expect("migrate v1 -> v2");
    assert_eq!(store.schema_version().unwrap(), SCHEMA_VERSION);
    assert_eq!(SCHEMA_VERSION, 2);

    let local_s = store
        .get_session(&SessionId::new("sess-local-1"))
        .unwrap()
        .unwrap();
    assert_eq!(local_s.title, "Renamed Local");
    assert_eq!(local_s.original_title.as_deref(), Some("Original Local"));
    assert_eq!(local_s.custom_title.as_deref(), Some("Renamed Local"));
    assert!(local_s.pinned);
    assert!(!local_s.hidden);
    assert_eq!(local_s.workspace_id, Some(WorkspaceId::new("ws-local")));
    assert_eq!(local_s.runtime_mode, Some(SessionRuntimeMode::NativePty));
    assert_eq!(
        store
            .list_session_events(&SessionId::new("sess-local-1"), None, None)
            .unwrap()
            .len(),
        1
    );

    let dismissed_persisted = store
        .get_session(&SessionId::new("ext:claude:uuid-2"))
        .unwrap()
        .unwrap();
    assert!(dismissed_persisted.hidden);
    assert!(dismissed_persisted.hidden_at_ms.is_some());

    let codex_ov = store
        .get_session_override(&SessionId::new("ext:codex:abc-123"))
        .unwrap()
        .unwrap();
    assert_eq!(codex_ov.engine, EngineKind::Codex);
    assert_eq!(codex_ov.host, HostId::local());
    assert_eq!(codex_ov.external_session_id.as_deref(), Some("abc-123"));
    assert_eq!(codex_ov.custom_title.as_deref(), Some("Codex Refactor"));
    assert!(codex_ov.hidden);
    assert!(codex_ov.hidden_at_ms.is_some());
    assert_eq!(codex_ov.workspace_id, Some(WorkspaceId::new("ws-local")));
    assert_eq!(codex_ov.group_id.as_deref(), Some("grp-auth"));

    let remote_ov = store
        .get_session_override(&SessionId::new("ext:gpu-box:opencode:oc-9"))
        .unwrap()
        .unwrap();
    assert_eq!(remote_ov.engine, EngineKind::Opencode);
    assert_eq!(remote_ov.host, HostId::new("gpu-box"));
    assert_eq!(remote_ov.external_session_id.as_deref(), Some("oc-9"));
    assert_eq!(remote_ov.custom_title.as_deref(), Some("Remote OpenCode"));
    assert_eq!(remote_ov.workspace_id, Some(WorkspaceId::new("ws-remote")));

    let pi_ov = store
        .get_session_override(&SessionId::new("ext:pi:pi-42"))
        .unwrap()
        .unwrap();
    assert_eq!(pi_ov.engine, EngineKind::Pi);
    assert!(pi_ov.hidden);

    assert!(
        store
            .get_session_override(&SessionId::new("blank-entry"))
            .unwrap()
            .is_none()
    );

    let groups = store
        .list_workspace_session_groups(Some(&WorkspaceId::new("ws-local")))
        .unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].id, "grp-auth");
    assert_eq!(groups[0].name, "Auth");

    store
        .set_session_hidden(
            &SessionId::new("ext:claude:uuid-2"),
            EngineKind::Claude,
            &HostId::local(),
            Some("uuid-2"),
            None,
            false,
        )
        .unwrap();
    assert!(
        !store
            .get_session(&SessionId::new("ext:claude:uuid-2"))
            .unwrap()
            .unwrap()
            .hidden
    );

    drop(store);
    let reopened = AexusStore::open(&db_path).expect("reopen migrated v2 db");
    assert_eq!(reopened.schema_version().unwrap(), 2);
    assert_eq!(
        reopened
            .get_session(&SessionId::new("sess-local-1"))
            .unwrap()
            .unwrap()
            .title,
        "Renamed Local"
    );
}

#[test]
fn schema_v1_to_v2_migration_tolerates_malformed_kv_prefs_json() {
    let tmp = TempDirGuard::new("v1-malformed-prefs");
    let db_path = tmp.path().join("malformed.db");

    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(V1_SCHEMA_DDL).unwrap();
        conn.execute(
            "INSERT INTO kv_prefs (key, value_json) VALUES
             ('aexus.ideSessions.customTitles', '{not valid json'),
             ('aexus.sessions.dismissedExternalIds', '{\"wrong\":\"shape\"}'),
             ('aexus.ade.workspaceCuratedSessions', '\"plain-string\"')",
            [],
        )
        .unwrap();
    }

    let store = AexusStore::open(&db_path).expect("migration must not crash on malformed kv_prefs");
    assert_eq!(store.schema_version().unwrap(), 2);
    assert!(store.list_session_overrides().unwrap().is_empty());
}

#[test]
fn unsupported_future_schema_version_is_rejected() {
    let tmp = TempDirGuard::new("future-schema");
    let db_path = tmp.path().join("future.db");
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch("PRAGMA user_version = 99;").unwrap();
    }
    let err = AexusStore::open(&db_path).unwrap_err();
    assert!(matches!(
        err,
        StoreError::UnsupportedSchemaVersion {
            found: 99,
            expected: 2
        }
    ));
}
