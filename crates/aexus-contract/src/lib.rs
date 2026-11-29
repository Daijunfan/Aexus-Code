//! Core domain types, strongly-typed IDs, IPC contracts, and shared models
//! for all Aexus Code crates. Zero GPUI dependencies.

pub mod app;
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
    ParseVariantError, ThemeKind, WorkbenchMode,
};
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
pub use ipc::{IpcCommand, IpcRequest, IpcResponse, default_ipc_socket_path};
pub use session::{
    ContextChip, ContextChipKind, EngineKind, EngineProbeStatus, ModelDescriptor,
    ParseEngineKindError, ParseThinkingEffortError, SessionEvent, SessionEventKind, SessionState,
    SessionSummary, ThinkingEffort,
};
pub use surface::{SurfaceDescriptor, SurfaceMountState};
pub use terminal::{
    TERMINAL_GRID_MAX_CELLS, TERMINAL_GRID_MAX_DIM, TERMINAL_GRID_MIN_DIM,
    TerminalCellAssignment, TerminalGridError, TerminalGridSpec, TerminalRouteContext,
    TerminalRoutingLevel, TerminalSummary,
};
pub use workspace::{
    FileEntry, GitFileStatus, JumpItem, JumpItemKind, SearchMatch, WorkspaceFolder, WorktreeInfo,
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
}
