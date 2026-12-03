//! Headless GPUI `VisualTestContext` E2E tests against the refactored Wave 1–3 Aexus Code UI.
//!
//! Covers global UI zoom (`⌘=`/`⌘-`/`⌘0`), initial focus & focus recovery across panel collapses,
//! zero-amnesia `IDE ⇄ ADE` (`⌥⌘A`) mode switching, Preview vs Pinned tabs, tab lifecycle
//! (`⌘N`, `⌘W`, `⇧⌘T`, `⌘1..9`, `⌘{`/`⌘}`), Back/Forward navigation (`⌃-`/`⌃⇧-`), bottom terminal
//! toggle/focus cycle (``⌃` ``), 48px left `ActivityBarView` toggle & sash drag physics,
//! OmniJump (`⌘P`) MRU priority + `:line:col` parsing + `ESC` focus restore, Status Bar
//! `CursorStatus` / EOL toggle / Multi-Diff & Review Basket routing, empty welcome screen,
//! mode-branched right sidebars (`IdeSessionsLauncherView` vs `AdeActiveSessionsView`),
//! main-area `AgentPtyTabHost` zero-amnesia tab switching, Light/Dark themes, Cloud Host OS icon
//! resolution, live `UiInspectSnapshot` bounds, and multi-workspace Project Focus scoping.

use std::fs;
use std::path::Path;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use aexus_contract::{
    AppLayoutState, CenterViewKind, EngineKind, HostId, HostSource, HostSpec, HunkId, LineEnding,
    OsKind, ResourceId, SessionId, SessionRuntimeMode, SessionState, SessionSummary, ThemeKind,
    WorkbenchMode,
};
use aexus_design::OsIconKind;
use aexus_doc::DocumentStore;
use aexus_fs::OmniJumpIndex;
use aexus_fs::omni_jump::{OmniPrefix, build_workspace_file_items, parse_omni_query};
use aexus_remote::{ControlMasterConfig, HostCatalog, RemoteCache, RemoteService};
use aexus_review::ReviewBasket;
use aexus_session::{CreateSessionParams, SessionManager};
use aexus_store::AexusStore;
use aexus_surface::SurfaceHost;
use aexus_terminal::TerminalRegistry;
use aexus_ui::state::{BottomPanelTab, LeftIdeView};
use aexus_ui::{
    AexusWorkbench, CloseActiveTab, FocusExplorer, FocusSearch, FocusSourceControl,
    ManageDiffReviewBasket, NavigateBack, NavigateForward, NewUntitledFile, NextTab,
    OpenCloudHosts, OpenCommandPalette, OpenMultiDiff, OpenOmniJump, PrevTab, ProjectGoHome,
    ReopenClosedTab, SelectTab1, SelectTab2, SelectTab9, ToggleActivityBar,
    ToggleAndFocusTerminal, ToggleBottomPanel, ToggleLeftPanel, ToggleMode, ToggleProblemsPanel,
    ToggleRightPanel, ToggleTheme, UiRefreshEvent, WorkbenchContext, WorkbenchContextInit, ZoomIn,
    ZoomOut, ZoomReset, register_keybindings,
};
use gpui::{
    AppContext, Modifiers, MouseButton, TestAppContext, VisualTestContext, WindowBounds,
    WindowOptions, point, px, size,
};
use tokio::sync::broadcast;
use uuid::Uuid;

fn shared_tokio_handle() -> tokio::runtime::Handle {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("test tokio runtime")
    })
    .handle()
    .clone()
}

fn build_isolated_context(workspace_dir: &Path) -> WorkbenchContext {
    let store = Arc::new(AexusStore::open_in_memory().expect("in-memory store"));
    let remote_service = Arc::new(RemoteService::new(
        HostCatalog::default(),
        ControlMasterConfig::default(),
        RemoteCache::default(),
    ));
    let (refresh_tx, _) = broadcast::channel::<UiRefreshEvent>(256);
    let ctx = WorkbenchContext::new(WorkbenchContextInit {
        store,
        doc_store: Arc::new(DocumentStore::new()),
        remote_service,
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
        tokio_rt: shared_tokio_handle(),
        initial_pending_jump_col: None,
    });
    let _ = ctx.open_workspace_folder(workspace_dir);
    ctx
}

fn open_headless_workbench(
    cx: &mut TestAppContext,
    wctx: WorkbenchContext,
) -> (gpui::Entity<AexusWorkbench>, VisualTestContext) {
    cx.update(|app| {
        register_keybindings(app);
    });

    let opts = cx.update(|app| WindowOptions {
        window_bounds: Some(WindowBounds::centered(size(px(1440.0), px(900.0)), app)),
        focus: true,
        show: false,
        ..Default::default()
    });

    let mut entity_slot = None;
    let window = cx
        .update(|app| {
            app.open_window(opts, |window, app| {
                let zoom = wctx.zoom_level();
                window.set_rem_size(px(16.0 * zoom));
                let wb = app.new(|cx| AexusWorkbench::new(wctx, window, cx));
                let fh = wb.read(app).initial_focus_handle(app);
                window.focus(&fh);
                entity_slot = Some(wb.clone());
                wb
            })
        })
        .expect("open headless window");

    let vcx = VisualTestContext::from_window(window.into(), cx);
    vcx.run_until_parked();
    (entity_slot.unwrap(), vcx)
}

