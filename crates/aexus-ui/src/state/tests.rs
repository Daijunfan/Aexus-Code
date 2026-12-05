//! Unit tests verifying `crate::state::*` invariants: zero global side-table cross-talk,
//! navigation & closed-tab stacks, unified center tab drag-reordering, Structural Fix #1/#2,
//! workspace lifecycle, session Rename / Soft-Hide+Undo / Restore / Permanent Delete + Tombstone,
//! Active Sessions aggregation, and `UiInspectSnapshot` + `UiBoundsRegistry`.

use std::path::{Path, PathBuf};

use aexus_contract::{
    ActiveSessionActivity, CenterViewKind, EngineKind, HostId, PanelId, ResourceId, SessionId,
    SessionRuntimeMode, ThemeKind, TerminalKind, UiBoundsRect, WorkbenchMode, WorkspaceId,
};
use aexus_session::CreateSessionParams;
use aexus_terminal::SpawnTerminalRequest;
use gpui::{Bounds, Point, Size, px};

use super::*;

#[test]
fn cursor_status_labels_and_git_branch_detection() {
    let status = CursorStatus::default();
    assert_eq!(status.cursor_label(), "Ln 1, Col 1");
    assert_eq!(status.indent_label(), "Spaces: 4");

    let multi = CursorStatus {
        line: 9,
        col: 3,
        selection_chars: 14,
        selection_count: 3,
        indent_spaces: 2,
        indent_use_tabs: true,
        ..CursorStatus::default()
    };
    assert_eq!(multi.cursor_label(), "3 selections (14 selected)");
    assert_eq!(multi.indent_label(), "Tab Size: 2");

    // Delegates cleanly to `aexus_fs::git::detect_git_branch`.
    let repo_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let branch = detect_git_branch(repo_dir);
    assert!(!branch.is_empty(), "expected non-empty git branch for repo");
}

#[test]
fn navigation_history_dedups_and_caps_entries() {
    let mut nav = NavigationHistory::with_capacity(3);
    assert!(!nav.can_go_back());
    assert!(!nav.can_go_forward());

    let a1 = NavLocation::File {
        path: PathBuf::from("/tmp/a.rs"),
        line_1based: Some(10),
        col_1based: Some(1),
    };
    let a_near = NavLocation::File {
        path: PathBuf::from("/tmp/a.rs"),
        line_1based: Some(12),
        col_1based: Some(1),
    };
    // Within 5-line threshold -> coalesced / ignored
    nav.record_transition(a1.clone(), &a_near);
    assert!(!nav.can_go_back());

    let b = NavLocation::File {
        path: PathBuf::from("/tmp/b.rs"),
        line_1based: Some(1),
        col_1based: Some(1),
    };
    let c = NavLocation::Special(CenterViewKind::CloudHosts);
    let d = NavLocation::Special(CenterViewKind::Multibuffer);
    let e = NavLocation::Special(CenterViewKind::Session {
        session_id: SessionId::new("s-1"),
    });

    nav.record_transition(a1.clone(), &b);
    nav.record_transition(b.clone(), &c);
    nav.record_transition(c.clone(), &d);
    nav.record_transition(d.clone(), &e);
    assert_eq!(nav.back_len(), 3, "history capped at 3 entries");

    assert_eq!(nav.go_back(Some(e.clone())), Some(d.clone()));
    assert!(nav.can_go_forward());
    assert_eq!(nav.go_forward(Some(d)), Some(e));
    assert!(!nav.can_go_forward());
}

#[test]
fn closed_tab_stack_dedups_caps_and_scrubs_deleted_sessions() {
    let mut stack = ClosedTabStack::with_capacity(3);
    let r1 = ResourceId::local("/tmp/one.rs");
    let r2 = ResourceId::remote("prod-1", "/srv/two.rs");
    let s1 = SessionId::new("sess-a");
    let s2 = SessionId::new("sess-b");

    stack.push_resource(r1.clone());
    stack.push_resource(r2.clone());
    stack.push_special(CenterViewKind::Session {
        session_id: s1.clone(),
    });
    stack.push_special(CenterViewKind::Session {
        session_id: s2.clone(),
    });
    assert_eq!(stack.len(), 3);

    // Deleting s2 permanently scrubs it from the reopen stack
    stack.remove_session(&s2);
    assert_eq!(stack.len(), 2);
    assert_eq!(stack.pop_resource(), Some(r2));
    assert_eq!(
        stack.pop(),
        Some(ClosedTabEntry::Special(CenterViewKind::Session {
            session_id: s1
        }))
    );
}

