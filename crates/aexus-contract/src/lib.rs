//! Core domain types, strongly-typed IDs, IPC contracts, and shared models
//! for all Aexus Code crates. Zero GPUI dependencies.

pub mod app;
pub mod cache;
pub mod editor;
pub mod host;
pub mod ids;
pub mod ipc;
pub mod session;
pub mod surface;
pub mod terminal;
pub mod workspace;

pub const CRATE_NAME: &str = "aexus-contract";

pub use app::{
    AppLayoutState, AppStatusSnapshot, CenterViewKind, LayoutPreset, ModeLayoutMemory, PanelId,
    ParseVariantError, ThemeKind, UiBoundsRect, UiInputModifiers, UiInspectSnapshot, UiKeyInput,
    UiMouseButton, UiMouseEventKind, UiMouseInput, WorkbenchMode,
};
pub use cache::TwoGenCache;
pub use editor::{
    DEFAULT_EXCERPT_CONTEXT_LINES, DiffHunkSummary, DiffScope, EditorTabSummary,
    ExcerptSliceRequest, LineEnding, ReviewNote, SaveFileOutcome,
};
pub use host::{
    HostProbeResult, HostSource, HostSpec, OsKind, ParseOsKindError, RemoteExecResult,
};
pub use ids::{
    DocRevision, DocumentId, HostId, HunkId, LayoutEpoch, ResourceId, ReviewNoteId, SessionId,
    SurfaceId, TerminalId, UriParseError, WorkspaceId,
};
pub use ipc::{IpcCommand, IpcRequest, IpcResponse, IpcStreamFrame, default_ipc_socket_path};
pub use session::{
    ActiveSessionActivity, ActiveSessionSnapshot, ContextChip, ContextChipKind, EngineKind,
    EngineProbeStatus, ModelDescriptor, ParseEngineKindError, ParseSessionRuntimeModeError,
    ParseThinkingEffortError, SessionEvent, SessionEventKind, SessionOverrideRecord,
    SessionRuntimeMode, SessionState, SessionSummary, ThinkingEffort,
};
pub use surface::{SurfaceDescriptor, SurfaceMountState};
pub use terminal::{
    TERMINAL_GRID_MAX_CELLS, TERMINAL_GRID_MAX_DIM, TERMINAL_GRID_MIN_DIM,
    TerminalCellAssignment, TerminalGridError, TerminalGridSpec, TerminalKind,
    TerminalRouteContext, TerminalRoutingLevel, TerminalSummary,
};
pub use workspace::{
    AdeSessionGroup, FileEntry, GitFileStatus, JumpItem, JumpItemKind, SearchMatch,
    WorkspaceFolder, WorkspaceGitStatusSummary, WorkspaceListItem, WorktreeInfo,
};

#[cfg(test)]
mod tests {
    use std::str::FromStr;

    use chrono::Utc;

    use super::*;