fn make_session_summary(
    id: &str,
    title: &str,
    engine: EngineKind,
    cwd: &Path,
    host: HostId,
    workspace_id: Option<aexus_contract::WorkspaceId>,
) -> SessionSummary {
    SessionSummary {
        id: SessionId::new(id),
        title: title.to_owned(),
        original_title: Some(title.to_owned()),
        custom_title: None,
        engine,
        model: None,
        effort: None,
        host,
        cwd: cwd.to_string_lossy().into_owned(),
        state: SessionState::Idle,
        pinned: false,
        hidden: false,
        hidden_at_ms: None,
        workspace_id,
        source_path: None,
        runtime_mode: Some(SessionRuntimeMode::NativePty),
        pty_terminal_id: None,
        pid: None,
        last_activity_at_ms: Some(1_700_000_000_000),
        context_used_tokens: 0,
        context_window_tokens: 200_000,
        external_session_id: None,
        updated_at_ms: 1_700_000_000_000,
        context_chips: Vec::new(),
    }
}

#[gpui::test]
fn e2e_zoom_focus_mode_symmetry_and_collapse_combinations(cx: &mut TestAppContext) {
    let tmp = std::env::temp_dir().join(format!("aexus-ui-e2e-{}", Uuid::new_v4()));
    fs::create_dir_all(&tmp).unwrap();
    let sample = tmp.join("alpha.rs");
    fs::write(&sample, "pub fn alpha() -> i32 { 42 }\n").unwrap();

    let wctx = build_isolated_context(&tmp);
    let (_wb, mut vcx) = open_headless_workbench(cx, wctx.clone());

    // 1. Initial focus is active immediately upon window launch (watermark).
    let has_initial_focus = vcx.update(|window, app| window.focused(app).is_some());
    assert!(has_initial_focus, "initial window focus must never be None");

    // 2. Global UI Zoom (`ZoomIn`, `ZoomOut`, `ZoomReset`) updates `window.rem_size()` & zoom badge.
    vcx.dispatch_action(ZoomIn);
    vcx.dispatch_action(ZoomIn);
    vcx.run_until_parked();
    let rem_120: f32 = vcx.update(|window, _| window.rem_size().into());
    assert!(
        (rem_120 - 19.2).abs() < 0.05,
        "expected rem_size=19.2 at 120% zoom, got {rem_120}"
    );
    assert!(
        wctx.bounds_registry
            .get_bounds("status-bar-zoom-badge")
            .is_some(),
        "zoom badge must appear in Status Bar at 120%"
    );

    vcx.dispatch_action(ZoomOut);
    vcx.run_until_parked();
    let rem_110: f32 = vcx.update(|window, _| window.rem_size().into());
    assert!((rem_110 - 17.6).abs() < 0.05);

    vcx.dispatch_action(ZoomReset);
    vcx.run_until_parked();
    let rem_100: f32 = vcx.update(|window, _| window.rem_size().into());
    assert!((rem_100 - 16.0).abs() < 0.05);
    assert!(
        wctx.bounds_registry
            .get_bounds("status-bar-zoom-badge")
            .is_none(),
        "zoom badge must hide once reset to 100%"
    );

    // 3. Zero-amnesia IDE <-> ADE mode switch & panel collapse combinations preserve focus.
    vcx.dispatch_action(ToggleLeftPanel);
    vcx.run_until_parked();
    assert!(!wctx.layout.read().unwrap().ide.left_open);
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    vcx.dispatch_action(ToggleMode);
    vcx.run_until_parked();
    assert_eq!(wctx.layout.read().unwrap().mode, WorkbenchMode::Ade);
    assert!(wctx.layout.read().unwrap().ade.left_open);

    vcx.dispatch_action(ToggleRightPanel);
    vcx.run_until_parked();
    assert!(!wctx.layout.read().unwrap().ade.right_open);

    vcx.dispatch_action(ToggleMode);
    vcx.run_until_parked();
    assert_eq!(wctx.layout.read().unwrap().mode, WorkbenchMode::Ide);
    assert!(
        !wctx.layout.read().unwrap().ide.left_open,
        "IDE collapsed left sidebar must NOT be force-reopened after ADE round-trip"
    );
    assert!(
        wctx.layout.read().unwrap().ide.right_open,
        "IDE right sidebar memory must remain independent of ADE"
    );

    for _ in 0..2 {
        vcx.dispatch_action(ToggleBottomPanel);
        vcx.run_until_parked();
        assert!(vcx.update(|w, app| w.focused(app).is_some()));
        vcx.dispatch_action(ToggleRightPanel);
        vcx.run_until_parked();
        assert!(vcx.update(|w, app| w.focused(app).is_some()));
        vcx.dispatch_action(ToggleLeftPanel);
        vcx.run_until_parked();
        assert!(vcx.update(|w, app| w.focused(app).is_some()));
    }

    let _ = fs::remove_dir_all(&tmp);
}

