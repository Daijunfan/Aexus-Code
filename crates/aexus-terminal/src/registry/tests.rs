use std::thread;
use std::time::{Duration, Instant};

use aexus_contract::{EngineKind, HostId, HostSource, HostSpec, OsKind, SessionId, TerminalKind};

use super::*;

#[test]
fn registry_scroll_clear_and_extract_text_range() {
    let mut registry = TerminalRegistry::new();
    let unknown = TerminalId::generate();

    assert!(matches!(
        registry.scroll_display(&unknown, 5),
        Err(TerminalError::NotFound(_))
    ));
    assert!(matches!(
        registry.scroll_to_bottom(&unknown),
        Err(TerminalError::NotFound(_))
    ));
    assert!(matches!(
        registry.clear(&unknown),
        Err(TerminalError::NotFound(_))
    ));
    assert_eq!(registry.extract_text_range(&unknown, 0, 0, 0, 5), None);

    #[cfg(not(windows))]
    let program_override = Some((
        "/bin/sh".to_owned(),
        vec![
            "-c".to_owned(),
            "printf 'Alpha Beta\\r\\nGamma Delta\\r\\nEpsilon Zeta\\r\\n'; i=1; while [ $i -le 40 ]; do printf 'HIST_%02d\\r\\n' $i; i=$((i+1)); done; sleep 2".to_owned(),
        ],
    ));
    #[cfg(windows)]
    let program_override = Some((
        "cmd.exe".to_owned(),
        vec![
            "/C".to_owned(),
            "echo Alpha Beta & echo Gamma Delta & echo Epsilon Zeta & for /L %i in (1,1,40) do @echo HIST_%i & ping -n 3 127.0.0.1 >nul".to_owned(),
        ],
    ));

    let summary = registry
        .spawn(SpawnTerminalRequest {
            cols: 60,
            rows: 10,
            program_override,
            ..Default::default()
        })
        .expect("spawn test terminal");

    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let snap = registry.snapshot(&summary.id).expect("snapshot");
        if snap.visible_text().contains("HIST_40") && snap.history_size > 0 {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }

    let snap_bottom = registry.snapshot(&summary.id).expect("snapshot at bottom");
    assert!(snap_bottom.history_size > 0);
    assert_eq!(snap_bottom.display_offset, 0);

    let row_40 = snap_bottom
        .rows_data
        .iter()
        .position(|r| r.text.contains("HIST_40"))
        .expect("HIST_40 visible in bottom snapshot");
    assert_eq!(
        registry.extract_text_range(&summary.id, row_40, 0, row_40, 6),
        Some("HIST_40".to_owned())
    );
    if row_40 >= 1 {
        let multi = registry
            .extract_text_range(&summary.id, row_40 - 1, 0, row_40, 6)
            .expect("multi-line extract");
        assert!(
            multi.contains("HIST_39\nHIST_40"),
            "expected multi-line extraction to contain HIST_39\\nHIST_40, got: {multi:?}"
        );
    }

    registry
        .scroll_display(&summary.id, 15)
        .expect("scroll_display");
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        let snap = registry.snapshot(&summary.id).expect("snapshot");
        if snap.display_offset == 15 {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(registry.snapshot(&summary.id).unwrap().display_offset, 15);

    registry
        .scroll_to_bottom(&summary.id)
        .expect("scroll_to_bottom");
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        let snap = registry.snapshot(&summary.id).expect("snapshot");
        if snap.display_offset == 0 {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(registry.snapshot(&summary.id).unwrap().display_offset, 0);

    registry.clear(&summary.id).expect("clear terminal");
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        let snap = registry.snapshot(&summary.id).expect("snapshot");
        if snap.history_size == 0 {
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(registry.snapshot(&summary.id).unwrap().history_size, 0);

    registry.kill(&summary.id).expect("kill test terminal");
}

#[test]
fn resolve_host_spec_matches_case_insensitive_alias_and_legacy_id() {
    let mut registry = TerminalRegistry::new();
    registry.register_host_spec(HostSpec {
        id: HostId::new("legacy-f1965bb881bd3ace35af"),
        name: "BUPT-Windows".to_owned(),
        alias: "BUPT-Windows".to_owned(),
        hostname: "127.0.0.1".to_owned(),
        port: 12222,
        user: Some("djf".to_owned()),
        identity_file: Some("~/.ssh/id_ed25519_bupt_windows".to_owned()),
        os: OsKind::Windows,
        default_dir: Some("/C:/Users/djf".to_owned()),
        source: HostSource::LegacyImport,
        proxy_jump: Some("GPU-server".to_owned()),
    });

    let resolved = registry
        .resolve_host_spec(&HostId::new("bupt-windows"))
        .expect("case-insensitive alias lookup must succeed");
    assert_eq!(resolved.port, 12222);
    assert_eq!(resolved.proxy_jump.as_deref(), Some("GPU-server"));
    assert_eq!(resolved.os, OsKind::Windows);

    let by_id = registry
        .resolve_host_spec(&HostId::new("legacy-f1965bb881bd3ace35af"))
        .expect("exact id lookup must succeed");
    assert_eq!(by_id.alias, "BUPT-Windows");
}

#[test]
fn registry_snapshot_is_cached_and_separates_shells_from_agents() {
    let mut registry = TerminalRegistry::new();
    let s0 = registry.registry_snapshot();
    let s1 = registry.registry_snapshot();
    assert!(Arc::ptr_eq(&s0, &s1), "repeated reads must reuse cached Arc");
    assert_eq!(s0.generation, registry.generation());

    #[cfg(not(windows))]
    let shell_prog = ("/bin/sh".to_owned(), Vec::new());
    #[cfg(windows)]
    let shell_prog = ("cmd.exe".to_owned(), Vec::new());

    let shell = registry
        .spawn(SpawnTerminalRequest {
            title: Some("BottomShell".to_owned()),
            cell_index: Some(0),
            program_override: Some(shell_prog.clone()),
            ..Default::default()
        })
        .expect("spawn shell");

    let sid = SessionId::new("agent-sess-1");
    let agent = registry
        .spawn(SpawnTerminalRequest {
            title: Some("Claude Agent".to_owned()),
            cell_index: Some(0), // MUST be ignored for AgentSession
            kind: TerminalKind::AgentSession {
                session_id: sid.clone(),
                engine: EngineKind::Claude,
            },
            program_override: Some(shell_prog),
            ..Default::default()
        })
        .expect("spawn agent");

    assert_eq!(shell.attached_cell, Some(0));
    assert_eq!(agent.attached_cell, None);
    assert!(matches!(
        registry.assign_cell(0, &agent.id),
        Err(TerminalError::AgentNotGridAssignable(_))
    ));

    let s2 = registry.registry_snapshot();
    assert!(!Arc::ptr_eq(&s1, &s2));
    assert!(s2.generation > s1.generation);
    assert_eq!(s2.shells.len(), 1);
    assert_eq!(s2.agent_sessions.len(), 1);
    assert_eq!(s2.terminals.len(), 2);
    assert_eq!(s2.shell_at_cell(0).map(|t| &t.id), Some(&shell.id));
    assert_eq!(s2.terminal_for_session(&sid).map(|t| &t.id), Some(&agent.id));
    assert_eq!(registry.terminal_for_session(&sid), Some(agent.id.clone()));

    let s3 = registry.registry_snapshot();
    assert!(Arc::ptr_eq(&s2, &s3));

    // Killing the shell in cell 0 MUST NOT auto-promote the AgentSession into cell 0!
    registry.kill(&shell.id).expect("kill shell");
    assert!(registry.grid().cells.is_empty());
    assert_eq!(registry.get(&agent.id).unwrap().attached_cell, None);
    registry.terminate(&agent.id).expect("terminate agent");
}

#[test]
fn resizing_grid_1x1_to_1x2_preserves_cell_0_and_auto_mounts_live_shell() {
    let mut registry = TerminalRegistry::new();

    #[cfg(not(windows))]
    let shell_prog = ("/bin/sh".to_owned(), Vec::new());
    #[cfg(windows)]
    let shell_prog = ("cmd.exe".to_owned(), Vec::new());

    let t1 = registry
        .spawn(SpawnTerminalRequest {
            title: Some("Terminal 1".to_owned()),
            cell_index: Some(0),
            program_override: Some(shell_prog.clone()),
            ..Default::default()
        })
        .expect("spawn Terminal 1 in cell 0");
    assert_eq!(t1.attached_cell, Some(0));

    // C-16: `apply_grid_spec` with 1x2 and empty `cells` vec MUST keep Terminal 1 in Cell 0!
    let spec_1x2 = TerminalGridSpec::new(1, 2).expect("1x2 spec");
    assert!(spec_1x2.cells.is_empty());
    let applied = registry
        .apply_grid_spec(spec_1x2)
        .expect("apply 1x2 grid spec");
    assert_eq!(applied.rows, 1);
    assert_eq!(applied.cols, 2);
    assert_eq!(applied.cells.len(), 1);
    assert_eq!(applied.cells[0].cell_index, 0);
    assert_eq!(applied.cells[0].terminal_id, t1.id);
    assert_eq!(registry.get(&t1.id).unwrap().attached_cell, Some(0));

    // Spawn Terminal 2 in cell 1, resize to 2x2 via `apply_grid_spec` -> BOTH cell 0 & 1 preserved
    let t2 = registry
        .spawn(SpawnTerminalRequest {
            title: Some("Terminal 2".to_owned()),
            cell_index: Some(1),
            program_override: Some(shell_prog),
            ..Default::default()
        })
        .expect("spawn Terminal 2 in cell 1");
    let applied_2x2 = registry
        .apply_grid_spec(TerminalGridSpec::new(2, 2).unwrap())
        .expect("apply 2x2 grid spec");
    assert_eq!(applied_2x2.cells.len(), 2);
    assert_eq!(applied_2x2.cells[0].terminal_id, t1.id);
    assert_eq!(applied_2x2.cells[1].terminal_id, t2.id);

    // If cell 0 is detached while a live shell exists, resizing grid auto-mounts a live shell into cell 0
    registry.detach_cell(0).expect("detach cell 0");
    let restored = registry.set_grid(1, 2).expect("set_grid 1x2");
    assert!(
        restored
            .cells
            .iter()
            .any(|a| a.cell_index == 0 && a.terminal_id == t1.id),
        "expected detached live shell Terminal 1 to auto-mount into cell 0"
    );

    registry.kill(&t1.id).expect("kill t1");
    registry.kill(&t2.id).expect("kill t2");
}
