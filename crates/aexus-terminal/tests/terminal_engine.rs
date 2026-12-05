use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use aexus_contract::{
    HostId, HostSource, HostSpec, OsKind, ResourceId, TerminalGridError, TerminalRouteContext,
    TerminalRoutingLevel,
};
use aexus_terminal::{
    PtySession, PtySpawnConfig, SpawnTerminalRequest, TerminalColor, TerminalError,
    TerminalGridPreset, TerminalRegistry, VtActorConfig, VtActorHandle, build_ssh_command,
    resolve_terminal_target,
};

fn wait_until<F>(timeout: Duration, mut predicate: F) -> bool
where
    F: FnMut() -> bool,
{
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if predicate() {
            return true;
        }
        thread::sleep(Duration::from_millis(20));
    }
    predicate()
}

fn lightweight_shell_override() -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        ("cmd.exe".to_owned(), Vec::new())
    }
    #[cfg(not(windows))]
    {
        ("/bin/sh".to_owned(), Vec::new())
    }
}

#[test]
fn real_local_pty_echo_and_read_recent_lines() {
    let session = PtySession::spawn(PtySpawnConfig {
        host: HostId::local(),
        cols: 100,
        rows: 24,
        ..Default::default()
    })
    .expect("spawn local PTY");

    assert!(session.is_running());
    session
        .write_input(b"echo AEXUS_PTY_OK\n")
        .expect("write echo command");

    let found = wait_until(Duration::from_secs(5), || {
        session.snapshot().visible_text().contains("AEXUS_PTY_OK")
    });
    assert!(
        found,
        "expected VT snapshot to contain AEXUS_PTY_OK, got:\n{}",
        session.snapshot().visible_text()
    );

    let recent = session.read_recent_lines(20);
    assert!(
        recent.iter().any(|line| line.contains("AEXUS_PTY_OK")),
        "expected read_recent_lines to contain AEXUS_PTY_OK, got: {recent:?}"
    );

    session.kill().expect("kill PTY");
}

#[test]
fn vt_actor_parses_ansi_styles_title_and_dirty_rows() {
    let vt = VtActorHandle::spawn(VtActorConfig {
        cols: 60,
        rows: 10,
        scrollback_lines: 200,
        channel_capacity: 32,
    });

    // OSC title + SGR bold/italic/underline + truecolor RGB fg/bg
    vt.feed_bytes(
        b"\x1b]0;AexusVT\x07\x1b[1;3;4;38;2;12;34;56;48;2;90;80;70mHello\x1b[0m\r\nRow2".to_vec(),
    );
    let snap1 = vt.flush_snapshot();

    assert_eq!(snap1.title.as_deref(), Some("AexusVT"));
    assert_eq!(snap1.rows_data[0].text, "Hello");
    assert_eq!(snap1.rows_data[1].text, "Row2");
    assert!(snap1.dirty_rows[0]);
    assert!(snap1.dirty_rows[1]);

    let h_cell = &snap1.rows_data[0].cells[0];
    assert_eq!(h_cell.ch, 'H');
    assert!(h_cell.bold());
    assert!(h_cell.italic());
    assert!(h_cell.underline());
    assert_eq!(h_cell.fg, TerminalColor::Rgb { r: 12, g: 34, b: 56 });
    assert_eq!(h_cell.bg, TerminalColor::Rgb { r: 90, g: 80, b: 70 });

    // Mutate only row 1; row 0 should now report dirty=false
    vt.feed_bytes(b"!".to_vec());
    let snap2 = vt.flush_snapshot();
    assert!(snap2.generation > snap1.generation);
    assert!(!snap2.dirty_rows[0], "unchanged row 0 should not be dirty");
    assert!(snap2.dirty_rows[1], "updated row 1 should be dirty");
    assert_eq!(snap2.rows_data[1].text, "Row2!");
}