    #[test]
    fn resource_uri_roundtrip_local_unix_and_windows() {
        let unix = ResourceId::local("/Users/djf/develop/Aexus Code/src/lib.rs");
        let uri = unix.to_uri();
        assert_eq!(uri, "file:///Users/djf/develop/Aexus%20Code/src/lib.rs");
        assert_eq!(ResourceId::from_uri(&uri).unwrap(), unix);

        let win = ResourceId::local("C:/Users/dev/project/main.rs");
        let win_uri = win.to_uri();
        assert_eq!(win_uri, "file:///C:/Users/dev/project/main.rs");
        assert_eq!(ResourceId::from_uri(&win_uri).unwrap(), win);

        let localhost = ResourceId::from_uri("file://localhost/tmp/test.txt").unwrap();
        assert!(localhost.is_local());
        assert_eq!(localhost.path, "/tmp/test.txt");

        // Fragment/query suffixes are stripped while encoded %23/%3F roundtrip intact
        let with_frag = ResourceId::from_uri("file:///Users/dev/src/lib.rs?line=10#L42").unwrap();
        assert_eq!(with_frag.path, "/Users/dev/src/lib.rs");
        let literal_special = ResourceId::local("/Users/dev/c#_notes/what?.md");
        let special_uri = literal_special.to_uri();
        assert_eq!(special_uri, "file:///Users/dev/c%23_notes/what%3F.md");
        assert_eq!(ResourceId::from_uri(&special_uri).unwrap(), literal_special);

        // Windows VS Code %3A / backslash normalization & control-byte safety
        let vscode_win = ResourceId::from_uri("file:///c%3A%5CUsers%5Cdev%5Cmain.rs#L1").unwrap();
        assert_eq!(vscode_win.path, "c:/Users/dev/main.rs");
        let ctrl_res = ResourceId::local("/tmp/line\nbreak\tfile.txt");
        let ctrl_uri = ctrl_res.to_uri();
        assert!(!ctrl_uri.contains('\n') && !ctrl_uri.contains('\t'));
        assert_eq!(ResourceId::from_uri(&ctrl_uri).unwrap(), ctrl_res);

        // Non-localhost UNC host starting with "localhost" must not lose prefix
        let unc = ResourceId::from_uri("file://localhostname/share/doc.rs").unwrap();
        assert_eq!(unc.path, "localhostname/share/doc.rs");

        // Unix IPC socket fallback when HOME is empty or has trailing slash
        assert_eq!(
            ipc::resolve_unix_ipc_socket_path(Some("")),
            "/tmp/.aexus-code/aexus-code.sock"
        );
        assert_eq!(
            ipc::resolve_unix_ipc_socket_path(Some("/Users/djf/")),
            "/Users/djf/.aexus-code/aexus-code.sock"
        );
    }

    #[test]
    fn resource_uri_roundtrip_remote_ssh() {
        let remote = ResourceId::remote("prod-ubuntu", "/home/ubuntu/my app/Cargo.toml");
        let uri = remote.to_uri();
        assert_eq!(uri, "aexus-ssh://prod-ubuntu/home/ubuntu/my%20app/Cargo.toml");
        let parsed = ResourceId::from_uri(&uri).unwrap();
        assert_eq!(parsed, remote);
        assert!(!parsed.is_local());
        assert_eq!(parsed.host.as_str(), "prod-ubuntu");

        let root_only = ResourceId::from_uri("aexus-ssh://kali-box").unwrap();
        assert_eq!(root_only.host.as_str(), "kali-box");
        assert_eq!(root_only.path, "/");
    }

    #[test]
    fn resource_uri_roundtrip_utf8_ssh_without_mojibake() {
        let remote = ResourceId::remote("kali-linux1", "/home/kali/Kali 团队");
        let uri = remote.to_uri();
        assert_eq!(uri, "aexus-ssh://kali-linux1/home/kali/Kali%20团队");
        assert!(!uri.contains('å'));
        assert_eq!(ResourceId::from_uri(&uri).unwrap(), remote);

        // Also decode percent-encoded multi-byte UTF-8 sequences cleanly
        let pct_uri = "aexus-ssh://kali-linux1/home/kali/Kali%20%E5%9B%A2%E9%98%9F";
        let decoded = ResourceId::from_uri(pct_uri).unwrap();
        assert_eq!(decoded, remote);
        assert_eq!(decoded.to_uri(), "aexus-ssh://kali-linux1/home/kali/Kali%20团队");
    }

    #[test]
    fn resource_uri_rejects_invalid_inputs() {
        assert!(matches!(
            ResourceId::from_uri("https://example.com/file.rs"),
            Err(UriParseError::UnsupportedScheme(_))
        ));
        assert!(matches!(
            ResourceId::from_uri("aexus-ssh:///missing-host"),
            Err(UriParseError::MissingHost(_))
        ));
        assert!(matches!(
            ResourceId::from_uri("file://"),
            Err(UriParseError::MissingPath(_))
        ));
        assert!(matches!(
            ResourceId::from_uri("file:///bad%2Gescape"),
            Err(UriParseError::InvalidPercentEncoding(_))
        ));
    }