#[test]
fn unified_center_tabs_reorder_code_and_agent_pty_tabs_seamlessly() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());

    let doc1 = ctx.open_untitled_tab();
    let doc2 = ctx.open_untitled_tab();
    let sid = SessionId::new("sess-vis09");
    ctx.open_special_tab(CenterViewKind::Session {
        session_id: sid.clone(),
    });
    ctx.open_special_tab(CenterViewKind::CloudHosts);

    assert_eq!(
        ctx.center_tabs(),
        vec![
            CenterTabEntry::Document(doc1.clone()),
            CenterTabEntry::Document(doc2.clone()),
            CenterTabEntry::session(sid.clone()),
            CenterTabEntry::Special(CenterViewKind::CloudHosts),
        ]
    );

    // Drag Agent PTY tab (index 2) to index 0 (before code tabs — VIS-09!)
    assert!(ctx.reorder_center_tab(2, 0));
    assert_eq!(
        ctx.center_tabs(),
        vec![
            CenterTabEntry::session(sid.clone()),
            CenterTabEntry::Document(doc1.clone()),
            CenterTabEntry::Document(doc2.clone()),
            CenterTabEntry::Special(CenterViewKind::CloudHosts),
        ]
    );

    // Drag CloudHosts (index 3) between doc1 and doc2 (index 2)
    assert!(ctx.reorder_center_tab(3, 2));
    assert_eq!(
        ctx.center_tabs(),
        vec![
            CenterTabEntry::session(sid.clone()),
            CenterTabEntry::Document(doc1.clone()),
            CenterTabEntry::Special(CenterViewKind::CloudHosts),
            CenterTabEntry::Document(doc2.clone()),
        ]
    );

    // Closing CloudHosts falls back cleanly to its neighbor (doc2)
    assert!(ctx.close_center_tab(&CenterTabEntry::Special(CenterViewKind::CloudHosts)));
    assert_eq!(ctx.active_center_view(), CenterViewKind::Editor);
    assert_eq!(ctx.doc_store.active_document(), Some(doc2));
}

#[test]
fn structural_fix_1_mode_memory_and_fix_2_right_panel_clamp_and_zoom() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());

    // Collapse left sidebar in IDE mode; switch to ADE and back — MUST stay collapsed!
    assert_eq!(ctx.mode(), WorkbenchMode::Ide);
    ctx.set_panel_open(PanelId::Left, false);
    assert!(!ctx.layout_state().ide.left_open);

    ctx.set_mode(WorkbenchMode::Ade);
    assert_eq!(ctx.mode(), WorkbenchMode::Ade);
    assert!(ctx.layout_state().ade.left_open);

    ctx.set_mode(WorkbenchMode::Ide);
    assert!(
        !ctx.layout_state().ide.left_open,
        "Structural Fix #1: IDE left sidebar must NOT force-open on mode switch"
    );

    // Structural Fix #2: manual right panel resize is preserved across toggle close/open
    ctx.report_window_size(1440.0, 900.0);
    ctx.set_panel_width(PanelId::Right, 720.0, true);
    assert_eq!(ctx.layout_state().active_memory().right_width, 720.0);
    assert!(ctx.layout_state().active_memory().right_user_resized);
    ctx.toggle_panel(PanelId::Right);
    ctx.toggle_panel(PanelId::Right);
    assert_eq!(ctx.layout_state().active_memory().right_width, 720.0);

    // Zoom percent + theme + activity bar
    assert_eq!(ctx.zoom_percent(), 100);
    assert_eq!(ctx.zoom_in(), 110);
    assert_eq!(ctx.zoom_out(), 100);
    assert_eq!(ctx.set_zoom_percent(140), 140);
    assert_eq!(ctx.zoom_reset(), 100);

    ctx.set_theme(ThemeKind::Light);
    assert_eq!(ctx.theme_kind(), ThemeKind::Light);
    ctx.set_ide_left_view(LeftIdeView::Search);
    assert_eq!(ctx.ide_left_view(), LeftIdeView::Search);
    ctx.set_ade_left_view(LeftAdeView::CloudHosts);
    assert_eq!(ctx.ade_left_view(), LeftAdeView::CloudHosts);
    assert!(ctx.activity_bar_visible());
    ctx.set_activity_bar_visible(false);
    assert!(!ctx.activity_bar_visible());
}

#[test]
fn zero_global_state_isolation_between_multiple_workbench_contexts() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx_a = WorkbenchContext::for_test(rt.handle().clone());
    let ctx_b = WorkbenchContext::for_test(rt.handle().clone());

    ctx_a.set_status_notice("Only A", false);
    ctx_a.set_bottom_panel_tab(BottomPanelTab::Output);
    ctx_a.push_output_log("git", "status ok");
    ctx_a.request_find_in_folder("crates/aexus-ui".to_owned());

    assert!(ctx_b.status_notice().is_none());
    assert_eq!(ctx_b.bottom_panel_tab(), BottomPanelTab::Terminal);
    assert!(ctx_b.output_logs().is_empty());
    assert!(ctx_b.take_pending_find_in_folder().is_none());
    assert_eq!(
        ctx_a.take_pending_find_in_folder().as_deref(),
        Some("crates/aexus-ui")
    );
}

#[test]
fn workspace_add_rename_reorder_collapse_focus_and_remove() {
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

    // Rename & collapse
    let renamed = ctx.rename_project(&ws_a, "Alpha Prime".to_owned()).unwrap();
    assert_eq!(renamed.name, "Alpha Prime");
    assert!(ctx.set_workspace_collapsed(&ws_a, true));
    assert!(ctx.is_workspace_collapsed(&ws_a));

    // Reorder [ws_b, ws_a]
    assert!(ctx.reorder_projects(vec![ws_b.clone(), ws_a.clone()]));
    let ids: Vec<WorkspaceId> = ctx.workspaces().into_iter().map(|w| w.id).collect();
    assert_eq!(ids, vec![ws_b.clone(), ws_a.clone()]);

    // Focus / Unfocus / Forward
    assert!(ctx.set_focused_workspace(Some(ws_a.clone())));
    assert_eq!(ctx.visible_workspaces().len(), 1);
    assert_eq!(ctx.focused_workspace_id(), Some(ws_a.clone()));
    assert!(ctx.set_focused_workspace(None));
    assert!(ctx.can_go_forward_workspace());
    assert!(ctx.go_forward_workspace());
    assert_eq!(ctx.focused_workspace_id(), Some(ws_a.clone()));

    // Remove clears focus cleanly
    assert!(ctx.remove_project(&ws_a));
    assert!(ctx.focused_workspace_id().is_none());
    assert_eq!(ctx.workspaces().len(), 1);
}

