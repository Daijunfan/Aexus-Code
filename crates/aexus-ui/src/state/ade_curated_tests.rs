//! Unit tests for explicit user-curated ADE project folder session state (`Demand #2`).

use std::collections::HashMap;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, RwLock};

use aexus_contract::{
    AppLayoutState, EngineKind, HostId, ResourceId, SessionId, WorkspaceId,
};
use aexus_doc::DocumentStore;
use aexus_remote::RemoteService;
use aexus_review::ReviewBasket;
use aexus_session::{CreateSessionParams, SessionManager};
use aexus_store::AexusStore;
use aexus_surface::SurfaceHost;
use aexus_terminal::TerminalRegistry;
use tokio::sync::broadcast;

use super::*;

#[test]
fn ade_curated_folder_defaults_empty_and_supports_add_batch_remove_and_unhide() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());

    let ws_a = ctx
        .add_project(
            ResourceId::remote(HostId::new("box-a"), "/srv/alpha"),
            Some("Alpha".to_owned()),
        )
        .unwrap();

    let s1 = ctx.block_on_rt(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Claude,
        model: None,
        effort: None,
        host: HostId::new("box-a"),
        cwd: "/srv/alpha".to_owned(),
        title: Some("Session 1".to_owned()),
    }));
    let s2 = ctx.block_on_rt(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Codex,
        model: None,
        effort: None,
        host: HostId::new("box-a"),
        cwd: "/srv/alpha".to_owned(),
        title: Some("Session 2".to_owned()),
    }));
    let s3 = ctx.block_on_rt(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Antigravity,
        model: None,
        effort: None,
        host: HostId::new("box-a"),
        cwd: "/srv/alpha".to_owned(),
        title: Some("Session 3".to_owned()),
    }));
    ctx.store.upsert_session(&s1).unwrap();
    ctx.store.upsert_session(&s2).unwrap();
    ctx.store.upsert_session(&s3).unwrap();
    ctx.refresh_cached_sessions();

    // NEVER auto-populates discovered sessions into ADE folders!
    assert!(ctx.ade_folder_session_ids(&ws_a).is_empty());

    // Soft-hide s1, then add to ADE folder -> must un-hide s1 automatically
    ctx.hide_session(&s1.id, Some(ws_a.clone())).unwrap();
    assert!(ctx.block_on_rt(ctx.session_manager.get(&s1.id)).unwrap().hidden);
    assert!(ctx.add_session_to_ade_folder(&ws_a, &s1.id));
    assert!(!ctx.add_session_to_ade_folder(&ws_a, &s1.id));
    assert!(!ctx.block_on_rt(ctx.session_manager.get(&s1.id)).unwrap().hidden);
    assert_eq!(ctx.ade_folder_session_ids(&ws_a), vec![s1.id.clone()]);

    // Batch add skips duplicates and appends newly added in order
    let added = ctx.add_sessions_to_ade_folder_batch(
        &ws_a,
        &[s1.id.clone(), s2.id.clone(), s3.id.clone(), s2.id.clone()],
    );
    assert_eq!(added, 2);
    assert_eq!(
        ctx.ade_folder_session_ids(&ws_a),
        vec![s1.id.clone(), s2.id.clone(), s3.id.clone()]
    );

    // Removing from ADE folder ONLY removes from curated list — NEVER hides or deletes!
    let removed = ctx.remove_sessions_from_ade_folder(&ws_a, std::slice::from_ref(&s2.id));
    assert_eq!(removed, 1);
    assert_eq!(
        ctx.ade_folder_session_ids(&ws_a),
        vec![s1.id.clone(), s3.id.clone()]
    );
    let s2_after = ctx.block_on_rt(ctx.session_manager.get(&s2.id)).unwrap();
    assert!(!s2_after.hidden, "removing from ADE folder must NOT hide session");
}