    #[test]
    fn id_serialization_and_host_local() {
        assert_eq!(HostId::local().as_str(), "local");
        assert!(HostId::local().is_local());
        assert!(!HostId::new("cloud-1").is_local());

        let ws = WorkspaceId::new("ws-42");
        let json = serde_json::to_string(&ws).unwrap();
        assert_eq!(json, "\"ws-42\"");
        assert_eq!(serde_json::from_str::<WorkspaceId>(&json).unwrap(), ws);

        let epoch = LayoutEpoch::new(7);
        assert_eq!(epoch.next(), LayoutEpoch::new(8));
        assert_eq!(serde_json::to_string(&epoch).unwrap(), "7");
        assert_eq!(serde_json::from_str::<LayoutEpoch>("7").unwrap(), epoch);

        let rev = DocRevision::new(3);
        assert_eq!(serde_json::to_string(&rev).unwrap(), "3");
        assert_eq!(serde_json::from_str::<DocRevision>("3").unwrap(), rev);
    }

    #[test]
    fn engine_kind_parsing_and_aliases() {
        assert_eq!(EngineKind::from_str("claude").unwrap(), EngineKind::Claude);
        assert_eq!(
            EngineKind::from_str("claude-code").unwrap(),
            EngineKind::Claude
        );
        assert_eq!(
            EngineKind::from_str("aexus-claude").unwrap(),
            EngineKind::Claude
        );
        assert_eq!(EngineKind::from_str("agy").unwrap(), EngineKind::Antigravity);
        assert_eq!(
            EngineKind::from_str("ANTIGRAVITY").unwrap(),
            EngineKind::Antigravity
        );
        assert_eq!(EngineKind::from_str("codex").unwrap(), EngineKind::Codex);
        assert_eq!(EngineKind::from_str("kilo").unwrap(), EngineKind::Kilo);
        assert_eq!(
            EngineKind::from_str("opencode").unwrap(),
            EngineKind::Opencode
        );
        assert_eq!(EngineKind::from_str("dsh").unwrap(), EngineKind::Dsh);
        assert_eq!(EngineKind::from_str("cline").unwrap(), EngineKind::Cline);
        assert_eq!(EngineKind::from_str("pi").unwrap(), EngineKind::Pi);
        assert!(EngineKind::from_str("unknown-engine").is_err());

        for engine in EngineKind::ALL {
            assert_eq!(EngineKind::from_str(engine.as_str()).unwrap(), engine);
            assert!(!engine.display_name().is_empty());
        }
    }

    #[test]
    fn thinking_effort_clamping_rules() {
        let carbon = [
            ThinkingEffort::Low,
            ThinkingEffort::Medium,
            ThinkingEffort::High,
        ];
        assert_eq!(
            ThinkingEffort::XHigh.clamp_to_supported(&carbon),
            Some(ThinkingEffort::High)
        );
        assert_eq!(
            ThinkingEffort::Max.clamp_to_supported(&carbon),
            Some(ThinkingEffort::High)
        );
        assert_eq!(
            ThinkingEffort::Medium.clamp_to_supported(&carbon),
            Some(ThinkingEffort::Medium)
        );
        assert_eq!(ThinkingEffort::High.clamp_to_supported(&[]), None);
    }

    #[test]
    fn terminal_grid_validation() {
        assert!(TerminalGridSpec::new(1, 1).is_ok());
        assert!(TerminalGridSpec::new(10, 10).is_ok());
        assert!(TerminalGridSpec::new(20, 5).is_ok());
        assert!(matches!(
            TerminalGridSpec::new(0, 2),
            Err(TerminalGridError::InvalidRows(0))
        ));
        assert!(matches!(
            TerminalGridSpec::new(2, 21),
            Err(TerminalGridError::InvalidCols(21))
        ));
        assert!(matches!(
            TerminalGridSpec::new(11, 10),
            Err(TerminalGridError::TooManyCells(110))
        ));
    }

    #[test]
    fn excerpt_slice_defaults_to_8_context_lines() {
        let json = r#"{"resource":{"host":"local","path":"/tmp/a.rs"},"start_line":10,"end_line":20}"#;
        let req: ExcerptSliceRequest = serde_json::from_str(json).unwrap();
        assert_eq!(req.context_lines, 8);
    }