#[test]
fn session_lifecycle_rename_hide_undo_restore_and_permanent_delete_with_tombstone() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());

    let ws_id = ctx
        .add_project(
            ResourceId::remote(HostId::new("dev-box"), "/srv/repo"),
            Some("Repo".to_owned()),
        )
        .unwrap();

    let s1 = ctx.block_on_rt(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Claude,
        model: None,
        effort: None,
        host: HostId::new("dev-box"),
        cwd: "/srv/repo".to_owned(),
        title: Some("Original Title".to_owned()),
    }));
    ctx.store.upsert_session(&s1).unwrap();
    ctx.assign_session_workspace(&s1.id, Some(ws_id.clone()))
        .unwrap();

    // 1. Rename + reset
    let renamed = ctx
        .rename_session(&s1.id, "Auth Refactor".to_owned(), false)
        .unwrap();
    assert_eq!(renamed.effective_title(), "Auth Refactor");
    assert_eq!(
        ctx.store
            .get_session_override(&s1.id)
            .unwrap()
            .unwrap()
            .custom_title
            .as_deref(),
        Some("Auth Refactor")
    );

    // 2. Pin
    let pinned = ctx.pin_session(&s1.id, true).unwrap();
    assert!(pinned.pinned);

    // 3. Soft-Hide -> persists hidden, sets Undo + Restore toast!
    let hidden = ctx.hide_session(&s1.id, Some(ws_id.clone())).unwrap();
    assert!(hidden.hidden);
    let notice = ctx.status_notice().expect("soft-remove toast must be set");
    assert!(notice.message.contains("Auth Refactor"));
    assert!(notice.message.contains("Repo"));
    assert_eq!(notice.undo_label.as_deref(), Some("Undo"));
    assert_eq!(notice.secondary_label.as_deref(), Some("Restore…"));

    // Clicking [Undo] on the toast restores the session!
    assert!(ctx.trigger_status_notice_action(false));
    let restored = ctx.block_on_rt(ctx.session_manager.get(&s1.id)).unwrap();
    assert!(!restored.hidden);
    assert!(ctx.status_notice().is_none());

    // Hide again and test restore_all_hidden
    ctx.hide_session(&s1.id, Some(ws_id.clone())).unwrap();
    let all_restored = ctx.restore_all_hidden(Some(ws_id)).unwrap();
    assert!(all_restored.contains(&s1.id));

    // 4. Permanent Delete -> removes session & writes persistent SQLite tombstone
    ctx.delete_session_permanently(&s1.id, false).unwrap();
    assert!(ctx.block_on_rt(ctx.session_manager.get(&s1.id)).is_none());
    assert!(ctx.store.is_session_tombstoned(&s1.id).unwrap());
}

#[test]
fn active_sessions_aggregation_and_inspect_snapshot_with_bounds() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());

    let s1 = ctx.block_on_rt(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Codex,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: "/tmp".to_owned(),
        title: Some("Codex Worker".to_owned()),
    }));

    // Spawn a harmless short-lived echo PTY tagged as AgentSession to test canonical merge
    let spawned = ctx
        .terminal_registry
        .write()
        .unwrap()
        .spawn(SpawnTerminalRequest {
            host: HostId::local(),
            cwd: Some("/tmp".to_owned()),
            title: Some("Codex Worker".to_owned()),
            program_override: Some(("/bin/sh".to_owned(), vec!["-c".to_owned(), "sleep 2".to_owned()])),
            kind: TerminalKind::AgentSession {
                session_id: s1.id.clone(),
                engine: EngineKind::Codex,
            },
            ..Default::default()
        })
        .unwrap();

    // Open session tab in center without respawning (must reuse `spawned.id`)
    let reused_tid = ctx.open_or_focus_agent_session_tab(s1.id.clone()).unwrap();
    assert_eq!(reused_tid, spawned.id);

    let active = ctx.list_active_sessions();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].session_id, s1.id);
    assert_eq!(active[0].runtime_mode, SessionRuntimeMode::NativePty);
    assert!(active[0].open_in_center_tab);
    assert!(active[0].is_focused);
    assert!(matches!(
        active[0].activity,
        ActiveSessionActivity::Starting
            | ActiveSessionActivity::Streaming
            | ActiveSessionActivity::WaitingInput
    ));

    // Record live GPUI bounds & inspect snapshot
    ctx.bounds_registry.record_bounds(
        "ade-add-project-btn",
        Bounds {
            origin: Point {
                x: px(160.0),
                y: px(44.0),
            },
            size: Size {
                width: px(96.0),
                height: px(22.0),
            },
        },
    );
    let snap = ctx.build_inspect_snapshot(true);
    assert_eq!(snap.zoom_percent, 100);
    assert_eq!(snap.focused_selector.as_deref(), Some("agent-pty-tab"));
    assert_eq!(snap.active_session_ids, vec![s1.id.clone()]);
    assert_eq!(
        snap.bounds.get("ade-add-project-btn"),
        Some(&UiBoundsRect {
            x: 160.0,
            y: 44.0,
            width: 96.0,
            height: 22.0,
        })
    );
    assert!(ctx.build_inspect_snapshot(false).bounds.is_empty());

    // Cleanly terminate PTY without deleting session history
    ctx.terminate_session_pty(&s1.id).unwrap();
    assert!(ctx.list_active_sessions().is_empty());
    assert!(ctx.block_on_rt(ctx.session_manager.get(&s1.id)).is_some());
}