#[gpui::test]
fn e2e_preview_tabs_reopen_navigation_and_terminal_toggle(cx: &mut TestAppContext) {
    let tmp = std::env::temp_dir().join(format!("aexus-ui-tabs-{}", Uuid::new_v4()));
    fs::create_dir_all(&tmp).unwrap();
    let f1 = tmp.join("one.rs");
    let f2 = tmp.join("two.rs");
    let f3 = tmp.join("three.rs");
    fs::write(&f1, "fn one() {}\n").unwrap();
    fs::write(&f2, "fn two() {}\n").unwrap();
    fs::write(&f3, "fn three() {}\n").unwrap();

    let wctx = build_isolated_context(&tmp);
    let (_wb, mut vcx) = open_headless_workbench(cx, wctx.clone());

    // 1. Preview Tab replacement vs Auto-Pin on Edit.
    let id1 = wctx.open_file_preview(&f1).unwrap();
    assert_eq!(wctx.doc_store.tabs_snapshot().len(), 1);
    assert!(!wctx.doc_store.tabs_snapshot()[0].pinned);
    assert_eq!(wctx.doc_store.active_document(), Some(id1));

    let id2 = wctx.open_file_preview(&f2).unwrap();
    assert_eq!(wctx.doc_store.tabs_snapshot().len(), 1);
    assert_eq!(wctx.doc_store.active_document(), Some(id2.clone()));

    // Editing `f2` marks it dirty so preview eviction will NEVER discard `f2`.
    wctx.doc_store.edit(&id2, 0..0, "// edited\n").unwrap();
    let id3 = wctx.open_file_preview(&f3).unwrap();
    assert_eq!(
        wctx.doc_store.tabs_snapshot().len(),
        2,
        "dirty tab must not be evicted by next preview open"
    );
    assert_eq!(wctx.doc_store.active_document(), Some(id3.clone()));

    // Open `f1` as pinned tab -> now 3 tabs (`two.rs`, `three.rs`, `one.rs`).
    let id1_pinned = wctx.open_file(&f1).unwrap();
    assert_eq!(wctx.doc_store.tabs_snapshot().len(), 3);
    assert_eq!(wctx.doc_store.active_document(), Some(id1_pinned.clone()));
    vcx.run_until_parked();

    // 2. Cmd+1 selects first tab; Cmd+9 selects LAST tab; NextTab / PrevTab cycle cleanly.
    vcx.dispatch_action(SelectTab1);
    vcx.run_until_parked();
    assert_eq!(wctx.doc_store.active_document(), Some(id2));
    vcx.dispatch_action(SelectTab9);
    vcx.run_until_parked();
    assert_eq!(wctx.doc_store.active_document(), Some(id1_pinned.clone()));
    vcx.dispatch_action(PrevTab);
    vcx.run_until_parked();
    assert_eq!(wctx.doc_store.active_document(), Some(id3));
    vcx.dispatch_action(NextTab);
    vcx.run_until_parked();
    assert_eq!(wctx.doc_store.active_document(), Some(id1_pinned));

    // 3. CloseActiveTab (`⌘W`) + ReopenClosedTab (`⇧⌘T`).
    vcx.dispatch_action(CloseActiveTab);
    vcx.run_until_parked();
    assert_eq!(wctx.doc_store.tabs_snapshot().len(), 2);
    vcx.dispatch_action(ReopenClosedTab);
    vcx.run_until_parked();
    assert_eq!(wctx.doc_store.tabs_snapshot().len(), 3);
    assert_eq!(
        wctx.doc_store
            .tabs_snapshot()
            .last()
            .map(|t| t.title.as_str()),
        Some("one.rs")
    );

    // 4. NavigateBack (`⌃-`) & NavigateForward (`⌃⇧-`).
    assert!(wctx.can_navigate_back());
    vcx.dispatch_action(NavigateBack);
    vcx.run_until_parked();
    assert!(wctx.can_navigate_forward());
    vcx.dispatch_action(NavigateForward);
    vcx.run_until_parked();

    // 5. NewUntitledFile (`⌘N`).
    vcx.dispatch_action(NewUntitledFile);
    vcx.run_until_parked();
    assert_eq!(wctx.doc_store.tabs_snapshot().len(), 4);
    let untitled_id = wctx.doc_store.active_document().unwrap();
    assert!(wctx.doc_store.is_untitled(&untitled_id));

    // 6. Terminal toggle/focus cycle (`⌃\``).
    if wctx.layout.read().unwrap().ide.bottom_open {
        vcx.dispatch_action(ToggleBottomPanel);
        vcx.run_until_parked();
    }
    assert!(!wctx.layout.read().unwrap().ide.bottom_open);
    vcx.dispatch_action(ToggleAndFocusTerminal);
    vcx.run_until_parked();
    assert!(wctx.layout.read().unwrap().ide.bottom_open);
    vcx.dispatch_action(ToggleAndFocusTerminal);
    vcx.run_until_parked();
    assert!(!wctx.layout.read().unwrap().ide.bottom_open);
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    let _ = fs::remove_dir_all(&tmp);
}