#[test]
fn five_level_smart_terminal_routing_priority() {
    // Level 1: Left sidebar selected host wins over all lower levels
    let ctx_l1 = TerminalRouteContext {
        sidebar_selected_host: Some(HostId::new("prod-sidebar")),
        active_cloud_host: Some(HostId::new("cloud-studio")),
        active_session_cwd: Some(ResourceId::remote("ai-box", "/srv/ai")),
        active_file_workspace: Some(ResourceId::local("/workspace/repo")),
        fallback_cwd: "/fallback/dir".to_owned(),
    };
    let (host, cwd, level) = resolve_terminal_target(&ctx_l1);
    assert_eq!(host, HostId::new("prod-sidebar"));
    assert_eq!(cwd, "~");
    assert_eq!(level, TerminalRoutingLevel::ExplicitTarget);
    assert_eq!(level.level(), 1);

    // Level 2: Active Cloud Host Studio host wins over levels 3-5
    let ctx_l2 = TerminalRouteContext {
        sidebar_selected_host: None,
        active_cloud_host: Some(HostId::new("cloud-studio")),
        active_session_cwd: Some(ResourceId::remote("cloud-studio", "/opt/app")),
        active_file_workspace: Some(ResourceId::local("/workspace/repo")),
        fallback_cwd: "/fallback/dir".to_owned(),
    };
    let (host, cwd, level) = resolve_terminal_target(&ctx_l2);
    assert_eq!(host, HostId::new("cloud-studio"));
    assert_eq!(cwd, "/opt/app");
    assert_eq!(level, TerminalRoutingLevel::ActiveCloudHost);
    assert_eq!(level.level(), 2);

    // Level 3: Active AI session remote cwd wins over levels 4-5
    let ctx_l3 = TerminalRouteContext {
        sidebar_selected_host: None,
        active_cloud_host: None,
        active_session_cwd: Some(ResourceId::remote("ai-box", "/srv/ai")),
        active_file_workspace: Some(ResourceId::local("/workspace/repo")),
        fallback_cwd: "/fallback/dir".to_owned(),
    };
    let (host, cwd, level) = resolve_terminal_target(&ctx_l3);
    assert_eq!(host, HostId::new("ai-box"));
    assert_eq!(cwd, "/srv/ai");
    assert_eq!(level, TerminalRoutingLevel::ActiveSessionCwd);
    assert_eq!(level.level(), 3);

    // Level 4: Active editor file workspace wins over level 5
    let ctx_l4 = TerminalRouteContext {
        sidebar_selected_host: None,
        active_cloud_host: None,
        active_session_cwd: None,
        active_file_workspace: Some(ResourceId::local("/workspace/repo")),
        fallback_cwd: "/fallback/dir".to_owned(),
    };
    let (host, cwd, level) = resolve_terminal_target(&ctx_l4);
    assert_eq!(host, HostId::local());
    assert_eq!(cwd, "/workspace/repo");
    assert_eq!(level, TerminalRoutingLevel::ActiveFileWorkspace);
    assert_eq!(level.level(), 4);

    // Level 5: Fallback workspace / user home dir
    let ctx_l5 = TerminalRouteContext {
        sidebar_selected_host: None,
        active_cloud_host: None,
        active_session_cwd: None,
        active_file_workspace: None,
        fallback_cwd: "/fallback/dir".to_owned(),
    };
    let (host, cwd, level) = resolve_terminal_target(&ctx_l5);
    assert_eq!(host, HostId::local());
    assert_eq!(cwd, "/fallback/dir");
    assert_eq!(level, TerminalRoutingLevel::FallbackCwd);
    assert_eq!(level.level(), 5);

    // Level 5 with empty fallback falls back to user home dir
    let ctx_l5_empty = TerminalRouteContext {
        sidebar_selected_host: None,
        active_cloud_host: None,
        active_session_cwd: None,
        active_file_workspace: None,
        fallback_cwd: "   ".to_owned(),
    };
    let (host, cwd, level) = resolve_terminal_target(&ctx_l5_empty);
    assert_eq!(host, HostId::local());
    assert!(!cwd.is_empty());
    assert_eq!(level, TerminalRoutingLevel::FallbackCwd);
}