#[test]
fn c1_center_tab_switches_always_clear_active_center_session() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());

    let doc_id = ctx.open_untitled_tab();
    let sid = SessionId::new("ext:dsh:c1-trap-check");
    ctx.open_special_tab(CenterViewKind::Session {
        session_id: sid.clone(),
    });
    assert_eq!(ctx.active_center_session(), Some(sid.clone()));
    assert_eq!(
        ctx.ui_state.read().unwrap().active_center_session,
        Some(sid.clone())
    );

    // Switching to CloudHosts clears active_center_session
    ctx.open_cloud_hosts_tab();
    assert_eq!(ctx.active_center_view(), CenterViewKind::CloudHosts);
    assert_eq!(ctx.active_center_session(), None);
    assert_eq!(ctx.ui_state.read().unwrap().active_center_session, None);

    // Back to session, then switch via activate_center_tab(Document) -> clears cleanly
    ctx.open_special_tab(CenterViewKind::Session {
        session_id: sid.clone(),
    });
    assert_eq!(ctx.active_center_session(), Some(sid.clone()));
    assert!(ctx.activate_center_tab(&CenterTabEntry::Document(doc_id)));
    assert_eq!(ctx.active_center_view(), CenterViewKind::Editor);
    assert_eq!(ctx.active_center_session(), None);
    assert_eq!(ctx.ui_state.read().unwrap().active_center_session, None);

    // Back to session, then open_diff_tab & set_center_view(Editor) & activate_editor_view
    ctx.set_center_view(CenterViewKind::Session {
        session_id: sid.clone(),
    });
    assert_eq!(ctx.active_center_session(), Some(sid.clone()));
    ctx.open_diff_tab();
    assert_eq!(ctx.active_center_view(), CenterViewKind::Multibuffer);
    assert_eq!(ctx.ui_state.read().unwrap().active_center_session, None);

    ctx.set_center_view(CenterViewKind::Session {
        session_id: sid.clone(),
    });
    ctx.set_center_view(CenterViewKind::Editor);
    assert_eq!(ctx.active_center_view(), CenterViewKind::Editor);
    assert_eq!(ctx.ui_state.read().unwrap().active_center_session, None);

    ctx.set_center_view(CenterViewKind::Session { session_id: sid });
    ctx.activate_editor_view();
    assert_eq!(ctx.active_center_view(), CenterViewKind::Editor);
    assert_eq!(ctx.ui_state.read().unwrap().active_center_session, None);
}

#[test]
fn c2_c3_workbench_overlay_and_c5_activity_bar_events_and_c11_private_tmp_matching() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());
    let mut rx = ctx.subscribe_ui_events();

    // WorkbenchOverlay open / read / close emit LayoutChanged
    assert!(ctx.workbench_overlay().is_none());
    ctx.open_workbench_overlay(WorkbenchOverlay::AddRemoteProjectModal);
    assert_eq!(
        ctx.workbench_overlay(),
        Some(WorkbenchOverlay::AddRemoteProjectModal)
    );
    ctx.close_workbench_overlay();
    assert!(ctx.workbench_overlay().is_none());

    // C-5: set_ide_left_view & set_ade_left_view emit BOTH ActivityBarChanged & LayoutChanged
    while rx.try_recv().is_ok() {}
    ctx.set_ide_left_view(LeftIdeView::SourceControl);
    let mut saw_ab = false;
    let mut saw_layout = false;
    while let Ok(ev) = rx.try_recv() {
        if ev == UiRefreshEvent::ActivityBarChanged {
            saw_ab = true;
        }
        if ev == UiRefreshEvent::LayoutChanged {
            saw_layout = true;
        }
    }
    assert!(saw_ab && saw_layout);

    // C-11: macOS `/tmp` <-> `/private/tmp` & `/var` <-> `/private/var` workspace resolution
    let ws = aexus_contract::WorkspaceFolder {
        id: WorkspaceId::new("ws-carbon-proj2"),
        name: "carbon-proj2".to_owned(),
        root: ResourceId::local("/private/tmp/aexus-carbon-proj2"),
        active: true,
        added_at_ms: 0,
    };
    ctx.workspaces.write().unwrap().push(ws);

    let matched_exact =
        ctx.resolve_workspace_for_session(&HostId::local(), "/tmp/aexus-carbon-proj2", None);
    assert_eq!(
        matched_exact.as_ref().map(|w| w.name.as_str()),
        Some("carbon-proj2")
    );
    let matched_nested = ctx.resolve_workspace_for_session(
        &HostId::local(),
        "/tmp/aexus-carbon-proj2/src/nested",
        None,
    );
    assert_eq!(
        matched_nested.as_ref().map(|w| w.name.as_str()),
        Some("carbon-proj2")
    );
    assert!(workspace_focus::cwd_belongs_to_root(
        "/var/folders/ab/proj/sub",
        "/private/var/folders/ab/proj"
    ));
}