    #[test]
    fn ipc_json_roundtrip_all_domains() {
        let commands = vec![
            IpcCommand::AppStatus,
            IpcCommand::AppSetMode {
                mode: WorkbenchMode::Ade,
            },
            IpcCommand::AppApplyPreset {
                preset: LayoutPreset::Preset2,
            },
            IpcCommand::AppSetCenterView {
                view: CenterViewKind::Surface {
                    surface_id: SurfaceId::new("surface.welcome"),
                },
            },
            IpcCommand::WorkspaceOpen {
                root: ResourceId::remote("dev-box", "/srv/app"),
                name: Some("srv-app".into()),
            },
            IpcCommand::EditorOpenMultibuffer {
                slices: vec![ExcerptSliceRequest::new(
                    ResourceId::local("/tmp/main.rs"),
                    12,
                    25,
                )],
            },
            IpcCommand::EditorAddReviewNote {
                resource: ResourceId::local("/tmp/main.rs"),
                hunk_id: Some(HunkId::new("hunk-1")),
                line: 14,
                body: "Check error handling".into(),
            },
            IpcCommand::HostAdd {
                spec: HostSpec {
                    id: HostId::new("ubuntu-1"),
                    alias: "ubuntu-1".into(),
                    name: "Ubuntu Prod".into(),
                    hostname: "10.0.0.5".into(),
                    port: 22,
                    user: Some("ubuntu".into()),
                    identity_file: None,
                    os: OsKind::Ubuntu,
                    default_dir: Some("/home/ubuntu".into()),
                    source: HostSource::User,
                    proxy_jump: None,
                },
            },
            IpcCommand::TerminalSetGrid {
                spec: TerminalGridSpec::new(2, 2).unwrap(),
            },
            IpcCommand::EngineProbe {
                engine: Some(EngineKind::Antigravity),
                force: false,
            },
            IpcCommand::SessionCreate {
                engine: EngineKind::Claude,
                model: Some("deepseek-flash".into()),
                effort: Some(ThinkingEffort::Low),
                host: Some(HostId::local()),
                cwd: "/Users/djf/develop/CS/Aexus-Code".into(),
                title: Some("Contract Check".into()),
            },
            IpcCommand::SurfaceDispatchAction {
                surface_id: SurfaceId::new("surface.external-slot"),
                action_id: "ping".into(),
                payload: serde_json::json!({"ok": true}),
            },
        ];

        for cmd in commands {
            let req = IpcRequest::with_id("req-1", cmd);
            let encoded = serde_json::to_string(&req).unwrap();
            let decoded: IpcRequest = serde_json::from_str(&encoded).unwrap();
            assert_eq!(decoded, req);
        }

        let note = ReviewNote {
            id: ReviewNoteId::new("rn-1"),
            resource: ResourceId::local("/tmp/lib.rs"),
            hunk_id: None,
            line: 42,
            body: "Looks good".into(),
            created_at: Utc::now(),
        };
        let resp = IpcResponse::ok_serialize("req-1", &note).unwrap();
        let encoded = serde_json::to_string(&resp).unwrap();
        let decoded: IpcResponse = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, resp);
        assert!(decoded.ok);
        assert!(decoded.error.is_none());

        let err_resp = IpcResponse::err("req-2", "not found");
        assert!(!err_resp.ok);
        assert_eq!(err_resp.error.as_deref(), Some("not found"));