#[gpui::test]
fn e2e_activity_bar_toggle_views_and_sash_drag_physics(cx: &mut TestAppContext) {
    let tmp = std::env::temp_dir().join(format!("aexus-ui-actbar-{}", Uuid::new_v4()));
    fs::create_dir_all(&tmp).unwrap();
    let sample = tmp.join("lib.rs");
    fs::write(&sample, "pub fn ok() {}\n").unwrap();

    let wctx = build_isolated_context(&tmp);
    let _ = wctx.open_file(&sample);
    let (_wb, mut vcx) = open_headless_workbench(cx, wctx.clone());

    // 1. 48px vertical left ActivityBar is mounted by default with IDE view icons.
    assert!(wctx.activity_bar_visible());
    let act_outer_w: f32 = vcx
        .debug_bounds("activity-bar-root")
        .expect("activity-bar-root must be rendered")
        .size
        .width
        .into();
    assert!(
        (act_outer_w - 48.0).abs() < 1.0,
        "expected 48px Activity Bar outer width, got {act_outer_w}"
    );
    assert!(wctx.bounds_registry.get_bounds("activity-bar-root").is_some());
    assert!(vcx.debug_bounds("activity-bar-explorer").is_some());
    assert!(vcx.debug_bounds("activity-bar-search").is_some());
    assert!(vcx.debug_bounds("activity-bar-scm").is_some());
    assert!(vcx.debug_bounds("activity-bar-cloud").is_some());

    // 2. Left sash drag accounts for the 48px Activity Bar offset cleanly.
    let left_sash = vcx
        .debug_bounds("sash-left-hit")
        .expect("sash-left-hit must exist when left sidebar is open");
    let drag_target_x = 48.0 + 320.0;
    vcx.simulate_mouse_down(left_sash.center(), MouseButton::Left, Modifiers::none());
    vcx.simulate_mouse_move(
        point(px(drag_target_x), left_sash.center().y),
        MouseButton::Left,
        Modifiers::none(),
    );
    vcx.simulate_mouse_up(
        point(px(drag_target_x), left_sash.center().y),
        MouseButton::Left,
        Modifiers::none(),
    );
    vcx.run_until_parked();
    let resized_left = wctx.layout.read().unwrap().ide.left_width;
    assert!(
        (resized_left - 320.0).abs() < 4.0,
        "expected left_width ~320px after dragging past 48px ActivityBar, got {resized_left}"
    );

    // 3. Keyboard actions switch IDE sidebar views cleanly while preserving focus.
    vcx.dispatch_action(FocusSearch);
    vcx.run_until_parked();
    assert_eq!(wctx.ide_left_view(), LeftIdeView::Search);
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    vcx.dispatch_action(FocusSourceControl);
    vcx.run_until_parked();
    assert_eq!(wctx.ide_left_view(), LeftIdeView::SourceControl);
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    vcx.dispatch_action(FocusExplorer);
    vcx.run_until_parked();
    assert_eq!(wctx.ide_left_view(), LeftIdeView::Explorer);
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    // 4. `ToggleActivityBar` hides and restores the 48px Activity Bar cleanly.
    vcx.dispatch_action(ToggleActivityBar);
    vcx.run_until_parked();
    assert!(!wctx.activity_bar_visible());
    assert!(wctx.bounds_registry.get_bounds("activity-bar-root").is_none());

    vcx.dispatch_action(ToggleActivityBar);
    vcx.run_until_parked();
    assert!(wctx.activity_bar_visible());
    assert!(wctx.bounds_registry.get_bounds("activity-bar-root").is_some());

    // 5. Bottom terminal pull-up physics from closed state.
    if wctx.layout.read().unwrap().ide.bottom_open {
        vcx.dispatch_action(ToggleBottomPanel);
        vcx.run_until_parked();
    }
    if let Some(pullout) = vcx.debug_bounds("sash-bottom-pullout") {
        let start = pullout.center();
        let pulled = point(start.x, px(f32::from(start.y) - 220.0));
        vcx.simulate_mouse_down(start, MouseButton::Left, Modifiers::none());
        vcx.simulate_mouse_move(pulled, MouseButton::Left, Modifiers::none());
        vcx.simulate_mouse_up(pulled, MouseButton::Left, Modifiers::none());
        vcx.run_until_parked();
        assert!(
            wctx.layout.read().unwrap().ide.bottom_open,
            "pulling up bottom pullout sash must open bottom terminal panel"
        );
    }

    let _ = fs::remove_dir_all(&tmp);
}

#[gpui::test]
fn e2e_dual_mode_zero_amnesia_active_tabs_and_agent_pty_tab(cx: &mut TestAppContext) {
    let tmp = std::env::temp_dir().join(format!("aexus-ui-dualmode-{}", Uuid::new_v4()));
    fs::create_dir_all(&tmp).unwrap();
    let f_ide = tmp.join("alpha_ide.rs");
    let f_ade = tmp.join("beta_ade.rs");
    let f_extra = tmp.join("gamma_shared.rs");
    fs::write(&f_ide, "pub fn ide_entry() -> usize { 1 }\n").unwrap();
    fs::write(&f_ade, "pub fn ade_entry() -> usize { 2 }\n").unwrap();
    fs::write(&f_extra, "pub fn shared_entry() -> usize { 3 }\n").unwrap();

    let wctx = build_isolated_context(&tmp);
    let id_ide = wctx.open_file(&f_ide).unwrap();
    let id_ade = wctx.open_file(&f_ade).unwrap();
    let _id_extra = wctx.open_file(&f_extra).unwrap();

    let (wb, mut vcx) = open_headless_workbench(cx, wctx.clone());

    // 1. In IDE mode: select `alpha_ide.rs` and collapse IDE left sidebar.
    vcx.dispatch_action(SelectTab1);
    vcx.run_until_parked();
    assert_eq!(wctx.doc_store.active_document(), Some(id_ide.clone()));
    assert_eq!(
        wctx.layout.read().unwrap().ide.active_center_view,
        CenterViewKind::Editor
    );

    vcx.dispatch_action(ToggleLeftPanel);
    vcx.run_until_parked();
    assert!(!wctx.layout.read().unwrap().ide.left_open);

    // 2. Switch `IDE -> ADE`: ADE keeps its own open left sidebar; select `beta_ade.rs`.
    vcx.dispatch_action(ToggleMode);
    vcx.run_until_parked();
    assert_eq!(wctx.layout.read().unwrap().mode, WorkbenchMode::Ade);
    assert!(wctx.layout.read().unwrap().ade.left_open);

    vcx.dispatch_action(SelectTab2);
    vcx.run_until_parked();
    assert_eq!(wctx.doc_store.active_document(), Some(id_ade.clone()));

    // 3. Switch `ADE -> IDE`: IDE left sidebar stays collapsed & `alpha_ide.rs` is restored.
    vcx.dispatch_action(ToggleMode);
    vcx.run_until_parked();
    assert_eq!(wctx.layout.read().unwrap().mode, WorkbenchMode::Ide);
    assert!(!wctx.layout.read().unwrap().ide.left_open);
    assert_eq!(wctx.doc_store.active_document(), Some(id_ide.clone()));

    // 4. Switch `IDE -> ADE` again, seed a session, and open it in the Main-Area `AgentPtyTabHost`.
    vcx.dispatch_action(ToggleMode);
    vcx.run_until_parked();
    assert_eq!(wctx.doc_store.active_document(), Some(id_ade));

    let ws_id = wctx.active_workspace_id();
    let ade_session_id = SessionId::new("sess-ade-center-zero-amnesia");
    wctx.set_cached_sessions(vec![make_session_summary(
        ade_session_id.as_str(),
        "Refactor Agent PTY",
        EngineKind::Claude,
        &tmp,
        HostId::local(),
        ws_id,
    )]);
    wctx.open_session_in_center(ade_session_id.clone());
    vcx.run_until_parked();

    assert_eq!(
        wctx.layout.read().unwrap().ade.active_center_view,
        CenterViewKind::Session {
            session_id: ade_session_id.clone()
        }
    );
    assert_eq!(wctx.active_center_session(), Some(ade_session_id.clone()));
    assert!(
        wctx.bounds_registry
            .get_bounds("agent-pty-tab-root")
            .is_some(),
        "AgentPtyTabHost must render inside center area for CenterViewKind::Session"
    );
    let _host_entity = wb.read_with(&vcx, |w, _| w.agent_pty_host_entity());

    // 5. Round-trip `ADE (Agent PTY) -> IDE (Editor) -> ADE (Agent PTY)` with zero amnesia.
    vcx.dispatch_action(ToggleMode);
    vcx.run_until_parked();
    assert_eq!(wctx.layout.read().unwrap().mode, WorkbenchMode::Ide);
    assert!(!wctx.layout.read().unwrap().ide.left_open);
    assert_eq!(
        wctx.layout.read().unwrap().ide.active_center_view,
        CenterViewKind::Editor
    );
    assert_eq!(wctx.doc_store.active_document(), Some(id_ide));
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    vcx.dispatch_action(ToggleMode);
    vcx.run_until_parked();
    assert_eq!(wctx.layout.read().unwrap().mode, WorkbenchMode::Ade);
    assert_eq!(
        wctx.layout.read().unwrap().ade.active_center_view,
        CenterViewKind::Session {
            session_id: ade_session_id.clone()
        }
    );
    assert_eq!(wctx.active_center_session(), Some(ade_session_id));
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    let _ = fs::remove_dir_all(&tmp);
}

