use std::fs;
use std::path::{Path, PathBuf};

use aexus_contract::{EngineKind, HostId, SessionId, SessionState, SessionSummary};
use rusqlite::Connection;

use super::native_delete::{
    EngineStoreRoots, delete_native_session_artifact_local_with_roots, validate_safe_external_id,
};

fn mk_summary(
    engine: EngineKind,
    ext_id: Option<&str>,
    source_path: Option<&Path>,
) -> SessionSummary {
    SessionSummary {
        id: SessionId::new("test-del"),
        title: "Test".to_owned(),
        original_title: Some("Test".to_owned()),
        custom_title: None,
        engine,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: "/tmp/proj".to_owned(),
        state: SessionState::Idle,
        pinned: false,
        hidden: false,
        hidden_at_ms: None,
        workspace_id: None,
        source_path: source_path.map(|p| p.to_string_lossy().into_owned()),
        runtime_mode: None,
        pty_terminal_id: None,
        pid: None,
        last_activity_at_ms: None,
        context_used_tokens: 0,
        context_window_tokens: 200_000,
        external_session_id: ext_id.map(ToOwned::to_owned),
        updated_at_ms: 1,
        context_chips: Vec::new(),
    }
}

fn temp_roots() -> (PathBuf, EngineStoreRoots) {
    let base = std::env::temp_dir().join(format!("aexus-del-test-{}", uuid::Uuid::new_v4()));
    let roots = EngineStoreRoots {
        claude_projects_dir: base.join("claude/projects"),
        codex_home: base.join("codex"),
        antigravity_homes: vec![base.join("agy")],
        opencode_db: base.join("opencode/opencode.db"),
        kilo_db: base.join("kilo/kilo.db"),
        dsh_home: base.join("dsh"),
        cline_data_dir: base.join("cline/data"),
        pi_sessions_dir: base.join("pi/sessions"),
    };
    fs::create_dir_all(&roots.claude_projects_dir).unwrap();
    fs::create_dir_all(roots.codex_home.join("sessions")).unwrap();
    fs::create_dir_all(roots.antigravity_homes[0].join("brain")).unwrap();
    fs::create_dir_all(roots.opencode_db.parent().unwrap()).unwrap();
    fs::create_dir_all(roots.kilo_db.parent().unwrap()).unwrap();
    fs::create_dir_all(roots.dsh_home.join("storages/session_projcache/sessions")).unwrap();
    fs::create_dir_all(roots.dsh_home.join("sessions/--tmp--")).unwrap();
    fs::create_dir_all(roots.cline_data_dir.join("sessions")).unwrap();
    fs::create_dir_all(&roots.pi_sessions_dir).unwrap();
    (base, roots)
}

#[test]
fn rejects_traversal_empty_wildcard_and_injection_external_ids() {
    for bad in [
        "",
        "   ",
        ".",
        "..",
        "../secret",
        "a/b",
        r"a\b",
        "*",
        "id;rm -rf /",
        "a b",
    ] {
        assert!(validate_safe_external_id(bad).is_err(), "must reject `{bad}`");
    }
    assert_eq!(
        validate_safe_external_id("sess-1234_abc").unwrap(),
        "sess-1234_abc"
    );
}