#[test]
fn r2_1_scm_focus_preserves_source_control_view_without_bouncing_to_explorer() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());

    assert_eq!(ctx.mode(), WorkbenchMode::Ide);
    assert_eq!(ctx.ide_left_view(), LeftIdeView::Explorer);
    let exp_before = ctx.focus_explorer_seq();
    let scm_before = ctx.focus_scm_seq();

    // Selecting Source Control and requesting SCM focus must bump ONLY `focus_scm_seq`.
    ctx.set_ide_left_view(LeftIdeView::SourceControl);
    ctx.request_scm_focus();
    assert_eq!(ctx.ide_left_view(), LeftIdeView::SourceControl);
    assert_eq!(ctx.focus_scm_seq(), scm_before + 1);
    assert_eq!(ctx.focus_explorer_seq(), exp_before);

    // `request_focus(FocusTarget::LeftSidebar)` in IDE SourceControl must also route to SCM.
    ctx.request_focus(FocusTarget::LeftSidebar);
    assert_eq!(ctx.ide_left_view(), LeftIdeView::SourceControl);
    assert_eq!(ctx.focus_scm_seq(), scm_before + 2);
    assert_eq!(ctx.focus_explorer_seq(), exp_before);
}

#[test]
fn r3_1_ade_single_click_keeps_sidebar_focus_until_explicit_pty_focus() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());

    let sess = ctx.block_on_rt(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Codex,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: "/tmp".to_owned(),
        title: Some("Original Session Title".to_owned()),
    }));

    let spawned = ctx
        .terminal_registry
        .write()
        .unwrap()
        .spawn(SpawnTerminalRequest {
            host: HostId::local(),
            cwd: Some("/tmp".to_owned()),
            title: Some("Original Session Title".to_owned()),
            program_override: Some((
                "/bin/sh".to_owned(),
                vec!["-c".to_owned(), "sleep 2".to_owned()],
            )),
            kind: TerminalKind::AgentSession {
                session_id: sess.id.clone(),
                engine: EngineKind::Codex,
            },
            ..Default::default()
        })
        .unwrap();

    // Simulate ADE Left Sidebar single-click: keep focus in LeftSidebar so `F2` / `↑` / `↓` / `⌘⌫`
    // stay in `SidebarView` and NEVER leak `^[OQ` into the live coding agent PTY.
    ctx.set_focused_target(FocusTarget::LeftSidebar);
    let seq_before = ctx.focus_agent_pty_seq();
    let tid = ctx.open_agent_session_tab_keep_focus(sess.id.clone()).unwrap();
    assert_eq!(tid, spawned.id);
    assert_eq!(
        ctx.active_center_view(),
        CenterViewKind::Session {
            session_id: sess.id.clone()
        }
    );
    assert_eq!(ctx.active_center_session(), Some(sess.id.clone()));
    assert_eq!(ctx.focused_target(), FocusTarget::LeftSidebar);
    assert_eq!(ctx.focus_agent_pty_seq(), seq_before);

    // Inline CJK + ASCII rename works cleanly while sidebar holds focus.
    ctx.rename_session(&sess.id, "Auth Refactor 鉴权重构".to_owned(), false)
        .unwrap();
    let renamed = ctx.block_on_rt(ctx.session_manager.get(&sess.id)).unwrap();
    assert_eq!(renamed.effective_title(), "Auth Refactor 鉴权重构");

    // Double-click or `Enter` explicitly focuses the live Agent PTY tab canvas.
    let tid2 = ctx.open_or_focus_agent_session_tab(sess.id.clone()).unwrap();
    assert_eq!(tid2, spawned.id);
    assert_eq!(ctx.focused_target(), FocusTarget::AgentPtyTab);
    assert_eq!(ctx.focus_agent_pty_seq(), seq_before + 1);

    ctx.terminate_session_pty(&sess.id).unwrap();
}

#[test]
fn select_workspace_and_session_order_and_batch_ops() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());

    let ws_remote = ctx
        .add_project(
            ResourceId::remote(HostId::new("bupt208"), "/home/djf/repo"),
            Some("repo".to_owned()),
        )
        .unwrap();
    let local_dir = std::env::temp_dir().join(format!("aexus-sel-ws-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&local_dir);
    let ws_local = ctx.open_workspace_folder(&local_dir).unwrap();

    // Selecting remote project switches active_workspace and active_host
    assert!(ctx.select_workspace(&ws_remote));
    assert_eq!(ctx.active_workspace_id(), Some(ws_remote.clone()));
    assert_eq!(*ctx.active_host.read().unwrap(), HostId::new("bupt208"));
    assert!(!ctx.select_workspace(&WorkspaceId::new("ws-nonexistent")));

    // Selecting local project switches active_host back to local
    assert!(ctx.select_workspace(&ws_local));
    assert_eq!(ctx.active_workspace_id(), Some(ws_local.clone()));
    assert!(ctx.active_host.read().unwrap().is_local());

    // Custom session ordering (single + multi-drag)
    let (a, b, c) = (SessionId::new("s-a"), SessionId::new("s-b"), SessionId::new("s-c"));
    let vis = vec![a.clone(), b.clone(), c.clone()];
    assert!(ctx.reorder_sessions_in_scope("scope-1", &vis, std::slice::from_ref(&c), &a));
    assert_eq!(ctx.session_order_for_scope("scope-1"), vec![c.clone(), a.clone(), b.clone()]);
    assert!(ctx.reorder_sessions_in_scope("scope-1", &vis, &[c.clone(), a.clone()], &b));
    assert_eq!(ctx.session_order_for_scope("scope-1"), vec![b.clone(), c.clone(), a.clone()]);
    assert!(!ctx.reorder_sessions_in_scope("scope-1", &vis, std::slice::from_ref(&b), &b));

    // Batch hide + batch permanent delete
    let s1 = ctx.block_on_rt(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Claude, model: None, effort: None,
        host: HostId::local(), cwd: "/tmp".to_owned(), title: Some("S1".to_owned()),
    }));
    let s2 = ctx.block_on_rt(ctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Codex, model: None, effort: None,
        host: HostId::local(), cwd: "/tmp".to_owned(), title: Some("S2".to_owned()),
    }));
    assert_eq!(ctx.hide_sessions_batch(&[s1.id.clone(), s2.id.clone()], None).unwrap(), 2);
    assert_eq!(ctx.delete_sessions_permanently_batch(&[s1.id.clone(), s2.id.clone()], false).unwrap(), 2);
    assert!(ctx.block_on_rt(ctx.session_manager.get(&s1.id)).is_none());
    let _ = std::fs::remove_dir_all(&local_dir);
}