#[test]
fn ade_curated_reorder_move_permanent_delete_and_workspace_remove() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());

    let ws_a = ctx
        .add_project(
            ResourceId::remote(HostId::new("box-a"), "/srv/alpha"),
            Some("Alpha".to_owned()),
        )
        .unwrap();
    let ws_b = ctx
        .add_project(
            ResourceId::remote(HostId::new("box-b"), "/srv/beta"),
            Some("Beta".to_owned()),
        )
        .unwrap();

    let s1 = ctx.block_on_rt(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Claude,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: "/tmp".to_owned(),
        title: Some("S1".to_owned()),
    }));
    let s2 = ctx.block_on_rt(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Codex,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: "/tmp".to_owned(),
        title: Some("S2".to_owned()),
    }));
    let s3 = ctx.block_on_rt(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Opencode,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: "/tmp".to_owned(),
        title: Some("S3".to_owned()),
    }));
    let s4 = SessionId::new("s-4");

    ctx.add_sessions_to_ade_folder_batch(&ws_a, &[s1.id.clone(), s2.id.clone(), s3.id.clone()]);

    // Reorder within ws_a: drag s3 before s1 -> [s3, s1, s2]
    assert!(ctx.reorder_ade_folder_sessions(&ws_a, std::slice::from_ref(&s3.id), &s1.id));
    assert_eq!(
        ctx.ade_folder_session_ids(&ws_a),
        vec![s3.id.clone(), s1.id.clone(), s2.id.clone()]
    );
    // Multi-drag [s3, s1] after s2 -> [s2, s3, s1]
    assert!(ctx.reorder_ade_folder_sessions(&ws_a, &[s3.id.clone(), s1.id.clone()], &s2.id));
    assert_eq!(
        ctx.ade_folder_session_ids(&ws_a),
        vec![s2.id.clone(), s3.id.clone(), s1.id.clone()]
    );
    // Self-target is a no-op
    assert!(!ctx.reorder_ade_folder_sessions(&ws_a, std::slice::from_ref(&s2.id), &s2.id));

    // Seed ws_b with s4, then move [s2, s3] from ws_a into ws_b before s4
    assert!(ctx.add_session_to_ade_folder(&ws_b, &s4));
    assert!(ctx.move_sessions_between_ade_folders(
        Some(&ws_a),
        &ws_b,
        &[s2.id.clone(), s3.id.clone()],
        Some(&s4),
    ));
    assert_eq!(ctx.ade_folder_session_ids(&ws_a), vec![s1.id.clone()]);
    assert_eq!(
        ctx.ade_folder_session_ids(&ws_b),
        vec![s2.id.clone(), s3.id.clone(), s4.clone()]
    );

    // Permanent delete scrubs session IDs from EVERY curated folder entry
    ctx.delete_session_permanently(&s2.id, false).unwrap();
    assert_eq!(
        ctx.ade_folder_session_ids(&ws_b),
        vec![s3.id.clone(), s4.clone()]
    );
    ctx.delete_sessions_permanently_batch(&[s1.id.clone(), s3.id.clone()], false)
        .unwrap();
    assert!(ctx.ade_folder_session_ids(&ws_a).is_empty());
    assert_eq!(ctx.ade_folder_session_ids(&ws_b), vec![s4]);

    // Removing project cleans up its curated entry
    assert!(ctx.remove_project(&ws_b));
    assert!(ctx.ade_folder_session_ids(&ws_b).is_empty());
}

#[test]
fn ade_curated_hydrates_from_sqlite_pref_on_startup() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let store = Arc::new(AexusStore::open_in_memory().unwrap());
    let ws_id = WorkspaceId::new("ws-hydrated");
    let mut persisted = HashMap::new();
    persisted.insert(
        ws_id.as_str().to_owned(),
        vec!["sess-alpha".to_owned(), "sess-beta".to_owned()],
    );
    store
        .set_pref(ADE_CURATED_SESSIONS_PREF_KEY, &persisted)
        .unwrap();

    let (refresh_tx, _) = broadcast::channel(32);
    let ctx = WorkbenchContext::new(WorkbenchContextInit {
        store,
        doc_store: Arc::new(DocumentStore::new()),
        remote_service: Arc::new(RemoteService::default()),
        terminal_registry: Arc::new(RwLock::new(TerminalRegistry::new())),
        session_manager: Arc::new(SessionManager::new()),
        surface_host: Arc::new(Mutex::new(SurfaceHost::with_builtins())),
        review_basket: Arc::new(RwLock::new(ReviewBasket::new())),
        multibuffer: Arc::new(RwLock::new(None)),
        layout: Arc::new(RwLock::new(AppLayoutState::default())),
        workspaces: Arc::new(RwLock::new(Vec::new())),
        active_workspace: Arc::new(RwLock::new(None)),
        active_host: Arc::new(RwLock::new(HostId::local())),
        focus_editor_seq: Arc::new(AtomicU64::new(0)),
        jump_to_line_request: Arc::new(RwLock::new(None)),
        refresh_tx,
        tokio_rt: rt.handle().clone(),
        initial_pending_jump_col: None,
    });

    assert_eq!(
        ctx.ade_folder_session_ids(&ws_id),
        vec![SessionId::new("sess-alpha"), SessionId::new("sess-beta")]
    );
}