#[gpui::test]
fn e2e_omnijump_file_priority_line_col_parsing_and_esc_dismiss(cx: &mut TestAppContext) {
    let tmp = std::env::temp_dir().join(format!("aexus-ui-omnijump-{}", Uuid::new_v4()));
    fs::create_dir_all(tmp.join("src")).unwrap();
    let f_alpha = tmp.join("src/alpha_core.rs");
    let f_helper = tmp.join("src/alpha_helper.rs");
    let f_zeta = tmp.join("src/zeta_util.rs");
    fs::write(
        &f_alpha,
        "pub fn line_one() {}\npub fn line_two() {}\npub fn line_three() {}\npub fn line_four_col_target() {}\n",
    )
    .unwrap();
    fs::write(&f_helper, "pub fn helper_one() {}\npub fn helper_two() {}\n").unwrap();
    fs::write(&f_zeta, "pub fn zeta_one() {}\npub fn zeta_two() {}\n").unwrap();

    // 1. Verify `parse_omni_query` and `OmniJumpIndex::with_builtin_commands()` MRU priority.
    let parsed_file = parse_omni_query("alpha_core.rs:4:7");
    assert_eq!(parsed_file.prefix, OmniPrefix::All);
    assert_eq!(parsed_file.filter_text, "alpha_core.rs");
    assert_eq!(parsed_file.target_line, Some(4));
    assert_eq!(parsed_file.target_column, Some(7));

    let parsed_goto = parse_omni_query(":2:5");
    assert_eq!(parsed_goto.prefix, OmniPrefix::GoToLine);
    assert_eq!(parsed_goto.target_line, Some(2));
    assert_eq!(parsed_goto.target_column, Some(5));

    let mut idx = OmniJumpIndex::with_builtin_commands();
    assert!(
        !idx.query("> toggle", 10).is_empty(),
        "OmniJumpIndex::with_builtin_commands must expose aexus-design commands"
    );
    let ws_items = build_workspace_file_items(&tmp, 100).unwrap();
    idx.set_files(ws_items);
    let uri_zeta = ResourceId::local(
        fs::canonicalize(&f_zeta)
            .unwrap_or_else(|_| f_zeta.clone())
            .to_string_lossy()
            .into_owned(),
    )
    .to_uri();
    let uri_helper = ResourceId::local(
        fs::canonicalize(&f_helper)
            .unwrap_or_else(|_| f_helper.clone())
            .to_string_lossy()
            .into_owned(),
    )
    .to_uri();
    idx.set_open_and_recent_files(&[uri_zeta.clone(), uri_helper.clone()], Vec::new());

    let empty_top = idx.query("", 10);
    assert!(empty_top.len() >= 3);
    assert_eq!(empty_top[0].target_uri, uri_zeta);
    assert_eq!(empty_top[1].target_uri, uri_helper);

    let exact_top = idx.query("alpha_core.rs", 5);
    assert_eq!(exact_top[0].title, "alpha_core.rs");

    // 2. End-to-end Headless Workbench OmniJump (`OpenOmniJump` -> `ESC` restores focus).
    let wctx = build_isolated_context(&tmp);
    let id_zeta = wctx.open_file(&f_zeta).unwrap();
    let _id_alpha = wctx.open_file(&f_alpha).unwrap();
    let _ = wctx.doc_store.set_active(&id_zeta);

    let (wb, mut vcx) = open_headless_workbench(cx, wctx.clone());
    let editor_fh = vcx.read(|app| wb.read(app).initial_focus_handle(app));
    assert!(
        vcx.update(|w, _| editor_fh.is_focused(w)),
        "EditorView should hold initial focus when a document is open"
    );

    vcx.dispatch_action(OpenOmniJump);
    vcx.run_until_parked();
    assert!(
        !vcx.update(|w, _| editor_fh.is_focused(w)),
        "OpenOmniJump must move keyboard focus into the OmniJump input"
    );

    vcx.simulate_keystrokes("escape");
    vcx.run_until_parked();
    assert!(
        vcx.update(|w, _| editor_fh.is_focused(w)),
        "pressing ESC in OmniJump must dismiss overlay and restore focus to EditorView"
    );
    assert_eq!(wctx.doc_store.active_document(), Some(id_zeta));

    let _ = fs::remove_dir_all(&tmp);
}

