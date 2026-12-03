use aexus_contract::{
    AdeSessionGroup, EngineKind, HostId, HostSource, HostSpec, OsKind, SessionEvent,
    SessionEventKind, SessionId, SessionOverrideRecord, SessionRuntimeMode, WorkspaceId,
};

use crate::{AexusStore, StoreError, WorkspaceRecord};

use super::sample_session;

#[test]
fn session_rename_and_reset_preserves_original_title_and_flags() {
    let store = AexusStore::open_in_memory().unwrap();
    let ws_id = WorkspaceId::new("ws-main");

    let mut sess = sample_session("sess-rename", "Initial Auto Title", EngineKind::Codex);
    sess.pinned = true;
    sess.workspace_id = Some(ws_id.clone());
    sess.external_session_id = Some("codex-ext-1".into());
    store.upsert_session(&sess).unwrap();

    store
        .set_session_custom_title(
            &sess.id,
            EngineKind::Codex,
            &HostId::local(),
            Some("codex-ext-1"),
            Some("  Auth Refactor 鉴权重构  ".into()),
        )
        .unwrap();

    let fetched = store.get_session(&sess.id).unwrap().unwrap();
    assert_eq!(fetched.title, "Auth Refactor 鉴权重构");
    assert_eq!(fetched.original_title.as_deref(), Some("Initial Auto Title"));
    assert_eq!(
        fetched.custom_title.as_deref(),
        Some("Auth Refactor 鉴权重构")
    );
    assert_eq!(fetched.effective_title(), "Auth Refactor 鉴权重构");
    assert!(fetched.pinned, "rename must preserve pinned state");
    assert_eq!(fetched.workspace_id, Some(ws_id.clone()));

    let ov = store.get_session_override(&sess.id).unwrap().unwrap();
    assert_eq!(ov.custom_title.as_deref(), Some("Auth Refactor 鉴权重构"));
    assert!(ov.pinned);
    assert_eq!(ov.workspace_id, Some(ws_id));

    // Reset via whitespace-only string restores original title
    store
        .set_session_custom_title(
            &sess.id,
            EngineKind::Codex,
            &HostId::local(),
            None,
            Some("   ".into()),
        )
        .unwrap();
    let reset = store.get_session(&sess.id).unwrap().unwrap();
    assert_eq!(reset.title, "Initial Auto Title");
    assert_eq!(reset.original_title.as_deref(), Some("Initial Auto Title"));
    assert_eq!(reset.custom_title, None);
    assert!(reset.pinned);

    // Rename & reset an external-only session (not in sessions table)
    let ext_sid = SessionId::new("ext:cline:task-99");
    store
        .set_session_custom_title(
            &ext_sid,
            EngineKind::Cline,
            &HostId::local(),
            Some("task-99"),
            Some("Fix CI".into()),
        )
        .unwrap();
    assert_eq!(
        store
            .get_session_override(&ext_sid)
            .unwrap()
            .unwrap()
            .custom_title
            .as_deref(),
        Some("Fix CI")
    );
    assert_eq!(store.list_session_overrides().unwrap().len(), 2);

    store
        .set_session_custom_title(&ext_sid, EngineKind::Cline, &HostId::local(), None, None)
        .unwrap();
    assert_eq!(
        store
            .get_session_override(&ext_sid)
            .unwrap()
            .unwrap()
            .custom_title,
        None
    );
    assert!(store.delete_session_override(&ext_sid).unwrap());
    assert!(store.get_session_override(&ext_sid).unwrap().is_none());
}