#[tokio::test]
async fn surgical_permanent_delete_preserves_siblings_across_all_8_engines() {
    let (base, roots) = temp_roots();

    // 1. Claude: deletes target .jsonl + matching <id>/ subagent dir, keeps sibling + project dir!
    let c_slug = roots.claude_projects_dir.join("-tmp-proj");
    fs::create_dir_all(c_slug.join("c-target")).unwrap();
    let c_target = c_slug.join("c-target.jsonl");
    let c_keep = c_slug.join("c-keep.jsonl");
    fs::write(&c_target, "{}\n").unwrap();
    fs::write(c_slug.join("c-target/sub.jsonl"), "{}\n").unwrap();
    fs::write(&c_keep, "{}\n").unwrap();
    delete_native_session_artifact_local_with_roots(
        &mk_summary(EngineKind::Claude, Some("c-target"), Some(&c_target)),
        &roots,
        false,
    )
    .await
    .unwrap();
    assert!(!c_target.exists());
    assert!(!c_slug.join("c-target").exists());
    assert!(c_keep.exists(), "sibling Claude session must survive");
    assert!(c_slug.is_dir(), "Claude project directory must NEVER be deleted");

    // Escape attempt outside Claude projects root MUST fail
    let outside = base.join("outside.jsonl");
    fs::write(&outside, "{}\n").unwrap();
    assert!(
        delete_native_session_artifact_local_with_roots(
            &mk_summary(EngineKind::Claude, Some("outside"), Some(&outside)),
            &roots,
            false,
        )
        .await
        .is_err()
    );
    assert!(outside.exists());

    // 2. Codex: unlinks rollout + atomically filters session_index.jsonl keeping sibling
    let codex_r1 = roots.codex_home.join("sessions/rollout-cx1.jsonl");
    let codex_r2 = roots.codex_home.join("sessions/rollout-cx2.jsonl");
    fs::write(&codex_r1, "{}\n").unwrap();
    fs::write(&codex_r2, "{}\n").unwrap();
    fs::write(
        roots.codex_home.join("session_index.jsonl"),
        "{\"id\":\"cx1\",\"thread_name\":\"Del\"}\n{\"id\":\"cx2\",\"thread_name\":\"Keep\"}\n",
    )
    .unwrap();
    delete_native_session_artifact_local_with_roots(
        &mk_summary(EngineKind::Codex, Some("cx1"), Some(&codex_r1)),
        &roots,
        false,
    )
    .await
    .unwrap();
    assert!(!codex_r1.exists() && codex_r2.exists());
    let idx_after = fs::read_to_string(roots.codex_home.join("session_index.jsonl")).unwrap();
    assert!(!idx_after.contains("cx1") && idx_after.contains("cx2"));

    // 3. Antigravity: deletes brain/<id> keeping sibling
    let agy_b1 = roots.antigravity_homes[0].join("brain/agy-1");
    let agy_b2 = roots.antigravity_homes[0].join("brain/agy-2");
    fs::create_dir_all(&agy_b1).unwrap();
    fs::create_dir_all(&agy_b2).unwrap();
    delete_native_session_artifact_local_with_roots(
        &mk_summary(EngineKind::Antigravity, Some("agy-1"), None),
        &roots,
        false,
    )
    .await
    .unwrap();
    assert!(!agy_b1.exists() && agy_b2.exists());

    // 4 & 5. OpenCode & Kilo SQLite single-row delete
    for (eng, db) in [
        (EngineKind::Opencode, &roots.opencode_db),
        (EngineKind::Kilo, &roots.kilo_db),
    ] {
        let conn = Connection::open(db).unwrap();
        conn.execute_batch(
            "CREATE TABLE session (id TEXT PRIMARY KEY);
             CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT);
             CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT);
             INSERT INTO session VALUES ('s1'), ('s2');
             INSERT INTO message VALUES ('m1', 's1'), ('m2', 's2');",
        )
        .unwrap();
        drop(conn);
        delete_native_session_artifact_local_with_roots(
            &mk_summary(eng, Some("s1"), Some(db)),
            &roots,
            false,
        )
        .await
        .unwrap();
        let conn = Connection::open(db).unwrap();
        let rem: i64 = conn
            .query_row("SELECT COUNT(*) FROM session", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rem, 1);
    }

    // 6. DSH: unlinks projcache JSON + sessions/<slug>/<id>, keeps sibling
    let d_j1 = roots.dsh_home.join("storages/session_projcache/sessions/d1.json");
    let d_j2 = roots.dsh_home.join("storages/session_projcache/sessions/d2.json");
    let d_s1 = roots.dsh_home.join("sessions/--tmp--/d1");
    let d_s2 = roots.dsh_home.join("sessions/--tmp--/d2");
    fs::write(&d_j1, "{}").unwrap();
    fs::write(&d_j2, "{}").unwrap();
    fs::create_dir_all(&d_s1).unwrap();
    fs::create_dir_all(&d_s2).unwrap();
    delete_native_session_artifact_local_with_roots(
        &mk_summary(EngineKind::Dsh, Some("d1"), None),
        &roots,
        false,
    )
    .await
    .unwrap();
    assert!(!d_j1.exists() && !d_s1.exists() && d_j2.exists() && d_s2.exists());

    // 7. Cline: removes ONLY target dir AND Cline 3.x flat .json / .messages.json, keeps sibling
    let cl1 = roots.cline_data_dir.join("sessions/cl1");
    let cl2 = roots.cline_data_dir.join("sessions/cl2");
    let cl1_meta = roots.cline_data_dir.join("sessions/cl1.json");
    let cl1_msgs = roots.cline_data_dir.join("sessions/cl1.messages.json");
    let cl2_meta = roots.cline_data_dir.join("sessions/cl2.json");
    fs::create_dir_all(&cl1).unwrap();
    fs::create_dir_all(&cl2).unwrap();
    fs::write(&cl1_meta, "{}").unwrap();
    fs::write(&cl1_msgs, "[]").unwrap();
    fs::write(&cl2_meta, "{}").unwrap();
    delete_native_session_artifact_local_with_roots(
        &mk_summary(EngineKind::Cline, Some("cl1"), None),
        &roots,
        false,
    )
    .await
    .unwrap();
    assert!(!cl1.exists() && !cl1_meta.exists() && !cl1_msgs.exists());
    assert!(cl2.exists() && cl2_meta.exists());

    // 8. Pi: unlinks ONLY single .jsonl inside sessions root
    let pi_slug = roots.pi_sessions_dir.join("--tmp--");
    fs::create_dir_all(&pi_slug).unwrap();
    let p1 = pi_slug.join("pi-1.jsonl");
    let p2 = pi_slug.join("pi-2.jsonl");
    fs::write(&p1, "{}\n").unwrap();
    fs::write(&p2, "{}\n").unwrap();
    delete_native_session_artifact_local_with_roots(
        &mk_summary(EngineKind::Pi, Some("pi-1"), Some(&p1)),
        &roots,
        false,
    )
    .await
    .unwrap();
    assert!(!p1.exists() && p2.exists());

    let _ = fs::remove_dir_all(&base);
}