#[gpui::test]
fn e2e_status_bar_cursor_status_eol_and_multidiff_review_entry(cx: &mut TestAppContext) {
    let tmp = std::env::temp_dir().join(format!("aexus-ui-statusbar-{}", Uuid::new_v4()));
    fs::create_dir_all(tmp.join(".git")).unwrap();
    fs::create_dir_all(tmp.join("src")).unwrap();
    fs::write(tmp.join(".git/HEAD"), "ref: refs/heads/feat/wave4-e2e\n").unwrap();
    let lib_rs = tmp.join("src/lib.rs");
    let extra_rs = tmp.join("src/review_target.rs");
    fs::write(&lib_rs, "pub fn check() -> bool {\n    true\n}\n").unwrap();
    fs::write(&extra_rs, "pub fn target() -> i32 {\n    7\n}\n").unwrap();

    let wctx = build_isolated_context(&tmp);
    assert_eq!(
        wctx.cursor_status().git_branch,
        "feat/wave4-e2e",
        "workspace `.git/HEAD` branch must populate `CursorStatus::git_branch`"
    );
    let doc_id = wctx.open_file(&lib_rs).unwrap();

    let (_wb, mut vcx) = open_headless_workbench(cx, wctx.clone());

    // 1. Update `CursorStatus` and verify 22px Status Bar segments.
    wctx.update_cursor_status(2, 5, "Rust", "UTF-8", "LF");
    std::thread::sleep(Duration::from_millis(15));
    vcx.run_until_parked();

    let cs = wctx.cursor_status();
    assert_eq!(cs.line, 2);
    assert_eq!(cs.col, 5);
    assert_eq!(cs.language, "Rust");
    assert_eq!(cs.encoding, "UTF-8");
    assert_eq!(cs.eol, "LF");

    let bar_h: f32 = vcx
        .debug_bounds("status-bar-root")
        .expect("status bar rendered")
        .size
        .height
        .into();
    assert!((bar_h - 22.0).abs() < 0.5);
    assert!(vcx.debug_bounds("status-ln-col").is_some());
    assert!(vcx.debug_bounds("status-eol").is_some());
    assert!(vcx.debug_bounds("status-language").is_some());
    assert!(vcx.debug_bounds("status-bar-git-branch").is_some());
    // `status-bar-active-agents` is intentionally hidden in IDE mode when active_count == 0.
    assert!(vcx.debug_bounds("status-bar-active-agents").is_none());

    // 2. Clicking `status-ln-col` triggers `GoToLine`; clicking `status-eol` toggles `LF ⇄ CRLF`.
    let ln_col_pt = vcx.debug_bounds("status-ln-col").unwrap().center();
    vcx.simulate_click(ln_col_pt, Modifiers::none());
    vcx.run_until_parked();
    assert!(vcx.debug_bounds("editor-goto-line-overlay").is_some());
    vcx.simulate_keystrokes("escape");
    vcx.run_until_parked();

    let eol_pt = vcx.debug_bounds("status-eol").unwrap().center();
    vcx.simulate_click(eol_pt, Modifiers::none());
    vcx.run_until_parked();
    assert_eq!(wctx.cursor_status().eol, "CRLF");
    assert_eq!(
        wctx.doc_store
            .get(&doc_id)
            .unwrap()
            .read()
            .unwrap()
            .line_ending(),
        LineEnding::CrLf
    );

    let eol_pt_back = vcx.debug_bounds("status-eol").unwrap().center();
    vcx.simulate_click(eol_pt_back, Modifiers::none());
    vcx.run_until_parked();
    assert_eq!(wctx.cursor_status().eol, "LF");

    // 3. Clicking `status-bar-git-branch` routes to Multi-File Diff (`CenterViewKind::Multibuffer`).
    let git_branch_pt = vcx.debug_bounds("status-bar-git-branch").unwrap().center();
    vcx.simulate_click(git_branch_pt, Modifiers::none());
    vcx.run_until_parked();
    assert_eq!(
        wctx.layout.read().unwrap().ide.active_center_view,
        CenterViewKind::Multibuffer
    );

    // Return to editor, populate Review Basket, and dispatch `ManageDiffReviewBasket`.
    vcx.dispatch_action(SelectTab1);
    vcx.run_until_parked();
    assert_eq!(
        wctx.layout.read().unwrap().ide.active_center_view,
        CenterViewKind::Editor
    );

    {
        let mut basket = wctx.review_basket.write().unwrap();
        basket.add_note(
            ResourceId::local(lib_rs.to_string_lossy().into_owned()),
            Some(HunkId::new("hunk-lib-1")),
            2,
            "Verify return invariant",
        );
        basket.add_note(
            ResourceId::local(extra_rs.to_string_lossy().into_owned()),
            Some(HunkId::new("hunk-extra-1")),
            2,
            "Check boundary value",
        );
        assert_eq!(basket.summary_counts(), (2, 2));
    }
    wctx.notify_ui(UiRefreshEvent::ReviewChanged);
    wctx.notify_ui(UiRefreshEvent::LayoutChanged);
    std::thread::sleep(Duration::from_millis(15));
    vcx.run_until_parked();

    vcx.dispatch_action(ManageDiffReviewBasket);
    vcx.run_until_parked();
    assert_eq!(
        wctx.layout.read().unwrap().ide.active_center_view,
        CenterViewKind::Multibuffer
    );
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    let _ = fs::remove_dir_all(&tmp);
}