#[test]
fn session_soft_hide_restore_and_restore_all_scoped_and_global() {
    let store = AexusStore::open_in_memory().unwrap();
    let ws_a = WorkspaceId::new("ws-a");
    let ws_b = WorkspaceId::new("ws-b");

    let mut s1 = sample_session("s1", "Session 1", EngineKind::Claude);
    s1.workspace_id = Some(ws_a.clone());
    s1.updated_at_ms = 3000;
    let mut s2 = sample_session("s2", "Session 2", EngineKind::Opencode);
    s2.workspace_id = Some(ws_b.clone());
    s2.updated_at_ms = 2000;
    store.upsert_session(&s1).unwrap();
    store.upsert_session(&s2).unwrap();

    let ext_a = SessionId::new("ext:kilo:k1");
    store
        .set_session_custom_title(
            &s1.id,
            EngineKind::Claude,
            &HostId::local(),
            None,
            Some("Keep My Title".into()),
        )
        .unwrap();

    store
        .set_session_hidden(
            &s1.id,
            EngineKind::Claude,
            &HostId::local(),
            None,
            Some(&ws_a),
            true,
        )
        .unwrap();
    store
        .set_session_hidden(
            &ext_a,
            EngineKind::Kilo,
            &HostId::local(),
            Some("k1"),
            Some(&ws_a),
            true,
        )
        .unwrap();
    store
        .set_session_hidden(
            &s2.id,
            EngineKind::Opencode,
            &HostId::local(),
            None,
            Some(&ws_b),
            true,
        )
        .unwrap();

    assert!(store.list_visible_sessions(None).unwrap().is_empty());
    assert_eq!(store.list_hidden_sessions(None).unwrap().len(), 2);
    assert_eq!(store.list_hidden_sessions(Some(&ws_a)).unwrap().len(), 1);
    assert_eq!(
        store.get_session(&s1.id).unwrap().unwrap().title,
        "Keep My Title"
    );

    // Restore single session s1 -> custom title & workspace_id preserved
    store
        .set_session_hidden(&s1.id, EngineKind::Claude, &HostId::local(), None, None, false)
        .unwrap();
    let s1_restored = store.get_session(&s1.id).unwrap().unwrap();
    assert!(!s1_restored.hidden);
    assert!(s1_restored.hidden_at_ms.is_none());
    assert_eq!(s1_restored.custom_title.as_deref(), Some("Keep My Title"));
    assert_eq!(s1_restored.workspace_id, Some(ws_a.clone()));

    // Hide s1 again and restore_all_hidden_sessions scoped to ws_a
    store
        .set_session_hidden(&s1.id, EngineKind::Claude, &HostId::local(), None, None, true)
        .unwrap();
    let restored_a = store.restore_all_hidden_sessions(Some(&ws_a)).unwrap();
    assert_eq!(restored_a, vec![ext_a.clone(), s1.id.clone()]);

    assert!(!store.get_session(&s1.id).unwrap().unwrap().hidden);
    assert!(!store.get_session_override(&ext_a).unwrap().unwrap().hidden);
    assert!(store.get_session(&s2.id).unwrap().unwrap().hidden);

    // Global restore_all_hidden_sessions restores ws_b
    let restored_all = store.restore_all_hidden_sessions(None).unwrap();
    assert_eq!(restored_all, vec![s2.id.clone()]);
    assert!(!store.get_session(&s2.id).unwrap().unwrap().hidden);
    assert_eq!(store.list_visible_sessions(None).unwrap().len(), 2);
    assert!(store.restore_all_hidden_sessions(None).unwrap().is_empty());
}