#[test]
fn multi_engine_local_and_remote_live_sessions_merge_with_pid_and_refresh_signals() {
    use aexus_contract::{SessionState, WorkspaceFolder};
    use aexus_session::{
        DiscoveredSession, LocalLiveSessionActivity, RemoteLiveSessionActivity,
        discovered_session_id, discovered_session_id_for_host,
    };

    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());

    let local_ws = WorkspaceFolder {
        id: WorkspaceId::new("ws-local-bot"),
        name: "Aexus-Bot".to_owned(),
        root: ResourceId::local("/tmp/aexus-v4-bot"),
        active: true,
        added_at_ms: 1_000,
    };
    let remote_host = HostId::new("bupt208");
    let remote_ws = WorkspaceFolder {
        id: WorkspaceId::new("ws-remote-lab"),
        name: "Turing-Lab".to_owned(),
        root: ResourceId::remote(remote_host.clone(), "/home/djf/lab"),
        active: false,
        added_at_ms: 1_000,
    };
    ctx.workspaces
        .write()
        .unwrap()
        .extend([local_ws.clone(), remote_ws.clone()]);

    let agy_ext = "00000000-aaaa-4bbb-8ccc-111111111111";
    let codex_ext = "00000000-dddd-4eee-8fff-222222222222";
    let claude_ext = "claude-turn-live-1";
    let opencode_ext = "ses_opencode_live_1";
    let pi_ext = "eb771122-3344-5566-7788-99aabbccddee";

    assert!(ctx.block_on_rt(ctx.session_manager.set_local_external_activity(vec![
        LocalLiveSessionActivity {
            session: DiscoveredSession {
                engine: EngineKind::Antigravity,
                external_session_id: agy_ext.to_owned(),
                title: "Antigravity Cascade".to_owned(),
                cwd: "/tmp/aexus-v4-bot".to_owned(),
                created_at_ms: 10_000,
                updated_at_ms: 91_000,
                source_path: None,
            },
            pid: Some(15116),
            last_activity_at_ms: 96_000,
        },
        LocalLiveSessionActivity {
            session: DiscoveredSession {
                engine: EngineKind::Codex,
                external_session_id: codex_ext.to_owned(),
                title: "Codex AppServer Turn".to_owned(),
                cwd: "/tmp/aexus-v4-bot/crates".to_owned(),
                created_at_ms: 10_000,
                updated_at_ms: 92_000,
                source_path: None,
            },
            pid: Some(97576),
            last_activity_at_ms: 97_000,
        },
        LocalLiveSessionActivity {
            session: DiscoveredSession {
                engine: EngineKind::Claude,
                external_session_id: claude_ext.to_owned(),
                title: "Claude Streaming".to_owned(),
                cwd: "/tmp/aexus-v4-bot".to_owned(),
                created_at_ms: 10_000,
                updated_at_ms: 90_000,
                source_path: None,
            },
            pid: Some(24680),
            last_activity_at_ms: 95_000,
        },
        LocalLiveSessionActivity {
            session: DiscoveredSession {
                engine: EngineKind::Opencode,
                external_session_id: opencode_ext.to_owned(),
                title: "OpenCode Worker".to_owned(),
                cwd: "/tmp/aexus-v4-bot".to_owned(),
                created_at_ms: 10_000,
                updated_at_ms: 88_000,
                source_path: None,
            },
            pid: Some(33110),
            last_activity_at_ms: 93_000,
        },
        LocalLiveSessionActivity {
            session: DiscoveredSession {
                engine: EngineKind::Pi,
                external_session_id: pi_ext.to_owned(),
                title: "Pi Agent".to_owned(),
                cwd: "/tmp/aexus-v4-bot".to_owned(),
                created_at_ms: 10_000,
                updated_at_ms: 87_000,
                source_path: None,
            },
            pid: Some(44220),
            last_activity_at_ms: 92_500,
        },
    ])));

    assert!(ctx.block_on_rt(ctx.session_manager.update_remote_live_activity(
        &remote_host,
        vec![
            RemoteLiveSessionActivity {
                session: DiscoveredSession {
                    engine: EngineKind::Claude,
                    external_session_id: "remote-claude-gpu".to_owned(),
                    title: "GPU Eval Run".to_owned(),
                    cwd: "/home/djf/lab/exp1".to_owned(),
                    created_at_ms: 10_000,
                    updated_at_ms: 94_000,
                    source_path: None,
                },
                pid: Some(77881),
                last_activity_at_ms: 99_000,
            },
            RemoteLiveSessionActivity {
                session: DiscoveredSession {
                    engine: EngineKind::Kilo,
                    external_session_id: "ses_remote_kilo".to_owned(),
                    title: "Remote Kilo Task".to_owned(),
                    cwd: "/home/djf/lab".to_owned(),
                    created_at_ms: 10_000,
                    updated_at_ms: 93_000,
                    source_path: None,
                },
                pid: Some(88992),
                last_activity_at_ms: 98_000,
            },
        ],
    )));

    let cached = ctx.refresh_cached_sessions();
    assert_eq!(cached.len(), 7);
    let agy_sid = discovered_session_id(EngineKind::Antigravity, agy_ext);
    let agy_cached = cached.iter().find(|s| s.id == agy_sid).unwrap();
    assert_eq!(agy_cached.state, SessionState::Running);
    assert_eq!(agy_cached.pid, Some(15116));
    assert_eq!(agy_cached.last_activity_at_ms, Some(96_000));

    let active = ctx.list_active_sessions();
    assert_eq!(active.len(), 7);
    // Highest last_activity_at_ms (99_000 on remote Claude) sorts first within Streaming tier.
    let remote_claude_sid =
        discovered_session_id_for_host(&remote_host, EngineKind::Claude, "remote-claude-gpu");
    assert_eq!(active[0].session_id, remote_claude_sid);
    assert_eq!(active[0].activity, ActiveSessionActivity::Streaming);
    assert_eq!(active[0].pid, Some(77881));
    assert_eq!(active[0].workspace_id, Some(remote_ws.id.clone()));
    assert_eq!(active[0].workspace_name.as_deref(), Some("Turing-Lab"));
    assert!(active[0].externally_managed);
    assert!(active[0].unread_output);

    let agy_active = active.iter().find(|s| s.session_id == agy_sid).unwrap();
    assert_eq!(agy_active.activity, ActiveSessionActivity::Streaming);
    assert_eq!(agy_active.pid, Some(15116));
    assert_eq!(agy_active.workspace_id, Some(local_ws.id.clone()));
    assert_eq!(agy_active.workspace_name.as_deref(), Some("Aexus-Bot"));
    assert!(agy_active.externally_managed);
    assert!(agy_active.unread_output);

    let ws_items = ctx.workspace_list_items(&active);
    assert_eq!(ws_items[0].active_session_count, 5);
    assert_eq!(ws_items[1].active_session_count, 2);

    // Lifecycle mutations (rename / pin / hide / restore / assign_workspace) emit both
    // SessionChanged and ActiveSessionsChanged cleanly.
    let mut rx = ctx.subscribe_ui_events();
    ctx.rename_session(&agy_sid, "Antigravity Custom".to_owned(), false)
        .unwrap();
    let mut saw_sess = false;
    let mut saw_act = false;
    while let Ok(ev) = rx.try_recv() {
        saw_sess |= ev == UiRefreshEvent::SessionChanged;
        saw_act |= ev == UiRefreshEvent::ActiveSessionsChanged;
    }
    assert!(saw_sess && saw_act);

    ctx.hide_session(&agy_sid, Some(local_ws.id.clone())).unwrap();
    assert!(
        ctx.list_active_sessions()
            .iter()
            .all(|s| s.session_id != agy_sid),
        "soft-hidden external session must be filtered from Active Sessions until restored"
    );
    ctx.restore_session(&agy_sid).unwrap();
    assert!(
        ctx.list_active_sessions()
            .iter()
            .any(|s| s.session_id == agy_sid && s.pid == Some(15116))
    );
}