        let sock = default_ipc_socket_path();
        assert!(!sock.is_empty());
    }

    #[test]
    fn extended_ipc_commands_and_legacy_defaults_roundtrip() {
        let extended = vec![
            IpcCommand::AppSetZoom {
                zoom_percent: Some(120),
                delta: None,
            },
            IpcCommand::AppFocus {
                panel: Some(PanelId::Left),
            },
            IpcCommand::AppInspect {
                include_bounds: true,
            },
            IpcCommand::UiMouse(UiMouseInput {
                kind: UiMouseEventKind::Down,
                x: 120.5,
                y: 44.0,
                button: Some(UiMouseButton::Left),
                click_count: Some(1),
                dx: None,
                dy: None,
                modifiers: UiInputModifiers {
                    platform: true,
                    ..UiInputModifiers::default()
                },
            }),
            IpcCommand::UiKey(UiKeyInput {
                key: "p".into(),
                text: None,
                modifiers: UiInputModifiers {
                    platform: true,
                    ..UiInputModifiers::default()
                },
            }),
            IpcCommand::UiResize {
                width: 1440,
                height: 900,
            },
            IpcCommand::UiScreenshot {
                path: "/tmp/shot01.png".into(),
                settle_ms: Some(120),
            },
            IpcCommand::UiPtyRead {
                session_id: SessionId::new("sess-1"),
                tail_lines: Some(40),
            },
            IpcCommand::WorkspaceRename {
                workspace_id: WorkspaceId::new("ws-1"),
                name: "Renamed".into(),
            },
            IpcCommand::WorkspaceReorder {
                ordered_ids: vec![WorkspaceId::new("ws-2"), WorkspaceId::new("ws-1")],
            },
            IpcCommand::WorkspaceSetCollapsed {
                workspace_id: WorkspaceId::new("ws-1"),
                collapsed: true,
            },
            IpcCommand::WorkspaceFocus {
                workspace_id: Some(WorkspaceId::new("ws-1")),
            },
            IpcCommand::WorkspaceGitStatus {
                workspace_id: Some(WorkspaceId::new("ws-1")),
                dir: None,
            },
            IpcCommand::WorkspaceFsMutate {
                op: "mkdir".into(),
                path: "/tmp/demo".into(),
                new_path: None,
                content: None,
            },
            IpcCommand::SessionDiscover {
                host: Some("local".into()),
                workspace_id: None,
                cwd: Some("/tmp".into()),
                force: true,
            },
            IpcCommand::SessionList {
                engine: Some(EngineKind::Claude),
                cwd: None,
                include_hidden: true,
                hidden_only: false,
                active_only: false,
                workspace_id: Some(WorkspaceId::new("ws-1")),
            },
            IpcCommand::SessionListActive {
                engine: None,
                host: Some(HostId::local()),
                workspace_id: None,
            },
            IpcCommand::SessionOpenNative {
                session_id: SessionId::new("sess-1"),
                cols: Some(120),
                rows: Some(40),
                focus: true,
            },
            IpcCommand::SessionPtyWrite {
                session_id: SessionId::new("sess-1"),
                data: "hello\r".into(),
            },
            IpcCommand::SessionPtyRead {
                session_id: SessionId::new("sess-1"),
                lines: Some(50),
            },
            IpcCommand::SessionPtyResize {
                session_id: SessionId::new("sess-1"),
                cols: 140,
                rows: 42,
            },
            IpcCommand::SessionDetachUi {
                session_id: SessionId::new("sess-1"),
            },
            IpcCommand::SessionKill {
                session_id: SessionId::new("sess-1"),
            },
            IpcCommand::SessionRestartNative {
                session_id: SessionId::new("sess-1"),
            },
            IpcCommand::SessionHide {
                session_id: SessionId::new("sess-1"),
                workspace_id: Some(WorkspaceId::new("ws-1")),
                stop: false,
            },
            IpcCommand::SessionRestore {
                session_id: None,
                all: true,
                workspace_id: Some(WorkspaceId::new("ws-1")),
            },
            IpcCommand::SessionAssignWorkspace {
                session_id: SessionId::new("sess-1"),
                workspace_id: WorkspaceId::new("ws-1"),
                group_id: Some("grp-1".into()),
            },
            IpcCommand::SessionSetMode {
                session_id: SessionId::new("sess-1"),
                mode: "plan".into(),
            },
            IpcCommand::SessionClearHistory {
                session_id: SessionId::new("sess-1"),
            },
            IpcCommand::SessionSubscribe {
                session_id: SessionId::new("sess-1"),
                since_seq: 12,
            },
            IpcCommand::SessionRename {
                session_id: SessionId::new("sess-1"),
                title: "Auth Fix".into(),
                reset: false,
                sync_native: true,
            },
            IpcCommand::SessionDelete {
                session_id: SessionId::new("sess-1"),
                permanent: true,
                force_local_only: false,
            },
            IpcCommand::EngineDoctor {
                engine: Some(EngineKind::Dsh),
            },
            IpcCommand::EditorCloseAll,
            IpcCommand::EditorReopenClosed,
            IpcCommand::EditorNewUntitled {
                name: Some("scratch.rs".into()),
                content: Some("fn main() {}\n".into()),
            },
            IpcCommand::TerminalList {
                include_agents: true,
            },
            IpcCommand::TerminalClear {
                terminal_id: TerminalId::new("term-1"),
            },
            IpcCommand::TerminalScroll {
                terminal_id: TerminalId::new("term-1"),
                delta: Some(-20),
                top: false,
                bottom: false,
            },
            IpcCommand::TerminalSwitchHost {
                terminal_id: TerminalId::new("term-1"),
                host: HostId::new("prod-1"),
                cwd: Some("/srv".into()),
            },
            IpcCommand::TerminalSwapCells {
                cell_a: 0,
                cell_b: 1,
            },
            IpcCommand::TerminalDetachCell { cell_index: 1 },
            IpcCommand::HostListFiles {
                host: HostId::new("prod-1"),
                path: "/srv".into(),
                fresh: true,
            },
            IpcCommand::HostReadFile {
                host: HostId::new("prod-1"),
                path: "/srv/app.toml".into(),
            },
            IpcCommand::HostWriteFile {
                host: HostId::new("prod-1"),
                path: "/srv/app.toml".into(),
                content: "ok = true\n".into(),
            },
            IpcCommand::HostCopy {
                src: "file:///tmp/a".into(),
                dst: "aexus-ssh://prod-1/tmp/a".into(),
            },
            IpcCommand::HostSetKeyPolicy {
                host: HostId::new("prod-1"),
                policy: "accept-new".into(),
            },
            IpcCommand::DiagMetrics,
            IpcCommand::DiagDoctor,
        ];

        for cmd in extended {
            let req = IpcRequest::with_id("req-ext", cmd);
            let encoded = serde_json::to_string(&req).unwrap();
            let decoded: IpcRequest = serde_json::from_str(&encoded).unwrap();
            assert_eq!(decoded, req);
        }

        // Legacy JSON payloads omit new #[serde(default)] fields and still decode cleanly.
        let legacy_term: IpcCommand = serde_json::from_str(r#"{"op":"terminal_list"}"#).unwrap();
        assert_eq!(
            legacy_term,
            IpcCommand::TerminalList {
                include_agents: false
            }
        );
        let legacy_del: IpcCommand =
            serde_json::from_str(r#"{"op":"session_delete","session_id":"s-1"}"#).unwrap();
        assert_eq!(
            legacy_del,
            IpcCommand::SessionDelete {
                session_id: SessionId::new("s-1"),
                permanent: false,
                force_local_only: false,
            }
        );
        let legacy_list: IpcCommand = serde_json::from_str(r#"{"op":"session_list"}"#).unwrap();
        assert_eq!(
            legacy_list,
            IpcCommand::SessionList {
                engine: None,
                cwd: None,
                include_hidden: false,
                hidden_only: false,
                active_only: false,
                workspace_id: None,
            }
        );
    }

    #[test]
    fn session_terminal_workspace_and_inspect_models() {
        // SessionSummary effective_title + legacy JSON compatibility
        let legacy_session_json = serde_json::json!({
            "id": "s-1",
            "title": "Auto Title",
            "engine": "claude",
            "model": null,
            "effort": null,
            "host": "local",
            "cwd": "/tmp",
            "state": "idle",
            "pinned": false,
            "context_used_tokens": 0,
            "context_window_tokens": 200000,
            "external_session_id": null,
            "updated_at_ms": 100
        });
        let mut summary: SessionSummary = serde_json::from_value(legacy_session_json).unwrap();
        assert_eq!(summary.effective_title(), "Auto Title");
        assert!(!summary.hidden);
        summary.custom_title = Some("Custom Title".into());
        assert_eq!(summary.effective_title(), "Custom Title");

        // TerminalGridSpec::optimal_dims invariant for every count 0..=120
        assert_eq!(TerminalGridSpec::optimal_dims(0), (1, 1));
        assert_eq!(TerminalGridSpec::optimal_dims(1), (1, 1));
        assert_eq!(TerminalGridSpec::optimal_dims(2), (1, 2));
        assert_eq!(TerminalGridSpec::optimal_dims(3), (1, 3));
        assert_eq!(TerminalGridSpec::optimal_dims(4), (2, 2));
        assert_eq!(TerminalGridSpec::optimal_dims(100), (10, 10));
        for count in 0..=120 {
            let (rows, cols) = TerminalGridSpec::optimal_dims(count);
            let spec = TerminalGridSpec::new(rows, cols).unwrap();
            let target = count.clamp(1, TERMINAL_GRID_MAX_CELLS);
            assert!(spec.cell_count() >= target);
            assert!(spec.cell_count() <= TERMINAL_GRID_MAX_CELLS);
        }

        // TerminalKind default & helper checks
        assert_eq!(TerminalKind::default(), TerminalKind::Shell);
        let agent_kind = TerminalKind::AgentSession {
            session_id: SessionId::new("s-1"),
            engine: EngineKind::Codex,
        };
        assert!(agent_kind.is_agent_session());
        assert_eq!(agent_kind.agent_engine(), Some(EngineKind::Codex));

        // WorkspaceListItem flattens WorkspaceFolder cleanly
        let folder = WorkspaceFolder {
            id: WorkspaceId::new("ws-1"),
            name: "Aexus".into(),
            root: ResourceId::local("/tmp/aexus"),
            active: true,
            added_at_ms: 42,
        };
        let item = WorkspaceListItem {
            folder: folder.clone(),
            collapsed: true,
            sort_order: 3,
            session_count: 5,
            active_session_count: 2,
            hidden_session_count: 1,
        };
        let item_json = serde_json::to_string(&item).unwrap();
        let decoded_folder: WorkspaceFolder = serde_json::from_str(&item_json).unwrap();
        assert_eq!(decoded_folder, folder);
        let decoded_item: WorkspaceListItem = serde_json::from_str(&item_json).unwrap();
        assert_eq!(decoded_item, item);

        // ActiveSessionSnapshot & UiInspectSnapshot round-trip
        assert_eq!(SessionRuntimeMode::default(), SessionRuntimeMode::NativePty);
        assert!(
            ActiveSessionActivity::NeedsAttention.sort_priority()
                < ActiveSessionActivity::Streaming.sort_priority()
        );
        let active = ActiveSessionSnapshot {
            session_id: SessionId::new("s-1"),
            title: "Fix Auth".into(),
            engine: EngineKind::Claude,
            host: HostId::local(),
            cwd: "/tmp/aexus".into(),
            workspace_id: Some(WorkspaceId::new("ws-1")),
            workspace_name: Some("Aexus".into()),
            runtime_mode: SessionRuntimeMode::NativePty,
            activity: ActiveSessionActivity::Streaming,
            terminal_id: Some(TerminalId::new("term-agent-1")),
            pid: Some(4242),
            externally_managed: false,
            open_in_center_tab: true,
            is_focused: true,
            unread_output: false,
            exit_code: None,
            started_at_ms: 1000,
            last_activity_at_ms: 2000,
            last_output_preview: Some("Running cargo test".into()),
        };
        let active_enc = serde_json::to_string(&active).unwrap();
        assert_eq!(
            serde_json::from_str::<ActiveSessionSnapshot>(&active_enc).unwrap(),
            active
        );

        let mut bounds = std::collections::HashMap::new();
        bounds.insert(
            "titlebar".to_string(),
            UiBoundsRect {
                x: 0.0,
                y: 0.0,
                width: 1440.0,
                height: 38.0,
            },
        );
        let inspect = UiInspectSnapshot {
            mode: WorkbenchMode::Ade,
            theme: ThemeKind::Dark,
            zoom_percent: 100,
            window_width: 1440.0,
            window_height: 900.0,
            focused_selector: Some("agent-pty-tab".into()),
            active_center_view: CenterViewKind::Session {
                session_id: SessionId::new("s-1"),
            },
            open_tabs: vec!["s-1".into()],
            active_session_ids: vec![SessionId::new("s-1")],
            workspace_ids: vec![WorkspaceId::new("ws-1")],
            bounds,
        };
        let inspect_enc = serde_json::to_string(&inspect).unwrap();
        assert_eq!(
            serde_json::from_str::<UiInspectSnapshot>(&inspect_enc).unwrap(),
            inspect
        );
    }
}