#[test]
fn session_permanent_hard_delete_and_tombstone_lifecycle() {
    let store = AexusStore::open_in_memory().unwrap();

    let mut s = sample_session("sess-del", "Delete Me", EngineKind::Dsh);
    s.source_path = Some("/Users/dev/.dsh/sessions/slug/abc/session.v4.jsonl.zstd".into());
    store.upsert_session(&s).unwrap();
    store
        .append_session_event(&SessionEvent {
            seq: 1,
            session_id: s.id.clone(),
            timestamp_ms: 1_700_000_000_010,
            kind: SessionEventKind::UserMessage {
                text: "hello".into(),
                chips: vec![],
            },
        })
        .unwrap();
    store
        .set_session_custom_title(
            &s.id,
            EngineKind::Dsh,
            &HostId::local(),
            None,
            Some("Temporary Name".into()),
        )
        .unwrap();

    assert!(!store.is_session_tombstoned(&s.id).unwrap());

    store
        .hard_delete_session(&s.id, EngineKind::Dsh, &HostId::local(), None)
        .unwrap();

    assert!(store.get_session(&s.id).unwrap().is_none());
    assert!(store.list_session_events(&s.id, None, None).unwrap().is_empty());
    assert!(store.get_session_override(&s.id).unwrap().is_none());
    assert!(store.is_session_tombstoned(&s.id).unwrap());

    let tombstones = store.list_deleted_tombstones().unwrap();
    assert_eq!(tombstones.len(), 1);
    assert_eq!(tombstones[0].session_id, s.id);
    assert_eq!(tombstones[0].engine, EngineKind::Dsh);
    assert_eq!(
        tombstones[0].source_path.as_deref(),
        Some("/Users/dev/.dsh/sessions/slug/abc/session.v4.jsonl.zstd")
    );

    let ext_id = SessionId::new("ext:antigravity:conv-1");
    store
        .add_deleted_tombstone(
            &ext_id,
            EngineKind::Antigravity,
            &HostId::new("gpu-1"),
            Some("/home/dev/.gemini/antigravity/brain/conv-1"),
        )
        .unwrap();
    assert!(store.is_session_tombstoned(&ext_id).unwrap());
    assert_eq!(store.list_deleted_tombstones().unwrap().len(), 2);
    assert!(store.remove_deleted_tombstone(&ext_id).unwrap());
    assert!(!store.is_session_tombstoned(&ext_id).unwrap());
}

#[test]
fn workspace_rename_reorder_and_session_groups_crud() {
    let store = AexusStore::open_in_memory().unwrap();

    let ws1 = WorkspaceRecord {
        id: WorkspaceId::new("ws-1"),
        name: "Alpha".into(),
        host: HostId::local(),
        path: "/tmp/alpha".into(),
        sort_order: 0,
        collapsed: false,
        created_at: 100,
        updated_at: 100,
    };
    let ws2 = WorkspaceRecord {
        id: WorkspaceId::new("ws-2"),
        name: "Beta".into(),
        host: HostId::local(),
        path: "/tmp/beta".into(),
        sort_order: 1,
        collapsed: true,
        created_at: 200,
        updated_at: 200,
    };
    let ws3 = WorkspaceRecord {
        id: WorkspaceId::new("ws-3"),
        name: "Gamma".into(),
        host: HostId::new("gpu"),
        path: "/srv/gamma".into(),
        sort_order: 2,
        collapsed: false,
        created_at: 300,
        updated_at: 300,
    };
    store.upsert_workspace(&ws1).unwrap();
    store.upsert_workspace(&ws2).unwrap();
    store.upsert_workspace(&ws3).unwrap();

    assert!(store.rename_workspace(&ws2.id, "  Beta Core  ").unwrap());
    assert_eq!(
        store.get_workspace(&ws2.id).unwrap().unwrap().name,
        "Beta Core"
    );
    assert!(!store.rename_workspace(&WorkspaceId::new("missing"), "X").unwrap());
    assert!(matches!(
        store.rename_workspace(&ws2.id, "   "),
        Err(StoreError::InvalidData { .. })
    ));

    let reordered = store
        .reorder_workspaces(&[ws3.id.clone(), ws1.id.clone(), ws2.id.clone()])
        .unwrap();
    assert_eq!(reordered, 3);
    let records = store.list_workspace_records().unwrap();
    let ids: Vec<&str> = records.iter().map(|r| r.id.as_str()).collect();
    let orders: Vec<i64> = records.iter().map(|r| r.sort_order).collect();
    assert_eq!(ids, vec!["ws-3", "ws-1", "ws-2"]);
    assert_eq!(orders, vec![0, 1, 2]);
    assert!(records[2].collapsed);
    assert_eq!(records[2].to_workspace_list_item(true).sort_order, 2);

    assert_eq!(
        store
            .reorder_workspaces(std::slice::from_ref(&ws2.id))
            .unwrap(),
        1
    );
    let after_partial: Vec<String> = store
        .list_workspace_records()
        .unwrap()
        .into_iter()
        .map(|r| r.id.as_str().to_owned())
        .collect();
    assert_eq!(after_partial, vec!["ws-2", "ws-3", "ws-1"]);

    let group = AdeSessionGroup {
        id: "grp-1".into(),
        workspace_id: ws1.id.clone(),
        name: "Backend".into(),
        sort_order: 0,
        collapsed: false,
        created_at_ms: 500,
        updated_at_ms: 500,
    };
    store.upsert_workspace_session_group(&group).unwrap();
    assert_eq!(
        store.list_workspace_session_groups(Some(&ws1.id)).unwrap(),
        vec![group.clone()]
    );
    assert_eq!(store.list_workspace_session_groups(None).unwrap().len(), 1);

    let sid = SessionId::new("sess-grp");
    let s = sample_session("sess-grp", "Group Session", EngineKind::Claude);
    store.upsert_session(&s).unwrap();
    store
        .assign_session_workspace(
            &sid,
            EngineKind::Claude,
            &HostId::local(),
            Some(&ws1.id),
            Some("grp-1"),
        )
        .unwrap();
    store
        .set_session_pinned(&sid, EngineKind::Claude, &HostId::local(), true)
        .unwrap();
    assert!(
        store
            .set_session_runtime_mode(&sid, SessionRuntimeMode::HeadlessRpc)
            .unwrap()
    );

    let ov = store.get_session_override(&sid).unwrap().unwrap();
    assert_eq!(ov.workspace_id, Some(ws1.id.clone()));
    assert_eq!(ov.group_id.as_deref(), Some("grp-1"));
    assert!(ov.pinned);
    let updated_sess = store.get_session(&sid).unwrap().unwrap();
    assert!(updated_sess.pinned);
    assert_eq!(updated_sess.workspace_id, Some(ws1.id.clone()));
    assert_eq!(
        updated_sess.runtime_mode,
        Some(SessionRuntimeMode::HeadlessRpc)
    );

    let manual_ov = SessionOverrideRecord {
        session_id: sid.clone(),
        engine: EngineKind::Claude,
        host: HostId::local(),
        external_session_id: Some("ext-manual".into()),
        custom_title: Some("Manual Override".into()),
        pinned: false,
        hidden: false,
        hidden_at_ms: None,
        workspace_id: Some(ws1.id.clone()),
        group_id: Some("grp-1".into()),
        sort_order: Some(7),
        updated_at_ms: 9999,
    };
    store.upsert_session_override(&manual_ov).unwrap();
    assert_eq!(store.get_session_override(&sid).unwrap(), Some(manual_ov));

    assert!(store.delete_workspace_session_group("grp-1").unwrap());
    assert!(
        store
            .list_workspace_session_groups(Some(&ws1.id))
            .unwrap()
            .is_empty()
    );
    let after_del = store.get_session_override(&sid).unwrap().unwrap();
    assert_eq!(after_del.group_id, None);
    assert_eq!(after_del.custom_title.as_deref(), Some("Manual Override"));
}