#[test]
fn remote_host_uuid_and_alias_resolve_same_workspace_and_deduplicate_active_sessions() {
    use aexus_contract::{HostSource, HostSpec, OsKind};
    use aexus_session::{DiscoveredSession, RemoteLiveSessionActivity};

    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());
    let canonical_id = HostId::new("2464bb6e-1111-4222-8333-abcdef123456");
    let alias_id = HostId::new("bupt208");

    ctx.session_manager.register_host_spec(HostSpec {
        id: canonical_id.clone(),
        alias: "bupt208".to_owned(),
        name: "BUPT 208 GPU".to_owned(),
        hostname: "10.112.208.1".to_owned(),
        port: 22,
        user: Some("djf".to_owned()),
        identity_file: None,
        os: OsKind::Ubuntu,
        default_dir: Some("/home/djf/Turing".to_owned()),
        source: HostSource::User,
        proxy_jump: None,
    });

    // Opening via alias canonicalizes workspace root host to HostSpec::id and deduplicates re-opens.
    let ws_id = ctx
        .open_remote_workspace_folder(alias_id.clone(), "/home/djf/Turing", Some("Turing".to_owned()))
        .expect("open remote workspace via alias");
    let ws_id_again = ctx
        .open_remote_workspace_folder(canonical_id.clone(), "/home/djf/Turing", None)
        .expect("re-open remote workspace via canonical UUID");
    assert_eq!(ws_id, ws_id_again);
    assert_eq!(ctx.workspaces().len(), 1);
    assert_eq!(ctx.workspaces()[0].root.host, canonical_id);

    // A live session probed under legacy alias `"bupt208"` resolves cleanly to the canonical workspace.
    let alias_live = vec![RemoteLiveSessionActivity {
        session: DiscoveredSession {
            engine: EngineKind::Claude,
            external_session_id: "00000000-7777-4888-9999-aaaaaaaaaaaa".to_owned(),
            title: "Remote Alias Turn".to_owned(),
            cwd: "/home/djf/Turing/exp1".to_owned(),
            created_at_ms: 120_000,
            updated_at_ms: 120_000,
            source_path: None,
        },
        pid: Some(42424),
        last_activity_at_ms: 125_000,
    }];
    assert!(
        ctx.block_on_rt(
            ctx.session_manager
                .update_remote_live_activity(&alias_id, alias_live)
        )
    );
    ctx.refresh_cached_sessions();

    let active = ctx.list_active_sessions();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].activity, ActiveSessionActivity::Streaming);
    assert_eq!(active[0].pid, Some(42424));
    assert_eq!(active[0].workspace_id, Some(ws_id.clone()));
    assert_eq!(active[0].workspace_name.as_deref(), Some("Turing"));

    let items = ctx.workspace_list_items(&active);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].active_session_count, 1);
}

