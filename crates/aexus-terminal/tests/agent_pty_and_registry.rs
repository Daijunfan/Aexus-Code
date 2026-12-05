use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use aexus_contract::{
    EngineKind, HostId, HostSource, HostSpec, OsKind, SessionId, TerminalCellAssignment,
    TerminalGridSpec, TerminalKind,
};
use aexus_terminal::{
    PtySession, PtySpawnConfig, SpawnTerminalRequest, SshHostKeyPolicy, TerminalError,
    TerminalRegistry, build_command,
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
fn remote_ssh_program_override_and_remote_command_posix_and_windows() {
    let linux_spec = HostSpec {
        id: HostId::new("linux-dev"),
        name: "Linux Dev".to_owned(),
        alias: "linux-dev".to_owned(),
        hostname: "10.10.0.8".to_owned(),
        port: 2200,
        user: Some("alice".to_owned()),
        identity_file: Some("~/.ssh/id_linux_dev".to_owned()),
        os: OsKind::Linux,
        default_dir: Some("/home/alice/repo".to_owned()),
        source: HostSource::User,
        proxy_jump: Some("jump.internal".to_owned()),
    };

    // 1. Remote POSIX with program_override + env + env_remove + tilde cwd + host-key policy
    let cmd = build_command(&PtySpawnConfig {
        host: linux_spec.id.clone(),
        host_spec: Some(linux_spec.clone()),
        cwd: Some("~/projects/it's here".to_owned()),
        program_override: Some((
            "codex".to_owned(),
            vec!["resume".to_owned(), "abc'123".to_owned()],
        )),
        env: vec![
            ("API_MODE".to_owned(), "fast".to_owned()),
            ("CLAUDECODE".to_owned(), "should_strip".to_owned()),
        ],
        env_remove: vec!["OLD_FLAG".to_owned()],
        ssh_host_key_policy: Some(SshHostKeyPolicy::Off),
        ..Default::default()
    });
    let argv: Vec<String> = cmd
        .get_argv()
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    assert_eq!(argv[0], "ssh");
    assert_eq!(argv[1], "-tt");
    assert!(argv.windows(2).any(|w| w == ["-o", "StrictHostKeyChecking=no"]));
    assert!(argv.windows(2).any(|w| w == ["-p", "2200"]));
    assert!(argv.windows(2).any(|w| w == ["-J", "jump.internal"]));
    assert!(argv.contains(&"alice@10.10.0.8".to_owned()));
    let remote = argv.last().unwrap();
    assert!(remote.contains("cd -- \"$HOME\"/'projects/it'\"'\"'s here' 2>/dev/null"));
    assert!(remote.contains("CLAUDECODE= PATH=\"$HOME/.npm-global/bin:$HOME/.local/bin:$HOME/.gemini/bin:$HOME/.cargo/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\""));
    assert!(remote.contains("OLD_FLAG="));
    assert!(remote.contains("API_MODE='fast'"));
    assert!(remote.contains("exec 'codex' 'resume' 'abc'\"'\"'123'"));
    assert!(!remote.contains("should_strip"));

    // 2. Remote POSIX with explicit remote_command + Inherit host key policy
    let raw_cmd = build_command(&PtySpawnConfig {
        host: linux_spec.id.clone(),
        host_spec: Some(linux_spec),
        cwd: Some("/srv/app".to_owned()),
        remote_command: Some("exec claude --resume r1".to_owned()),
        ssh_host_key_policy: Some(SshHostKeyPolicy::Inherit),
        ..Default::default()
    });
    let raw_argv: Vec<String> = raw_cmd
        .get_argv()
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    assert!(!raw_argv.iter().any(|a| a.starts_with("StrictHostKeyChecking=")));
    let raw_remote = raw_argv.last().unwrap();
    assert!(raw_remote.contains("cd -- '/srv/app' 2>/dev/null"));
    assert!(raw_remote.contains("&& export CLAUDECODE= PATH="));
    assert!(raw_remote.ends_with("&& exec claude --resume r1"));

    // 3. Remote Windows with program_override uses `cd /d` branch (never POSIX `/bin/sh`)
    let win_spec = HostSpec {
        id: HostId::new("win-dev"),
        name: "Win Dev".to_owned(),
        alias: "win-dev".to_owned(),
        hostname: "10.10.0.9".to_owned(),
        port: 22,
        user: Some("bob".to_owned()),
        identity_file: None,
        os: OsKind::Windows,
        default_dir: Some("/C:/work".to_owned()),
        source: HostSource::User,
        proxy_jump: None,
    };
    let win_cmd = build_command(&PtySpawnConfig {
        host: win_spec.id.clone(),
        host_spec: Some(win_spec),
        cwd: Some("/C:/work/my repo".to_owned()),
        program_override: Some((
            "claude".to_owned(),
            vec!["--resume".to_owned(), "win-1".to_owned()],
        )),
        env: vec![("MY_VAR".to_owned(), "1".to_owned())],
        ..Default::default()
    });
    let win_argv: Vec<String> = win_cmd
        .get_argv()
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    assert_eq!(win_argv[0], "ssh");
    let win_remote = win_argv.last().unwrap();
    assert!(win_remote.contains("cd /d \"C:/work/my repo\""));
    assert!(win_remote.contains("set \"CLAUDECODE=\""));
    assert!(win_remote.contains("set \"MY_VAR=1\""));
    assert!(win_remote.contains("claude --resume win-1"));
    assert!(!win_remote.contains("/bin/sh"));
}

#[test]
fn local_build_command_respects_custom_path_and_env_remove() {
    let cmd_custom_path = build_command(&PtySpawnConfig {
        host: HostId::local(),
        env: vec![("PATH".to_owned(), "/custom/only/bin".to_owned())],
        env_remove: vec!["TERM_PROGRAM".to_owned()],
        ..Default::default()
    });
    assert_eq!(cmd_custom_path.get_env("PATH").unwrap(), "/custom/only/bin");
    assert!(cmd_custom_path.get_env("TERM_PROGRAM").is_none());
    assert!(cmd_custom_path.get_env("CLAUDECODE").is_none());
}

#[test]
fn pty_session_telemetry_bell_and_ctrl_c_interrupt() {
    let session = PtySession::spawn(PtySpawnConfig {
        host: HostId::local(),
        cols: 80,
        rows: 16,
        program_override: Some(lightweight_shell_override()),
        ..Default::default()
    })
    .expect("spawn PTY");

    assert!(session.pid().is_some(), "child PID must be captured at spawn");
    assert!(session.started_at_ms() > 0);
    assert_eq!(session.last_input_at_ms(), 0);
    assert_eq!(session.last_bell_at_ms(), None);

    // Emit OSC title (terminated with \x07) — must NOT count as terminal bell!
    #[cfg(not(windows))]
    let osc_cmd = b"printf '\\033]0;TelemetryTitle\\007OSC_DONE\\r\\n'\n";
    #[cfg(windows)]
    let osc_cmd = b"echo OSC_DONE\r\n";

    session.write_input(osc_cmd).expect("write osc cmd");
    assert!(session.last_input_at_ms() > 0);
    assert!(wait_until(Duration::from_secs(5), || {
        session.snapshot().visible_text().contains("OSC_DONE")
    }));
    assert!(session.last_output_at_ms() > 0);
    assert!(session.total_output_bytes() > 0);
    #[cfg(not(windows))]
    {
        assert_eq!(session.snapshot().title.as_deref(), Some("TelemetryTitle"));
        assert_eq!(
            session.last_bell_at_ms(),
            None,
            "OSC terminator must not trigger last_bell_at_ms"
        );

        // Emit a real standalone BEL (\x07) + live preview line
        session
            .write_input(b"printf '\\007BELL_PREVIEW_LINE\\r\\n'\n")
            .expect("write bell");
        assert!(wait_until(Duration::from_secs(5), || {
            session
                .snapshot()
                .visible_text()
                .contains("BELL_PREVIEW_LINE")
                && session.last_bell_at_ms().is_some()
        }));
        assert!(
            session
                .last_non_empty_line()
                .unwrap_or_default()
                .contains("BELL_PREVIEW_LINE")
                || session
                    .read_recent_lines(5)
                    .iter()
                    .any(|l| l.contains("BELL_PREVIEW_LINE"))
        );

        // Run a blocking sleep, interrupt via Ctrl+C (`send_interrupt`), confirm shell stays alive!
        session
            .write_input(b"printf 'SLEEP_ARMED\\r\\n'; sleep 30; echo AFTER_SLEEP_INT\n")
            .expect("start sleep");
        assert!(wait_until(Duration::from_secs(5), || {
            session.snapshot().visible_text().contains("SLEEP_ARMED")
        }));
        thread::sleep(Duration::from_millis(60));
        session.send_interrupt().expect("send Ctrl+C");
        thread::sleep(Duration::from_millis(60));
        session
            .write_input(b"echo SHELL_STILL_ALIVE\n")
            .expect("write probe after interrupt");
        assert!(wait_until(Duration::from_secs(5), || {
            session
                .snapshot()
                .visible_text()
                .contains("SHELL_STILL_ALIVE")
        }));
        assert!(session.is_running());
    }

    session.terminate().expect("terminate session");
    assert!(!session.is_running());
}

#[cfg(unix)]
#[test]
fn pty_session_terminate_cleans_up_child_subtree_without_orphans() {
    // Spawn a shell that traps SIGTERM (forcing escalation) AND spawns a background grandchild `sleep 60`.
    let session = PtySession::spawn(PtySpawnConfig {
        host: HostId::local(),
        cols: 80,
        rows: 10,
        program_override: Some((
            "/bin/sh".to_owned(),
            vec![
                "-c".to_owned(),
                "trap '' TERM; sleep 60 & echo GRANDCHILD_PID=$!; wait".to_owned(),
            ],
        )),
        ..Default::default()
    })
    .expect("spawn subtree PTY");

    let mut grandchild_pid: Option<i32> = None;
    let saw_pid = wait_until(Duration::from_secs(5), || {
        let text = session.snapshot().visible_text();
        if let Some(pos) = text.find("GRANDCHILD_PID=") {
            let digits: String = text[pos + "GRANDCHILD_PID=".len()..]
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if let Ok(p) = digits.parse::<i32>()
                && p > 1
            {
                grandchild_pid = Some(p);
                return true;
            }
        }
        false
    });
    assert!(saw_pid, "expected grandchild PID in PTY output");
    let gpid = grandchild_pid.unwrap();

    // Verify grandchild is alive before terminate().
    // SAFETY: signal 0 only checks process existence.
    let alive_before = unsafe { libc::kill(gpid, 0) == 0 };
    assert!(alive_before, "grandchild {gpid} should be alive before terminate");

    // Terminate with a short 80ms grace -> must escalate to SIGKILL on the process group.
    session
        .terminate_with_grace(Duration::from_millis(80))
        .expect("terminate subtree");
    assert!(!session.is_running());

    let grandchild_dead = wait_until(Duration::from_secs(2), || {
        // SAFETY: signal 0 checks if PID still exists (ESRCH once dead & reaped by init).
        unsafe {
            libc::kill(gpid, 0) != 0
                && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        }
    });
    assert!(
        grandchild_dead,
        "grandchild process {gpid} must not orphan after terminate()"
    );
}

#[test]
fn registry_isolates_agent_sessions_from_bottom_grid_and_broadcast() {
    let mut registry = TerminalRegistry::new();
    registry.set_grid(1, 2).expect("1x2 grid");

    let shell0 = registry
        .spawn(SpawnTerminalRequest {
            title: Some("Shell-0".to_owned()),
            cell_index: Some(0),
            program_override: Some(lightweight_shell_override()),
            ..Default::default()
        })
        .expect("spawn shell0");

    let shell1 = registry
        .spawn(SpawnTerminalRequest {
            title: Some("Shell-1".to_owned()),
            cell_index: Some(1),
            program_override: Some(lightweight_shell_override()),
            ..Default::default()
        })
        .expect("spawn shell1");

    let session_a = SessionId::new("claude-sess-a");
    let agent_a = registry
        .spawn(SpawnTerminalRequest {
            title: Some("Claude A".to_owned()),
            cell_index: Some(0), // MUST NOT auto-assign or displace shell0!
            kind: TerminalKind::AgentSession {
                session_id: session_a.clone(),
                engine: EngineKind::Claude,
            },
            program_override: Some(lightweight_shell_override()),
            ..Default::default()
        })
        .expect("spawn agent_a");

    // Verify shell0 still owns cell 0 and agent_a is detached from bottom grid.
    assert_eq!(registry.get(&shell0.id).unwrap().attached_cell, Some(0));
    assert_eq!(registry.get(&shell1.id).unwrap().attached_cell, Some(1));
    assert_eq!(agent_a.attached_cell, None);
    assert!(agent_a.kind.is_agent_session());
    assert!(agent_a.pid.is_some());
    assert!(agent_a.started_at_ms > 0);

    // Explicit assign_cell / assign_cell_with_size reject AgentSession terminals.
    assert!(matches!(
        registry.assign_cell(0, &agent_a.id),
        Err(TerminalError::AgentNotGridAssignable(_))
    ));
    assert!(matches!(
        registry.assign_cell_with_size(0, &agent_a.id, 100, 30),
        Err(TerminalError::AgentNotGridAssignable(_))
    ));

    // apply_grid_spec strips any AgentSession assignment attempts.
    let mut polluted_spec = TerminalGridSpec::new(1, 2).unwrap();
    polluted_spec.cells = vec![
        TerminalCellAssignment {
            cell_index: 0,
            terminal_id: shell0.id.clone(),
        },
        TerminalCellAssignment {
            cell_index: 1,
            terminal_id: agent_a.id.clone(),
        },
    ];
    let sanitized = registry
        .apply_grid_spec(polluted_spec)
        .expect("apply_grid_spec");
    assert_eq!(sanitized.cells.len(), 1);
    assert_eq!(sanitized.cells[0].terminal_id, shell0.id);

    // Re-attach shell1 to cell 1, then verify broadcast delivers ONLY to shells!
    registry.assign_cell(1, &shell1.id).expect("assign shell1");
    let delivered = registry
        .broadcast(b"echo SHELL_ONLY_BCAST\n")
        .expect("broadcast");
    assert_eq!(delivered.len(), 2);
    assert!(delivered.contains(&shell0.id));
    assert!(delivered.contains(&shell1.id));
    assert!(!delivered.contains(&agent_a.id));

    assert!(wait_until(Duration::from_secs(5), || {
        registry
            .snapshot(&shell0.id)
            .unwrap()
            .visible_text()
            .contains("SHELL_ONLY_BCAST")
            && registry
                .snapshot(&shell1.id)
                .unwrap()
                .visible_text()
                .contains("SHELL_ONLY_BCAST")
    }));
    assert!(
        !registry
            .snapshot(&agent_a.id)
            .unwrap()
            .visible_text()
            .contains("SHELL_ONLY_BCAST"),
        "broadcast MUST NEVER leak into AgentSession PTYs"
    );

    // Verify list_shells, list_agent_sessions, list, terminal_for_session, and cached registry_snapshot.
    assert_eq!(registry.list_shells().len(), 2);
    assert_eq!(registry.list_agent_sessions().len(), 1);
    assert_eq!(registry.list().len(), 3);
    assert_eq!(
        registry.terminal_for_session(&session_a),
        Some(agent_a.id.clone())
    );

    let snap_a = registry.registry_snapshot();
    let snap_b = registry.registry_snapshot();
    assert!(Arc::ptr_eq(&snap_a, &snap_b));
    assert_eq!(snap_a.shells.len(), 2);
    assert_eq!(snap_a.agent_sessions.len(), 1);
    assert_eq!(snap_a.terminals.len(), 3);
    assert_eq!(snap_a.shell_at_cell(0).map(|s| &s.id), Some(&shell0.id));
    assert_eq!(snap_a.shell_at_cell(1).map(|s| &s.id), Some(&shell1.id));
    assert_eq!(
        snap_a.terminal_for_session(&session_a).map(|s| &s.id),
        Some(&agent_a.id)
    );

    // Verify interrupt() and terminate_in_place() keep dead agent scrollback readable!
    registry
        .write(&agent_a.id, b"echo AGENT_OUTPUT_PRESERVED\n")
        .expect("write agent");
    assert!(wait_until(Duration::from_secs(5), || {
        registry
            .snapshot(&agent_a.id)
            .unwrap()
            .visible_text()
            .contains("AGENT_OUTPUT_PRESERVED")
    }));
    registry.interrupt(&agent_a.id).expect("interrupt agent");
    registry
        .terminate_in_place(&agent_a.id)
        .expect("terminate_in_place");
    let dead_summary = registry.get(&agent_a.id).expect("agent remains readable");
    assert!(!dead_summary.running);
    assert!(
        registry
            .snapshot(&agent_a.id)
            .unwrap()
            .visible_text()
            .contains("AGENT_OUTPUT_PRESERVED")
    );

    // Clean up remaining terminals.
    registry.terminate(&agent_a.id).expect("remove agent");
    registry.terminate(&shell0.id).expect("remove shell0");
    registry.terminate(&shell1.id).expect("remove shell1");
    assert_eq!(registry.session_count(), 0);
}

#[cfg(unix)]
#[test]
fn pty_session_detects_leader_exit_even_when_grandchild_holds_slave_fd() {
    let session = PtySession::spawn(PtySpawnConfig {
        host: HostId::local(),
        cols: 80,
        rows: 10,
        program_override: Some((
            "/bin/sh".to_owned(),
            vec![
                "-c".to_owned(),
                "sleep 15 & echo BG_PID=$!; echo LEADER_EXITING; exit 7".to_owned(),
            ],
        )),
        ..Default::default()
    })
    .expect("spawn PTY with background grandchild");

    // Leader must transition to not-running with exit_code == Some(7) within <1.5s
    // without waiting 15s for the background `sleep 15` holding the slave PTY fd!
    assert!(
        wait_until(Duration::from_millis(1500), || !session.is_running()),
        "leader exit must be observed promptly even while grandchild holds slave FD"
    );
    assert_eq!(session.exit_code(), Some(7));
    let visible = session.flush_snapshot().visible_text();
    assert!(visible.contains("LEADER_EXITING"));

    if let Some(pos) = visible.find("BG_PID=") {
        let digits: String = visible[pos + "BG_PID=".len()..]
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if let Ok(bg_pid) = digits.parse::<i32>()
            && bg_pid > 1
        {
            // SAFETY: clean up the test's background `sleep 15` child.
            unsafe {
                let _ = libc::kill(bg_pid, libc::SIGKILL);
            }
        }
    }
}

#[test]
fn focus_escape_preserves_scrollback_and_registry_snapshot_tracks_live_telemetry() {
    let mut registry = TerminalRegistry::new();
    #[cfg(not(windows))]
    let prog = Some((
        "/bin/sh".to_owned(),
        vec![
            "-c".to_owned(),
            "i=1; while [ $i -le 30 ]; do printf 'LINE_%02d\\r\\n' $i; i=$((i+1)); done; cat"
                .to_owned(),
        ],
    ));
    #[cfg(windows)]
    let prog = Some(lightweight_shell_override());

    let summary = registry
        .spawn(SpawnTerminalRequest {
            cols: 60,
            rows: 6,
            program_override: prog,
            ..Default::default()
        })
        .expect("spawn terminal");

    #[cfg(not(windows))]
    {
        assert!(wait_until(Duration::from_secs(5), || {
            registry.snapshot(&summary.id).unwrap().history_size >= 10
        }));
        registry.mark_seen(&summary.id).expect("mark seen");
        let snap_clean = registry.registry_snapshot();
        assert!(!snap_clean.get(&summary.id).unwrap().unread_output);

        // Scroll up into history, then emit synthetic Focus In/Out (`?1004h`): must NOT yank to 0!
        registry
            .scroll_display(&summary.id, 8)
            .expect("scroll up 8 lines");
        assert!(wait_until(Duration::from_secs(2), || {
            registry.snapshot(&summary.id).unwrap().display_offset == 8
        }));
        registry
            .write(&summary.id, b"\x1b[O")
            .expect("send focus out");
        registry
            .write(&summary.id, b"\x1b[I")
            .expect("send focus in");
        assert_eq!(registry.snapshot(&summary.id).unwrap().display_offset, 8);
        assert_eq!(
            registry.get(&summary.id).unwrap().last_input_at_ms,
            0,
            "synthetic focus report must not fake user input timestamp"
        );

        // Genuine user input snaps back to bottom and invalidates cached registry_snapshot!
        registry
            .write(&summary.id, b"hello_live\n")
            .expect("send real input");
        assert!(wait_until(Duration::from_secs(3), || {
            let s = registry.registry_snapshot();
            let item = s.get(&summary.id).unwrap();
            item.unread_output && item.last_input_at_ms > 0
        }));
    }

    registry.kill(&summary.id).expect("cleanup terminal");
}