#[test]
fn bound_external_session_hard_delete_tombstones_canonical_ext_id_and_restore_clears_tombstone() {
    let store = AexusStore::open_in_memory().unwrap();

    // 1. Local UUID session bound to native external_session_id -> must tombstone both UUID and ext:<engine>:<id>
    let mut bound_local = sample_session("uuid-local-1", "Bound Claude", EngineKind::Claude);
    bound_local.external_session_id = Some("native-claude-99".into());
    bound_local.source_path = Some("/Users/dev/.claude/projects/slug/native-claude-99.jsonl".into());
    store.upsert_session(&bound_local).unwrap();

    let canonical_local_ext = SessionId::new("ext:claude:native-claude-99");
    store
        .set_session_pinned(&canonical_local_ext, EngineKind::Claude, &HostId::local(), true)
        .unwrap();
    assert_eq!(
        store
            .get_session_override(&canonical_local_ext)
            .unwrap()
            .unwrap()
            .external_session_id
            .as_deref(),
        Some("native-claude-99")
    );

    store
        .hard_delete_session(&bound_local.id, EngineKind::Claude, &HostId::local(), None)
        .unwrap();
    assert!(store.is_session_tombstoned(&bound_local.id).unwrap());
    assert!(store.is_session_tombstoned(&canonical_local_ext).unwrap());
    assert!(store.get_session(&bound_local.id).unwrap().is_none());
    assert!(store.get_session_override(&canonical_local_ext).unwrap().is_none());

    // Trailing async/sync upsert after hard_delete_session must NOT resurrect tombstoned session
    store.upsert_session(&bound_local).unwrap();
    assert!(store.get_session(&bound_local.id).unwrap().is_none());
    assert!(store.list_sessions().unwrap().is_empty());

    // Restoring clears stale tombstones for both UUID and canonical ext: alias
    store
        .set_session_hidden(
            &bound_local.id,
            EngineKind::Claude,
            &HostId::local(),
            Some("native-claude-99"),
            None,
            false,
        )
        .unwrap();
    assert!(!store.is_session_tombstoned(&bound_local.id).unwrap());
    assert!(!store.is_session_tombstoned(&canonical_local_ext).unwrap());

    // 2. Remote bound session tombstones ext:<host>:<engine>:<id>
    let remote_host = HostId::new("gpu-box");
    let mut bound_remote = sample_session("uuid-remote-1", "Remote Codex", EngineKind::Codex);
    bound_remote.host = remote_host.clone();
    bound_remote.external_session_id = Some("rollout-42".into());
    store.upsert_session(&bound_remote).unwrap();

    store
        .hard_delete_session(&bound_remote.id, EngineKind::Codex, &remote_host, None)
        .unwrap();
    assert!(store.is_session_tombstoned(&bound_remote.id).unwrap());
    assert!(
        store
            .is_session_tombstoned(&SessionId::new("ext:gpu-box:codex:rollout-42"))
            .unwrap()
    );
}