#[test]
fn cline_vscode_global_storage_and_multi_engine_live_sessions_aggregate_cleanly() {
    use crate::state::webview_bridge::{
        WebviewHostBridge, WebviewTabStatus, WebviewViewportPayload,
    };
    use aexus_session::{DiscoveredSession, LocalLiveSessionActivity, discovered_session_id};
    use std::sync::Arc;

    struct DummyWebviewBridge;
    impl WebviewHostBridge for DummyWebviewBridge {
        fn open_session(
            &self,
            _sid: SessionId,
            _eng: EngineKind,
            _cwd: String,
            _ext: Option<String>,
            _title: String,
            _ro: bool,
            _remote_host: Option<super::RemoteWebviewHost>,
        ) {
        }
        fn sync_viewport(&self, _vp: WebviewViewportPayload) {}
        fn set_occluded(&self, _occ: bool) {}
        fn set_theme(&self, _tokens: aexus_design::ThemeTokens, _kind: aexus_contract::ThemeKind) {}
        fn set_workspace_folders(&self, _folders: Vec<(String, String)>) {}
        fn reload_session(&self, _sid: &SessionId) {}
        fn close_session(&self, _sid: &SessionId) {}
        fn session_status(&self, _sid: &SessionId) -> WebviewTabStatus {
            WebviewTabStatus::Idle
        }
        fn active_webview_session_ids(&self) -> Vec<SessionId> {
            Vec::new()
        }
        fn insert_composer_text(&self, _sid: &SessionId, _text: &str) -> bool {
            false
        }
    }

    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = WorkbenchContext::for_test(rt.handle().clone());
    ctx.set_webview_bridge(Arc::new(DummyWebviewBridge));

    let vscode_cline_path = "/Users/test/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/tasks/1760000001/ui_messages.json";
    ctx.block_on_rt(ctx.session_manager.set_local_external_activity(vec![
        LocalLiveSessionActivity {
            session: DiscoveredSession {
                engine: EngineKind::Cline,
                external_session_id: "1760000001".to_owned(),
                title: "VS Code Cline Task".to_owned(),
                cwd: "/tmp/proj-cline".to_owned(),
                created_at_ms: 10_000,
                updated_at_ms: 20_000,
                source_path: Some(std::path::PathBuf::from(vscode_cline_path)),
            },
            pid: Some(50001),
            last_activity_at_ms: 25_000,
        },
        LocalLiveSessionActivity {
            session: DiscoveredSession {
                engine: EngineKind::Antigravity,
                external_session_id: "6c5963a0-d442-4558-ac38-0679cf97f1fa".to_owned(),
                title: "Antigravity Live Cascade".to_owned(),
                cwd: "/tmp/proj-agy".to_owned(),
                created_at_ms: 11_000,
                updated_at_ms: 30_000,
                source_path: None,
            },
            pid: Some(15116),
            last_activity_at_ms: 35_000,
        },
        LocalLiveSessionActivity {
            session: DiscoveredSession {
                engine: EngineKind::Codex,
                external_session_id: "01a23b9b-9887-7fe0-8066-d458a5fa179f".to_owned(),
                title: "Codex Active Turn".to_owned(),
                cwd: "/tmp/proj-codex".to_owned(),
                created_at_ms: 12_000,
                updated_at_ms: 32_000,
                source_path: None,
            },
            pid: Some(97576),
            last_activity_at_ms: 36_000,
        },
    ]));
    ctx.refresh_cached_sessions();

    let cline_sid = discovered_session_id(EngineKind::Cline, "1760000001");
    assert!(
        ctx.can_session_use_webview(&cline_sid),
        "Cline task created in official VS Code globalStorage must open natively in WebView"
    );

    let active = ctx.list_active_sessions();
    assert_eq!(active.len(), 3);
    assert!(active.iter().all(|s| s.activity == ActiveSessionActivity::Streaming));
    assert_eq!(active[0].engine, EngineKind::Codex);
    assert_eq!(active[0].pid, Some(97576));
    assert_eq!(active[1].engine, EngineKind::Antigravity);
    assert_eq!(active[1].pid, Some(15116));
    assert_eq!(active[2].engine, EngineKind::Cline);
    assert_eq!(active[2].pid, Some(50001));
}