#[gpui::test]
fn e2e_empty_editor_welcome_screen_and_special_tabs(cx: &mut TestAppContext) {
    let tmp = std::env::temp_dir().join(format!("aexus-ui-welcome-{}", Uuid::new_v4()));
    fs::create_dir_all(&tmp).unwrap();

    let wctx = build_isolated_context(&tmp);
    let (_wb, mut vcx) = open_headless_workbench(cx, wctx.clone());

    assert!(wctx.doc_store.active_document().is_none());
    assert_eq!(
        wctx.layout.read().unwrap().ide.active_center_view,
        CenterViewKind::Editor
    );
    assert!(vcx.debug_bounds("center-empty-watermark").is_some());
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    let was_bottom_open = wctx.layout.read().unwrap().ide.bottom_open;
    vcx.dispatch_action(ToggleBottomPanel);
    vcx.run_until_parked();
    assert_eq!(
        wctx.layout.read().unwrap().ide.bottom_open,
        !was_bottom_open
    );

    vcx.dispatch_action(OpenCloudHosts);
    vcx.run_until_parked();
    assert_eq!(
        wctx.layout.read().unwrap().ide.active_center_view,
        CenterViewKind::CloudHosts
    );
    assert!(wctx.bounds_registry.get_bounds("cloud-hosts-root").is_some());

    vcx.dispatch_action(CloseActiveTab);
    vcx.run_until_parked();
    assert_eq!(
        wctx.layout.read().unwrap().ide.active_center_view,
        CenterViewKind::Editor
    );

    vcx.dispatch_action(OpenMultiDiff);
    vcx.run_until_parked();
    assert_eq!(
        wctx.layout.read().unwrap().ide.active_center_view,
        CenterViewKind::Multibuffer
    );
    vcx.dispatch_action(CloseActiveTab);
    vcx.run_until_parked();

    vcx.dispatch_action(OpenOmniJump);
    vcx.run_until_parked();
    vcx.simulate_keystrokes("escape");
    vcx.run_until_parked();
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    vcx.dispatch_action(OpenCommandPalette);
    vcx.run_until_parked();
    vcx.simulate_keystrokes("escape");
    vcx.run_until_parked();
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    vcx.dispatch_action(NewUntitledFile);
    vcx.run_until_parked();
    let doc = wctx
        .doc_store
        .active_document()
        .expect("NewUntitledFile from welcome screen must open an untitled tab");
    assert!(wctx.doc_store.is_untitled(&doc));

    let _ = fs::remove_dir_all(&tmp);
}

#[gpui::test]
fn e2e_mode_branched_right_sidebars_and_session_lifecycle(cx: &mut TestAppContext) {
    let tmp = std::env::temp_dir().join(format!("aexus-ui-rightbars-{}", Uuid::new_v4()));
    fs::create_dir_all(&tmp).unwrap();

    let wctx = build_isolated_context(&tmp);
    let ws_id = wctx.active_workspace_id();
    let s1 = wctx.tokio_rt.block_on(wctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Claude,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: tmp.to_string_lossy().into_owned(),
        title: Some("Audit Architecture".to_owned()),
    }));
    let s2 = wctx.tokio_rt.block_on(wctx.session_manager.create(CreateSessionParams {
        engine: EngineKind::Codex,
        model: None,
        effort: None,
        host: HostId::local(),
        cwd: tmp.to_string_lossy().into_owned(),
        title: Some("Fix Clippy Lints".to_owned()),
    }));
    wctx.store.upsert_session(&s1).unwrap();
    wctx.store.upsert_session(&s2).unwrap();
    wctx.assign_session_workspace(&s1.id, ws_id.clone()).unwrap();
    wctx.assign_session_workspace(&s2.id, ws_id.clone()).unwrap();
    let s1_id = s1.id.clone();
    let s2_id = s2.id.clone();

    let (wb, mut vcx) = open_headless_workbench(cx, wctx.clone());

    // 1. IDE mode mounts `IdeSessionsLauncherView`, NOT `AdeActiveSessionsView`.
    let _ide_launcher = wb.read_with(&vcx, |w, _| w.ide_sessions_launcher_entity());
    let _ade_active = wb.read_with(&vcx, |w, _| w.ade_active_sessions_entity());
    assert!(
        wctx.bounds_registry
            .get_bounds("ide-right-sessions-launcher")
            .is_some(),
        "IDE mode must render IdeSessionsLauncherView in the right sidebar"
    );
    assert!(
        wctx.bounds_registry
            .get_bounds("ade-right-active-sessions")
            .is_none(),
        "IDE mode must not render AdeActiveSessionsView"
    );

    // 2. ADE mode mounts `AdeActiveSessionsView`, NOT `IdeSessionsLauncherView`.
    vcx.dispatch_action(ToggleMode);
    vcx.run_until_parked();
    assert!(
        wctx.bounds_registry
            .get_bounds("ade-right-active-sessions")
            .is_some(),
        "ADE mode must render AdeActiveSessionsView in the right sidebar"
    );
    assert!(
        wctx.bounds_registry
            .get_bounds("ide-right-sessions-launcher")
            .is_none(),
        "ADE mode must not render IdeSessionsLauncherView"
    );
    assert!(vcx.debug_bounds("activity-bar-projects").is_some());
    // Active sessions are controlled by the right-sidebar titlebar toggle;
    // the left activity rail contains Projects and Cloud Hosts only.
    assert!(vcx.debug_bounds("titlebar-toggle-right").is_some());
    assert!(vcx.debug_bounds("activity-bar-cloud").is_some());

    // 3. Session rename, soft-hide + undo/restore, and permanent delete lifecycle.
    let renamed = wctx
        .rename_session(&s1_id, "Renamed Audit Session".to_owned(), false)
        .expect("rename session");
    assert_eq!(renamed.effective_title(), "Renamed Audit Session");

    let hidden = wctx.hide_session(&s1_id, ws_id).expect("hide session");
    assert!(hidden.hidden);
    assert_eq!(wctx.hidden_cached_sessions(None).len(), 1);

    let restored = wctx.restore_session(&s1_id).expect("restore session");
    assert!(!restored.hidden);
    assert!(wctx.hidden_cached_sessions(None).is_empty());

    wctx.delete_session_permanently(&s2_id, false)
        .expect("permanent delete session");
    assert!(
        !wctx.cached_sessions().iter().any(|s| s.id == s2_id),
        "permanently deleted session must be removed from cache"
    );
    vcx.run_until_parked();
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    let _ = fs::remove_dir_all(&tmp);
}