#[test]
fn upsert_session_preserves_authoritative_overrides_and_workspace_delete_cleans_orphans() {
    let store = AexusStore::open_in_memory().unwrap();
    let ws = WorkspaceRecord {
        id: WorkspaceId::new("ws-clean"),
        name: "Clean Repo".into(),
        host: HostId::local(),
        path: "/tmp/clean".into(),
        sort_order: 0,
        collapsed: false,
        created_at: 10,
        updated_at: 10,
    };
    store.upsert_workspace(&ws).unwrap();
    store
        .upsert_workspace_session_group(&AdeSessionGroup {
            id: "grp-clean".into(),
            workspace_id: ws.id.clone(),
            name: "Core".into(),
            sort_order: 0,
            collapsed: false,
            created_at_ms: 10,
            updated_at_ms: 10,
        })
        .unwrap();

    let mut sess = sample_session("sess-ov-guard", "Placeholder Title", EngineKind::Codex);
    sess.external_session_id = Some("codex-ov-1".into());
    store.upsert_session(&sess).unwrap();

    store
        .assign_session_workspace(
            &sess.id,
            EngineKind::Codex,
            &HostId::local(),
            Some(&ws.id),
            Some("grp-clean"),
        )
        .unwrap();
    store
        .set_session_pinned(&sess.id, EngineKind::Codex, &HostId::local(), true)
        .unwrap();
    store
        .set_session_custom_title(
            &sess.id,
            EngineKind::Codex,
            &HostId::local(),
            Some("codex-ov-1"),
            Some("User Locked Title".into()),
        )
        .unwrap();

    // Simulate extension TitleChanged / discovery refresh with updated original_title and custom_title = None
    let mut auto_refresh = sample_session("sess-ov-guard", "Auto Extension Title", EngineKind::Codex);
    auto_refresh.original_title = Some("Auto Extension Title".into());
    auto_refresh.custom_title = None;
    auto_refresh.pinned = false;
    auto_refresh.workspace_id = None;
    store.upsert_session(&auto_refresh).unwrap();

    let after = store.get_session(&sess.id).unwrap().unwrap();
    assert_eq!(after.original_title.as_deref(), Some("Auto Extension Title"));
    assert_eq!(after.custom_title.as_deref(), Some("User Locked Title"));
    assert_eq!(after.effective_title(), "User Locked Title");
    assert!(after.pinned);
    assert_eq!(after.workspace_id, Some(ws.id.clone()));
    assert_eq!(after.external_session_id.as_deref(), Some("codex-ov-1"));

    // Deleting workspace cleans workspace_session_groups and clears workspace_id/group_id
    assert!(store.delete_workspace(&ws.id).unwrap());
    assert!(store.list_workspace_session_groups(Some(&ws.id)).unwrap().is_empty());
    let after_ws_del = store.get_session(&sess.id).unwrap().unwrap();
    assert_eq!(after_ws_del.workspace_id, None);
    let ov_after_ws_del = store.get_session_override(&sess.id).unwrap().unwrap();
    assert_eq!(ov_after_ws_del.workspace_id, None);
    assert_eq!(ov_after_ws_del.group_id, None);
}