#[test]
fn grid_4x4_shrink_to_1x1_preserves_all_16_live_sessions() {
    let mut registry = TerminalRegistry::new();
    let spec = registry
        .apply_preset(TerminalGridPreset::Grid4x4)
        .expect("apply 4x4 preset");
    assert_eq!(spec.cell_count(), 16);

    let mut ids = Vec::with_capacity(16);
    for cell_idx in 0..16 {
        let summary = registry
            .spawn(SpawnTerminalRequest {
                host: HostId::local(),
                title: Some(format!("T{cell_idx}")),
                cols: 80,
                rows: 24,
                cell_index: Some(cell_idx),
                program_override: Some(lightweight_shell_override()),
                ..Default::default()
            })
            .expect("spawn terminal for 4x4 cell");
        assert_eq!(summary.attached_cell, Some(cell_idx));
        ids.push(summary.id);
    }

    assert_eq!(registry.session_count(), 16);
    assert_eq!(registry.live_count(), 16);

    // Shrink 4x4 -> 1x1: Structural Fix #4 guarantees zero detached terminals are killed!
    let shrunk = registry.set_grid(1, 1).expect("shrink grid to 1x1");
    assert_eq!(shrunk.cell_count(), 1);
    assert_eq!(shrunk.cells.len(), 1);
    assert_eq!(shrunk.cells[0].terminal_id, ids[0]);

    assert_eq!(registry.session_count(), 16);
    assert_eq!(
        registry.live_count(),
        16,
        "shrinking grid must NEVER kill detached terminals"
    );

    for (idx, id) in ids.iter().enumerate() {
        let summary = registry.get(id).expect("session still present");
        assert!(summary.running, "terminal {idx} must still be running");
        if idx == 0 {
            assert_eq!(summary.attached_cell, Some(0));
        } else {
            assert_eq!(summary.attached_cell, None);
        }
    }

    // Reattach detached terminal #15 into cell 0 and verify it is still interactive
    registry
        .assign_cell_with_size(0, &ids[15], 90, 30)
        .expect("reattach terminal 15 to cell 0");
    assert_eq!(registry.get(&ids[15]).unwrap().attached_cell, Some(0));
    assert_eq!(registry.get(&ids[0]).unwrap().attached_cell, None);
    assert_eq!(registry.live_count(), 16);

    registry
        .write(&ids[15], b"echo REATTACHED_T15_OK\n")
        .expect("write to reattached terminal");
    let found = wait_until(Duration::from_secs(5), || {
        registry
            .snapshot(&ids[15])
            .unwrap()
            .visible_text()
            .contains("REATTACHED_T15_OK")
    });
    assert!(found, "reattached terminal #15 should remain interactive");
}

#[test]
fn broadcast_targets_only_visible_grid_cells() {
    let mut registry = TerminalRegistry::new();
    registry.set_grid(1, 2).expect("set 1x2 grid");

    let t0 = registry
        .spawn(SpawnTerminalRequest {
            cell_index: Some(0),
            program_override: Some(lightweight_shell_override()),
            ..Default::default()
        })
        .expect("spawn t0")
        .id;
    let t1 = registry
        .spawn(SpawnTerminalRequest {
            cell_index: Some(1),
            program_override: Some(lightweight_shell_override()),
            ..Default::default()
        })
        .expect("spawn t1")
        .id;
    let detached = registry
        .spawn(SpawnTerminalRequest {
            cell_index: None,
            program_override: Some(lightweight_shell_override()),
            ..Default::default()
        })
        .expect("spawn detached")
        .id;

    let targets = registry
        .broadcast(b"echo AEXUS_BCAST_99\n")
        .expect("broadcast input");
    assert_eq!(targets.len(), 2);
    assert!(targets.contains(&t0));
    assert!(targets.contains(&t1));
    assert!(!targets.contains(&detached));

    let both_received = wait_until(Duration::from_secs(5), || {
        registry
            .snapshot(&t0)
            .unwrap()
            .visible_text()
            .contains("AEXUS_BCAST_99")
            && registry
                .snapshot(&t1)
                .unwrap()
                .visible_text()
                .contains("AEXUS_BCAST_99")
    });
    assert!(both_received, "all visible cells should receive broadcast");
    assert!(
        !registry
            .snapshot(&detached)
            .unwrap()
            .visible_text()
            .contains("AEXUS_BCAST_99"),
        "detached background terminal must not receive grid broadcast"
    );
}