#[gpui::test]
fn e2e_light_dark_theme_bupt_windows_icon_and_inspect_bounds(cx: &mut TestAppContext) {
    let tmp = std::env::temp_dir().join(format!("aexus-ui-theme-{}", Uuid::new_v4()));
    fs::create_dir_all(&tmp).unwrap();
    let sample = tmp.join("main.rs");
    fs::write(&sample, "fn main() { println!(\"hello\"); }\n").unwrap();

    let wctx = build_isolated_context(&tmp);
    let _ = wctx.open_file(&sample);

    // Register a Windows cloud host (`BUPT`) and verify OS brand icon resolution.
    let bupt_id = HostId::new("BUPT");
    wctx.remote_service.upsert_host(HostSpec {
        id: bupt_id.clone(),
        alias: "BUPT".to_owned(),
        name: "BUPT Windows Lab".to_owned(),
        hostname: "10.10.10.20".to_owned(),
        port: 22,
        user: Some("student".to_owned()),
        identity_file: None,
        os: OsKind::Windows,
        default_dir: Some("C:/Users/student".to_owned()),
        source: HostSource::User,
        proxy_jump: None,
    });
    assert_eq!(
        wctx.resolve_os_icon_for_host(&bupt_id),
        OsIconKind::Windows,
        "Windows remote host must resolve OsIconKind::Windows"
    );

    let (_wb, mut vcx) = open_headless_workbench(cx, wctx.clone());

    // 1. Toggle Dark <-> Light cleanly across all mounted views.
    assert_eq!(wctx.theme_kind(), ThemeKind::Dark);
    vcx.dispatch_action(ToggleTheme);
    vcx.run_until_parked();
    assert_eq!(wctx.theme_kind(), ThemeKind::Light);
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    vcx.dispatch_action(ToggleTheme);
    vcx.run_until_parked();
    assert_eq!(wctx.theme_kind(), ThemeKind::Dark);

    // 2. Live `UiInspectSnapshot` reports populated bounds across all 4 workbench zones.
    let snap = wctx.build_inspect_snapshot(true);
    for key in [
        "workbench-root",
        "titlebar-root",
        "status-bar-root",
        "activity-bar-root",
        "left-sidebar-container",
        "right-panel-container",
    ] {
        let rect = snap
            .bounds
            .get(key)
            .unwrap_or_else(|| panic!("expected live bounds for `{key}`"));
        assert!(
            rect.width > 0.0 && rect.height > 0.0,
            "bounds for `{key}` must have positive size, got {rect:?}"
        );
    }

    let _ = fs::remove_dir_all(&tmp);
}

#[gpui::test]
fn e2e_project_focus_flow_and_bottom_panel_tabs(cx: &mut TestAppContext) {
    let tmp = std::env::temp_dir().join(format!("aexus-ui-focusflow-{}", Uuid::new_v4()));
    let ws_a = tmp.join("project-alpha");
    let ws_b = tmp.join("project-beta");
    fs::create_dir_all(&ws_a).unwrap();
    fs::create_dir_all(&ws_b).unwrap();
    fs::write(ws_a.join("a.rs"), "pub fn a() {}\n").unwrap();
    fs::write(ws_b.join("b.rs"), "pub fn b() {}\n").unwrap();

    let wctx = build_isolated_context(&ws_a);
    let id_a = wctx.active_workspace_id().expect("alpha workspace id");
    let id_b = wctx.open_workspace_folder(&ws_b).expect("beta workspace id");
    assert_eq!(wctx.visible_workspaces().len(), 2);

    let (wb, mut vcx) = open_headless_workbench(cx, wctx.clone());
    let _sidebar = wb.read_with(&vcx, |w, _| w.sidebar_entity());

    // 1. Focus single project -> scopes `visible_workspaces()` to 1 workspace.
    assert!(wctx.focus_workspace(&id_b));
    vcx.run_until_parked();
    assert_eq!(wctx.focused_workspace_id(), Some(id_b.clone()));
    assert_eq!(wctx.visible_workspaces().len(), 1);
    assert_eq!(wctx.visible_workspaces()[0].id, id_b);

    // 2. `ProjectGoHome` clears focus back to multi-workspace overview; `go_forward_workspace` restores.
    vcx.dispatch_action(ProjectGoHome);
    vcx.run_until_parked();
    assert_eq!(wctx.focused_workspace_id(), None);
    assert_eq!(wctx.visible_workspaces().len(), 2);
    assert!(wctx.can_go_forward_workspace());

    assert!(wctx.go_forward_workspace());
    assert_eq!(wctx.focused_workspace_id(), Some(id_b));
    assert!(wctx.focus_workspace(&id_a));
    assert_eq!(wctx.focused_workspace_id(), Some(id_a));

    // 3. Bottom panel Problems / Output / Terminal tab switching works cleanly.
    vcx.dispatch_action(ToggleProblemsPanel);
    vcx.run_until_parked();
    assert!(wctx.layout.read().unwrap().ide.bottom_open);
    assert_eq!(wctx.bottom_panel_tab(), BottomPanelTab::Problems);

    wctx.set_bottom_panel_tab(BottomPanelTab::Output);
    vcx.run_until_parked();
    assert_eq!(wctx.bottom_panel_tab(), BottomPanelTab::Output);

    wctx.set_bottom_panel_tab(BottomPanelTab::Terminal);
    vcx.run_until_parked();
    assert_eq!(wctx.bottom_panel_tab(), BottomPanelTab::Terminal);
    assert!(vcx.update(|w, app| w.focused(app).is_some()));

    let _ = fs::remove_dir_all(&tmp);
}