#[test]
fn cloud_host_alias_rebind_wildcard_prefs_and_trailing_async_events_are_safe() {
    let store = AexusStore::open_in_memory().unwrap();

    // 1. Upserting a cloud host with the same alias under a new id replaces stale id cleanly
    let legacy_host = HostSpec {
        id: HostId::new("legacy-gpu"),
        alias: "bupt-gpu".into(),
        name: "Legacy GPU".into(),
        hostname: "10.0.0.1".into(),
        port: 22,
        user: Some("root".into()),
        identity_file: None,
        os: OsKind::Ubuntu,
        default_dir: None,
        source: HostSource::LegacyImport,
        proxy_jump: None,
    };
    store.upsert_cloud_host(&legacy_host).unwrap();

    let updated_host = HostSpec {
        id: HostId::new("ssh-bupt-gpu"),
        alias: "bupt-gpu".into(),
        name: "SSH Config GPU".into(),
        hostname: "10.0.0.2".into(),
        port: 2222,
        user: Some("dev".into()),
        identity_file: None,
        os: OsKind::Ubuntu,
        default_dir: Some("/workspace".into()),
        source: HostSource::SshConfig,
        proxy_jump: None,
    };
    assert_eq!(
        store
            .upsert_cloud_hosts_batch(std::slice::from_ref(&updated_host))
            .unwrap(),
        1
    );
    assert!(store.get_cloud_host(&legacy_host.id).unwrap().is_none());
    assert_eq!(
        store.get_cloud_host_by_alias("bupt-gpu").unwrap(),
        Some(updated_host.clone())
    );

    // Explicit user host with same alias wins over subsequent SshConfig sync with different id
    let mut user_host = updated_host.clone();
    user_host.id = HostId::new("user-bupt-gpu");
    user_host.port = 22022;
    user_host.source = HostSource::User;
    store.upsert_cloud_host(&user_host).unwrap();
    assert_eq!(
        store
            .upsert_cloud_hosts_batch(std::slice::from_ref(&updated_host))
            .unwrap(),
        0
    );
    assert_eq!(
        store.get_cloud_host_by_alias("bupt-gpu").unwrap(),
        Some(user_host)
    );

    // 2. list_prefs_with_prefix escapes '_', '%', '\\' and stays case-sensitive
    store.set_pref("aexus_foo.1", &1u32).unwrap();
    store.set_pref("aexusXfoo.1", &2u32).unwrap();
    store.set_pref("AEXUS_foo.1", &3u32).unwrap();
    let matched = store.list_prefs_with_prefix("aexus_").unwrap();
    assert_eq!(matched.len(), 1);
    assert_eq!(matched[0].0, "aexus_foo.1");

    // 3. Trailing async events for deleted/missing sessions do not abort active session events
    let live = sample_session("live-sess", "Live", EngineKind::Claude);
    store.upsert_session(&live).unwrap();
    store
        .append_session_events_async(&[
            SessionEvent {
                seq: 1,
                session_id: SessionId::new("deleted-sess"),
                timestamp_ms: 100,
                kind: SessionEventKind::AssistantDelta {
                    text: "orphan".into(),
                    is_thinking: false,
                },
            },
            SessionEvent {
                seq: 1,
                session_id: live.id.clone(),
                timestamp_ms: 101,
                kind: SessionEventKind::AssistantDelta {
                    text: "kept".into(),
                    is_thinking: false,
                },
            },
        ])
        .unwrap();
    store.flush().unwrap();
    assert_eq!(store.list_session_events(&live.id, None, None).unwrap().len(), 1);
}