#[test]
fn hundred_logical_grid_cells_and_high_volume_stdout_backpressure() {
    // 1. Validate 100 logical grid cells cap & presets
    let mut registry = TerminalRegistry::new();
    let grid100 = registry.set_grid(10, 10).expect("10x10 = 100 cells valid");
    assert_eq!(grid100.cell_count(), 100);
    let grid20x5 = registry.set_grid(20, 5).expect("20x5 = 100 cells valid");
    assert_eq!(grid20x5.cell_count(), 100);

    assert!(matches!(
        registry.set_grid(11, 10),
        Err(TerminalError::Grid(TerminalGridError::TooManyCells(110)))
    ));
    assert!(matches!(
        registry.set_grid(0, 5),
        Err(TerminalError::Grid(TerminalGridError::InvalidRows(0)))
    ));
    assert!(matches!(
        registry.set_grid(1, 21),
        Err(TerminalError::Grid(TerminalGridError::InvalidCols(21)))
    ));

    for preset in TerminalGridPreset::ALL {
        assert_eq!(TerminalGridPreset::from_label(preset.label()), Some(preset));
        let spec = preset.to_spec();
        assert!(spec.validate().is_ok());
    }

    // 2. High-volume bounded-channel backpressure stress on VtActorHandle
    let vt = Arc::new(VtActorHandle::spawn(VtActorConfig {
        cols: 80,
        rows: 24,
        scrollback_lines: 500,
        channel_capacity: 8,
    }));

    let reader_vt = Arc::clone(&vt);
    let reader_thread = thread::spawn(move || {
        let mut reads = 0usize;
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            let snap = reader_vt.snapshot();
            reads += 1;
            if snap.visible_text().contains("VT_BACKPRESSURE_SENTINEL") {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        reads
    });

    // Pump 40,000 lines (~3MB) through an 8-slot bounded channel
    let chunk: Vec<u8> = (0..100)
        .map(|i| format!("flood-line-{i:04}-abcdefghijklmnopqrstuvwxyz0123456789\r\n"))
        .collect::<String>()
        .into_bytes();
    for _ in 0..400 {
        assert!(vt.feed_bytes(chunk.clone()));
    }
    assert!(vt.feed_bytes(b"VT_BACKPRESSURE_SENTINEL\r\n".to_vec()));

    let final_snap = vt.flush_snapshot();
    let reader_count = reader_thread.join().expect("reader thread joined");
    assert!(reader_count > 0);
    assert!(final_snap.scrollback_len <= 500);
    assert!(
        final_snap.visible_text().contains("VT_BACKPRESSURE_SENTINEL"),
        "sentinel must survive high-volume flood"
    );

    // 3. Real PTY flood backpressure test
    let flood_pty = PtySession::spawn(PtySpawnConfig {
        host: HostId::local(),
        cols: 80,
        rows: 24,
        scrollback_lines: 500,
        channel_capacity: 16,
        program_override: Some(lightweight_shell_override()),
        ..Default::default()
    })
    .expect("spawn flood PTY");

    #[cfg(not(windows))]
    let flood_cmd = b"awk 'BEGIN{for(i=1;i<=15000;i++) print \"PTY_FLOOD_\" i}'; echo PTY_FLOOD_DONE\n";
    #[cfg(windows)]
    let flood_cmd = b"for /L %i in (1,1,5000) do @echo PTY_FLOOD_%i & echo PTY_FLOOD_DONE\r\n";

    flood_pty.write_input(flood_cmd).expect("write flood cmd");
    let done = wait_until(Duration::from_secs(10), || {
        flood_pty.snapshot().visible_text().contains("PTY_FLOOD_DONE")
    });
    assert!(done, "real PTY should survive high-volume stdout flood");
    assert!(flood_pty.snapshot().scrollback_len <= 500);
}

#[test]
fn transactional_switch_terminal_host_failure_keeps_original_alive() {
    let mut registry = TerminalRegistry::new();
    registry.set_grid(1, 1).expect("set 1x1 grid");

    let original = registry
        .spawn(SpawnTerminalRequest {
            host: HostId::local(),
            title: Some("Primary".to_owned()),
            cols: 80,
            rows: 24,
            cell_index: Some(0),
            program_override: Some(lightweight_shell_override()),
            ..Default::default()
        })
        .expect("spawn original terminal");

    registry
        .write(&original.id, b"echo ORIGINAL_BEFORE_SWITCH\n")
        .expect("write initial marker");
    assert!(wait_until(Duration::from_secs(5), || {
        registry
            .snapshot(&original.id)
            .unwrap()
            .visible_text()
            .contains("ORIGINAL_BEFORE_SWITCH")
    }));

    // Failure case 1: spawn fails (non-existent local working directory)
    let err1 = registry.switch_terminal_host(
        &original.id,
        HostId::local(),
        Some("/definitely/nonexistent/aexus/switch/dir".to_owned()),
    );
    assert!(
        matches!(err1, Err(TerminalError::SwitchHostFailed { .. })),
        "expected SwitchHostFailed on bad cwd, got: {err1:?}"
    );

    // Failure case 2: readiness fails (replacement process exits immediately with non-zero code)
    #[cfg(not(windows))]
    let failing_prog = ("/bin/sh".to_owned(), vec!["-c".to_owned(), "exit 42".to_owned()]);
    #[cfg(windows)]
    let failing_prog = ("cmd.exe".to_owned(), vec!["/C".to_owned(), "exit 42".to_owned()]);

    let err2 = registry.switch_terminal_host_with_options(
        &original.id,
        HostId::local(),
        None,
        Some(failing_prog),
        Duration::from_millis(250),
    );
    assert!(
        matches!(err2, Err(TerminalError::SwitchHostFailed { .. })),
        "expected SwitchHostFailed on immediate exit, got: {err2:?}"
    );

    // Original terminal MUST remain 100% intact, attached to cell 0, and interactive!
    let summary_after = registry.get(&original.id).expect("original still exists");
    assert!(summary_after.running);
    assert_eq!(summary_after.host, HostId::local());
    assert_eq!(summary_after.attached_cell, Some(0));
    assert!(
        registry
            .snapshot(&original.id)
            .unwrap()
            .visible_text()
            .contains("ORIGINAL_BEFORE_SWITCH"),
        "original VT state must remain intact after failed switch"
    );

    registry
        .write(&original.id, b"echo ORIGINAL_STILL_ALIVE\n")
        .expect("original terminal must still accept input");
    assert!(wait_until(Duration::from_secs(5), || {
        registry
            .snapshot(&original.id)
            .unwrap()
            .visible_text()
            .contains("ORIGINAL_STILL_ALIVE")
    }));

    // Success case: transactional swap to a valid directory succeeds cleanly
    let temp_dir = std::env::temp_dir().to_string_lossy().into_owned();
    let swapped = registry
        .switch_terminal_host_with_options(
            &original.id,
            HostId::local(),
            Some(temp_dir.clone()),
            Some(lightweight_shell_override()),
            Duration::from_millis(60),
        )
        .expect("transactional switch to valid temp dir should succeed");
    assert_eq!(swapped.id, original.id);
    assert_eq!(swapped.cwd, temp_dir);
    assert_eq!(swapped.attached_cell, Some(0));
    assert!(swapped.running);
}

#[test]
fn ssh_command_builder_formats_interactive_tt_and_cwd() {
    let spec = HostSpec {
        id: HostId::new("prod-ubuntu"),
        alias: "prod-ubuntu".to_owned(),
        name: "Prod Ubuntu".to_owned(),
        hostname: "10.0.0.12".to_owned(),
        port: 2222,
        user: Some("deploy".to_owned()),
        identity_file: Some("/Users/dev/.ssh/id_ed25519".to_owned()),
        os: OsKind::Ubuntu,
        default_dir: Some("/srv/app".to_owned()),
        source: HostSource::User,
        proxy_jump: Some("bastion".to_owned()),
    };

    let cmd = build_ssh_command(&spec.id, Some(&spec), Some("/srv/my app"));
    let argv: Vec<String> = cmd
        .get_argv()
        .iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();

    assert_eq!(argv[0], "ssh");
    assert_eq!(argv[1], "-tt");
    assert!(argv.windows(2).any(|w| w == ["-p", "2222"]));
    assert!(argv.windows(2).any(|w| w == ["-i", "/Users/dev/.ssh/id_ed25519"]));
    assert!(argv.windows(2).any(|w| w == ["-J", "bastion"]));
    assert!(argv.contains(&"deploy@10.0.0.12".to_owned()));
    assert!(
        argv.last()
            .unwrap()
            .contains("cd -- '/srv/my app' 2>/dev/null")
            && argv
                .last()
                .unwrap()
                .contains("&& exec \"${SHELL:-/bin/sh}\" -l")
    );

    // Tilde-prefixed remote cwd must expand $HOME cleanly without single-quoting '~'
    let cmd_tilde = build_ssh_command(&spec.id, Some(&spec), Some("~/work/my repo"));
    let argv_tilde: Vec<String> = cmd_tilde
        .get_argv()
        .iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    assert!(
        argv_tilde
            .last()
            .unwrap()
            .contains("cd -- \"$HOME\"/'work/my repo' 2>/dev/null")
            && argv_tilde
                .last()
                .unwrap()
                .contains("&& exec \"${SHELL:-/bin/sh}\" -l"),
        "expected HOME-expanded tilde path, got: {:?}",
        argv_tilde.last()
    );

    // Bare '~' omits redundant cd
    let cmd_home = build_ssh_command(&spec.id, Some(&spec), Some("~"));
    let argv_home: Vec<String> = cmd_home
        .get_argv()
        .iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    assert_eq!(argv_home.last().unwrap(), "deploy@10.0.0.12");
}

#[test]
fn registry_swap_cells_and_kill_auto_reattaches_background_session() {
    let mut registry = TerminalRegistry::new();
    registry.set_grid(1, 2).expect("1x2 grid");

    let t0 = registry
        .spawn(SpawnTerminalRequest {
            title: Some("First".to_owned()),
            cell_index: Some(0),
            program_override: Some(lightweight_shell_override()),
            ..Default::default()
        })
        .expect("spawn t0")
        .id;
    let t1 = registry
        .spawn(SpawnTerminalRequest {
            title: Some("Second".to_owned()),
            cell_index: Some(1),
            program_override: Some(lightweight_shell_override()),
            ..Default::default()
        })
        .expect("spawn t1")
        .id;
    let bg = registry
        .spawn(SpawnTerminalRequest {
            title: Some("Background".to_owned()),
            cell_index: None,
            program_override: Some(lightweight_shell_override()),
            ..Default::default()
        })
        .expect("spawn bg")
        .id;

    registry.swap_cells(0, 1).expect("swap cells 0 and 1");
    assert_eq!(registry.get(&t0).unwrap().attached_cell, Some(1));
    assert_eq!(registry.get(&t1).unwrap().attached_cell, Some(0));

    // Killing cell 0's session automatically promotes detached bg into cell 0!
    registry.kill(&t1).expect("kill t1");
    assert_eq!(registry.get(&bg).unwrap().attached_cell, Some(0));
    assert_eq!(registry.get(&t0).unwrap().attached_cell, Some(1));
}
