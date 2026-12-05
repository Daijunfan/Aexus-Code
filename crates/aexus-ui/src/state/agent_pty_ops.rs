//! Main-Area Native Coding Agent PTY tab spawn/reattach and canonical cross-project
//! Active Sessions aggregation (powering ADE Right Sidebar & Status Bar).

use std::collections::{HashMap, HashSet};

use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, CenterViewKind, EngineKind, HostId, SessionId,
    SessionRuntimeMode, SessionState, SessionSummary, TerminalId, TerminalKind, TerminalSummary,
    WorkspaceId,
};
use aexus_session::CreateSessionParams;
use aexus_terminal::SpawnTerminalRequest;
use chrono::Utc;

use super::context::WorkbenchContext;
use super::navigation::{CenterTabEntry, NavLocation};
use super::signals::{FocusTarget, UiRefreshEvent};
use super::webview_bridge::{RemoteWebviewHost, WebviewTabStatus, WebviewViewportPayload};

const ACTIVE_STREAMING_WINDOW_MS: i64 = 2_500;
const DEFAULT_AGENT_PTY_COLS: u16 = 120;
const DEFAULT_AGENT_PTY_ROWS: u16 = 36;

fn can_open_native_panel(summary: &SessionSummary) -> bool {
    // Remote cloud sessions always open in the native interactive GUI WebView panel
    // (with optional CLI Terminal toggle in the tab header).
    if !summary.host.is_local() {
        return true;
    }
    // CLI transcripts for local DSH and standalone Cline differ from VS Code extension storage,
    // whereas Cline tasks stored under `saoudrizwan.claude-dev` resume natively in WebView.
    match summary.engine {
        EngineKind::Dsh => summary.external_session_id.is_none(),
        EngineKind::Cline => {
            summary.external_session_id.is_none()
                || summary.source_path.as_deref().is_some_and(|p| {
                    p.contains("saoudrizwan.claude-dev") || p.contains(".cline")
                })
        }
        _ => true,
    }
}

impl WorkbenchContext {
    // -------------------------------------------------------------------------
    // Main-Area Native Coding Agent PTY Tabs
    // -------------------------------------------------------------------------

    /// Opens or focuses a coding agent session as a **Main-Area Native Agent PTY Tab**
    /// (`CenterViewKind::Session { session_id }`), spawning or reattaching its native interactive
    /// CLI PTY via `SessionManager::native_pty_launch_spec` + `TerminalRegistry` (`TerminalKind::AgentSession`).
    ///
    /// **INVARIANTS**:
    /// - NEVER opens or switches the right sidebar into a wrapped chat view.
    /// - Reattaches instantaneously to an existing PTY (preserving full scrollback) without restarting.
    /// - Emits `AgentPtyChanged`, `ActiveSessionsChanged`, `SessionChanged`, `EditorChanged`, `LayoutChanged`.
    pub fn open_or_focus_agent_session_tab(
        &self,
        session_id: SessionId,
    ) -> Result<TerminalId, String> {
        self.open_or_focus_agent_session_tab_with_focus(session_id, true)
    }

    /// Opens or switches to a coding agent session in the Main Editor Area WITHOUT stealing
    /// keyboard focus away from the caller (e.g., ADE Left Sidebar single-click so `↑`/`↓`/`F2`/`⌘⌫`
    /// continue targeting the sidebar without ever leaking escape sequences into the live PTY).
    pub fn open_agent_session_tab_keep_focus(
        &self,
        session_id: SessionId,
    ) -> Result<TerminalId, String> {
        self.open_or_focus_agent_session_tab_with_focus(session_id, false)
    }

    /// Returns `true` if the user explicitly opted this session into CLI Terminal (PTY) mode.
    pub fn is_session_forced_cli_terminal(&self, session_id: &SessionId) -> bool {
        self.ui_state
            .read()
            .ok()
            .is_some_and(|ui| ui.cli_terminal_override_sessions.contains(session_id))
    }

    pub fn is_codex_read_only_tab(&self, session_id: &SessionId) -> bool {
        self.ui_state.read().is_ok_and(|ui| ui.codex_read_only_tabs.contains(session_id))
    }

    pub fn can_resume_read_only_codex(&self, session_id: &SessionId) -> bool {
        if !self.is_codex_read_only_tab(session_id) {
            return false;
        }
        if let Some(cached) = self.cached_sessions().iter().find(|s| &s.id == session_id) {
            return !self.session_manager.codex_writer_active(cached);
        }
        self.block_on_rt(self.session_manager.get(session_id))
            .is_some_and(|s| !self.session_manager.codex_writer_active(&s))
    }

    /// Returns `true` when `session_id` should render as an embedded Native Official Extension
    /// Webview (`WKWebView`) rather than a terminal TUI PTY.
    pub fn is_session_using_webview(&self, session_id: &SessionId) -> bool {
        if self.webview_bridge().is_none()
            || (self.is_session_forced_cli_terminal(session_id)
                && !self.is_codex_read_only_tab(session_id))
        {
            return false;
        }
        if let Some(cached) = self.cached_sessions().iter().find(|s| &s.id == session_id) {
            return can_open_native_panel(cached);
        }
        self.block_on_rt(self.session_manager.get(session_id))
            .as_ref()
            .is_none_or(can_open_native_panel)
    }

    /// Whether this session has a compatible local extension panel, independent
    /// of the user's current CLI override.
    pub fn can_session_use_webview(&self, session_id: &SessionId) -> bool {
        if self.webview_bridge().is_none() {
            return false;
        }
        if let Some(cached) = self.cached_sessions().iter().find(|s| &s.id == session_id) {
            return can_open_native_panel(cached);
        }
        self.block_on_rt(self.session_manager.get(session_id))
            .as_ref().is_some_and(can_open_native_panel)
    }

    /// Explicitly switches a session between Official Extension Webview GUI (default) and
    /// optional CLI Terminal (PTY) fallback mode.
    pub fn set_session_cli_terminal_mode(&self, session_id: &SessionId, use_cli_terminal: bool) {
        if use_cli_terminal && self.is_codex_read_only_tab(session_id) {
            if self.can_resume_read_only_codex(session_id) {
                if let Ok(mut ui) = self.ui_state.write() {
                    ui.codex_read_only_tabs.remove(session_id);
                }
                if let Some(bridge) = self.webview_bridge() {
                    bridge.close_session(session_id);
                }
            } else {
                self.set_status_notice("This session is open in another Codex client.", true);
                return;
            }
        }
        if !use_cli_terminal && !self.can_session_use_webview(session_id) {
            self.set_status_notice("This session does not have a compatible native extension panel.", true);
            return;
        }

        let was_active = self.active_center_session().as_ref() == Some(session_id);
        let previous_override = self.is_session_forced_cli_terminal(session_id);
        if let Ok(mut ui) = self.ui_state.write() {
            if use_cli_terminal {
                ui.cli_terminal_override_sessions.insert(session_id.clone());
            } else {
                ui.cli_terminal_override_sessions.remove(session_id);
            }
        }
        let opened = self.open_or_focus_agent_session_tab(session_id.clone());
        if let Err(err) = &opened {
            // A failed transition must not blank the working surface. For an
            // unopened session the selection remains a preference for retry.
            if was_active && let Ok(mut ui) = self.ui_state.write() {
                if previous_override {
                    ui.cli_terminal_override_sessions.insert(session_id.clone());
                } else {
                    ui.cli_terminal_override_sessions.remove(session_id);
                }
            }
            self.set_status_notice(format!("Could not switch Agent view: {err}"), true);
        } else if use_cli_terminal && !self.is_session_forced_cli_terminal(session_id) {
            self.set_status_notice("This session is open in another Codex client.", true);
        }
        if use_cli_terminal && self.is_session_forced_cli_terminal(session_id)
            && let Some(bridge) = self.webview_bridge()
        {
            bridge.sync_viewport(WebviewViewportPayload {
                session_id: session_id.clone(),
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 0.0,
                zoom: self.zoom_level(),
                visible: false,
            });
        }
        if opened.is_ok() && previous_override != self.is_session_forced_cli_terminal(session_id) {
            self.request_focus(FocusTarget::AgentPtyTab);
        }
        self.notify_ui(UiRefreshEvent::AgentPtyChanged(session_id.clone()));
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    /// Explicitly disposes the native `WKWebView` instance for `session_id` and closes its tab.
    pub fn close_and_dispose_webview_session(&self, session_id: &SessionId) {
        if let Some(bridge) = self.webview_bridge() {
            bridge.close_session(session_id);
        }
        if let Ok(mut ui) = self.ui_state.write() {
            ui.cli_terminal_override_sessions.remove(session_id);
            ui.codex_read_only_tabs.remove(session_id);
        }
        let _ = self.close_center_tab_inner(
            &CenterTabEntry::session(session_id.clone()),
            true,
            false,
        );
        self.notify_ui(UiRefreshEvent::AgentPtyChanged(session_id.clone()));
        self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
    }

    /// Shared implementation for opening a Main-Area Session Tab with explicit focus control.
    ///
    /// Defaults to **Native Official VS Code Extension Webview GUI** for local sessions whenever
    /// a [`WebviewHostBridge`] is attached (NEVER spawning a terminal TUI PTY unless the session
    /// is remote SSH, headless without a bridge, or explicitly switched to CLI Terminal mode).
    pub fn open_or_focus_agent_session_tab_with_focus(
        &self,
        session_id: SessionId,
        focus_pty: bool,
    ) -> Result<TerminalId, String> {
        let summary = if let Some(existing) = self.block_on_rt(self.session_manager.get(&session_id))
        {
            existing
        } else if let Some(recovered) = self
            .cached_sessions()
            .iter()
            .find(|s| s.id == session_id)
            .cloned()
            .or_else(|| self.store.get_session(&session_id).ok().flatten())
        {
            self.block_on_rt(
                self.session_manager
                    .hydrate_persisted(vec![recovered.clone()], HashMap::new()),
            );
            self.block_on_rt(self.session_manager.get(&session_id))
                .unwrap_or(recovered)
        } else {
            return Err(format!("session not found: {session_id}"));
        };

        if !summary.host.is_local() {
            self.ensure_remote_host_registered(&summary.host);
        }

        let already_active = matches!(
            self.active_center_view(),
            CenterViewKind::Session { session_id: ref cur } if cur == &session_id
        );
        let already_focused = already_active && self.focused_target() == FocusTarget::AgentPtyTab;

        let was_open = self.ui_state.read().is_ok_and(|ui| {
            ui.center_tabs.session_tabs().contains(&session_id)
        });

        let webview_bridge = self.webview_bridge();
        let existing_tid = self
            .terminal_registry
            .read()
            .ok()
            .and_then(|reg| reg.terminal_for_session(&session_id));
        let writer_locked = existing_tid.is_none()
            && summary.host.is_local()
            && self.session_manager.codex_writer_active(&summary);
        let mut webview_is_open = webview_bridge
            .as_ref()
            .is_some_and(|bridge| bridge.active_webview_session_ids().contains(&session_id));
        // Once an external Codex client releases its exclusive writer lock, re-opening a
        // detached tab or explicitly focusing/resuming upgrades out of read-only mode cleanly.
        if webview_is_open
            && self.is_codex_read_only_tab(&session_id)
            && !writer_locked
            && (!was_open || focus_pty)
            && let Some(ref bridge) = webview_bridge
        {
            bridge.close_session(&session_id);
            webview_is_open = false;
        }
        let read_only = if webview_is_open {
            self.is_codex_read_only_tab(&session_id)
        } else {
            writer_locked
        };
        let use_webview = can_open_native_panel(&summary)
            && webview_bridge.is_some()
            && (read_only || !self.is_session_forced_cli_terminal(&session_id));
        let (spawned_new, terminal_id) = if use_webview {
            if let Ok(mut ui) = self.ui_state.write() {
                if read_only {
                    ui.codex_read_only_tabs.insert(session_id.clone());
                    ui.cli_terminal_override_sessions.remove(&session_id);
                } else {
                    ui.codex_read_only_tabs.remove(&session_id);
                }
            }
            let bridge = webview_bridge.expect("checked is_some above");
            let effective_cwd = self.resolve_canonical_session_cwd(&summary, &summary.cwd);
            let remote_host = (!summary.host.is_local()).then(|| self.build_remote_webview_host(&summary));
            bridge.open_session(
                session_id.clone(),
                summary.engine,
                effective_cwd,
                summary.external_session_id.clone(),
                summary.effective_title().to_owned(),
                read_only,
                remote_host,
            );
            (
                !webview_is_open,
                TerminalId::new(format!("webview:{}", session_id.as_str())),
            )
        } else {
            if read_only {
                return Err("This session is open in another Codex client.".to_owned());
            }
            if existing_tid.is_none()
                && summary.host.is_local()
                && self.session_manager.external_writer_active(&summary)
            {
                return Err(format!(
                    "This session is already running in another {} client.",
                    summary.engine.display_name()
                ));
            }
            let is_new = existing_tid.is_none();
            let tid = if let Some(tid) = existing_tid {
                tid
            } else {
                self.spawn_agent_pty_for_session(&summary)?
            };
            (is_new, tid)
        };
        if !was_open {
            let _ = self.block_on_rt(self.session_manager.reattach_ui(&session_id));
        }
        self.session_manager
            .set_active_ui_session(Some(session_id.clone()));

        let kind = CenterViewKind::Session {
            session_id: session_id.clone(),
        };
        if !already_active {
            self.record_nav_before_transition(&NavLocation::Special(kind.clone()));
        }

        if let Ok(mut ui) = self.ui_state.write() {
            ui.center_tabs.ensure(CenterTabEntry::Special(kind.clone()));
            ui.active_center_session = Some(session_id.clone());
            if focus_pty && (spawned_new || !already_focused) {
                ui.focus_agent_pty_seq = ui.focus_agent_pty_seq.saturating_add(1);
            }
        }
        if !already_active
            && let Ok(mut layout) = self.layout.write()
        {
            layout.active_memory_mut().active_center_view = kind;
            layout.bump_epoch();
        }

        if focus_pty {
            self.set_focused_target(FocusTarget::AgentPtyTab);
        }
        if !already_active || spawned_new {
            self.persist_layout();
            self.notify_ui(UiRefreshEvent::AgentPtyChanged(session_id));
            self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
            self.notify_ui(UiRefreshEvent::SessionChanged);
            self.notify_ui(UiRefreshEvent::EditorChanged);
            self.notify_ui(UiRefreshEvent::LayoutChanged);
        } else if focus_pty && !already_focused {
            self.notify_ui(UiRefreshEvent::ActiveSessionsChanged);
            self.notify_ui(UiRefreshEvent::LayoutChanged);
        }
        Ok(terminal_id)
    }

    fn ensure_remote_host_registered(&self, host_id: &HostId) {
        if host_id.is_local() {
            return;
        }
        let spec = self
            .remote_service
            .get_host(host_id)
            .or_else(|| self.remote_service.resolve_host(host_id.as_str()));
        let Some(spec) = spec else {
            return;
        };
        let alias_spec = (spec.id != *host_id).then(|| {
            let mut cloned = spec.clone();
            cloned.id = host_id.clone();
            cloned
        });
        self.session_manager.register_host_spec(spec.clone());
        if let Some(ref alias_s) = alias_spec {
            self.session_manager.register_host_spec(alias_s.clone());
        }
        if let Ok(mut reg) = self.terminal_registry.write() {
            reg.register_host_spec(spec);
            if let Some(alias_s) = alias_spec {
                reg.register_host_spec(alias_s);
            }
        }
    }

    fn resolve_canonical_session_cwd(&self, summary: &SessionSummary, raw_cwd: &str) -> String {
        if summary.engine == EngineKind::Claude
            && let Some(src_path) = summary.source_path.as_deref()
            && let Some(parent_slug) = std::path::Path::new(src_path)
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|s| s.to_str())
            && aexus_session::discovery::local::encode_claude_project_slug(raw_cwd) != parent_slug
        {
            let ws_root = summary
                .workspace_id
                .as_ref()
                .and_then(|wid| {
                    self.workspaces()
                        .into_iter()
                        .find(|w| w.id == *wid && w.root.host == summary.host)
                })
                .or_else(|| self.resolve_workspace_for_session(&summary.host, raw_cwd, None))
                .filter(|w| {
                    aexus_session::discovery::local::encode_claude_project_slug(&w.root.path)
                        == parent_slug
                })
                .or_else(|| {
                    self.workspaces().into_iter().find(|w| {
                        w.root.host == summary.host
                            && aexus_session::discovery::local::encode_claude_project_slug(
                                &w.root.path,
                            ) == parent_slug
                    })
                })
                .map(|w| w.root.path);
            if let Some(root) = ws_root {
                return root;
            }
        }
        raw_cwd.to_owned()
    }

    fn build_remote_webview_host(&self, summary: &SessionSummary) -> RemoteWebviewHost {
        let spec = self
            .remote_service
            .get_host(&summary.host)
            .or_else(|| self.remote_service.resolve_host(summary.host.as_str()));
        if let Some(spec) = spec {
            RemoteWebviewHost {
                host_id: spec.id.as_str().to_owned(),
                alias: if spec.alias.trim().is_empty() {
                    summary.host.as_str().to_owned()
                } else {
                    spec.alias
                },
                hostname: if spec.hostname.trim().is_empty() {
                    summary.host.as_str().to_owned()
                } else {
                    spec.hostname
                },
                user: spec.user,
                port: if spec.port == 0 { 22 } else { spec.port },
                identity_file: spec.identity_file,
                proxy_jump: spec.proxy_jump,
                os: spec.os.as_str().to_owned(),
                source_path: summary.source_path.clone(),
            }
        } else {
            RemoteWebviewHost {
                host_id: summary.host.as_str().to_owned(),
                alias: summary.host.as_str().to_owned(),
                hostname: summary.host.as_str().to_owned(),
                user: None,
                port: 22,
                identity_file: None,
                proxy_jump: None,
                os: "linux".to_owned(),
                source_path: summary.source_path.clone(),
            }
        }
    }

    fn spawn_agent_pty_for_session(&self, summary: &SessionSummary) -> Result<TerminalId, String> {
        if !summary.host.is_local() {
            self.ensure_remote_host_registered(&summary.host);
        }

        let mut launch_spec = self
            .block_on_rt(self.session_manager.native_pty_launch_spec(&summary.id))
            .ok_or_else(|| format!("unable to build native PTY launch spec for {}", summary.id))?;
        launch_spec.cwd = self.resolve_canonical_session_cwd(summary, &launch_spec.cwd);

        let preassigned_id = launch_spec.preassigned_external_id;

        let env_pairs: Vec<(String, String)> = launch_spec.env.into_iter().collect();
        let req = SpawnTerminalRequest {
            host: summary.host.clone(),
            cwd: (!launch_spec.cwd.trim().is_empty()).then_some(launch_spec.cwd),
            title: Some(summary.effective_title().to_owned()),
            cols: DEFAULT_AGENT_PTY_COLS,
            rows: DEFAULT_AGENT_PTY_ROWS,
            cell_index: None,
            env: env_pairs,
            env_remove: launch_spec.env_remove,
            program_override: Some((launch_spec.program, launch_spec.args)),
            remote_command: None,
            ssh_host_key_policy: None,
            kind: TerminalKind::AgentSession {
                session_id: summary.id.clone(),
                engine: summary.engine,
            },
            ..Default::default()
        };

        let mut reg = self
            .terminal_registry
            .write()
            .map_err(|_| "terminal registry lock poisoned".to_owned())?;
        let spawned = reg.spawn(req).map_err(|err| err.to_string())?;
        drop(reg);
        if let Some(native_id) = preassigned_id {
            let candidate_dup_id = aexus_session::discovered_session_id_for_host(
                &summary.host,
                summary.engine,
                &native_id,
            );
            if let Ok(updated) =
                self.block_on_rt(self.session_manager.bind_external_id(&summary.id, native_id))
            {
                let _ = self.store.upsert_session_async(&updated);
                if candidate_dup_id != summary.id
                    && self
                        .block_on_rt(self.session_manager.get(&candidate_dup_id))
                        .is_none()
                {
                    let _ = self.store.delete_session(&candidate_dup_id);
                    let _ = self.store.delete_session_override(&candidate_dup_id);
                }
                self.refresh_cached_sessions();
            }
        }
        Ok(spawned.id)
    }

    /// Creates a brand-new coding agent session for `engine` in `(host, cwd)` (optionally bound
    /// to `workspace_id`), persists it to SQLite, and immediately opens its Native Agent PTY Tab.
    pub fn create_and_open_native_session(
        &self,
        engine: EngineKind,
        cwd: String,
        host: HostId,
        workspace_id: Option<WorkspaceId>,
    ) -> Result<SessionId, String> {
        let host = self.canonical_host_id(&host);
        let explicit_ws_id = workspace_id.clone();
        let resolved_ws_id = workspace_id.or_else(|| {
            self.resolve_workspace_for_session(&host, &cwd, None)
                .map(|w| w.id)
        });

        let mut summary = self.block_on_rt(self.session_manager.create(CreateSessionParams {
            engine,
            model: None,
            effort: None,
            host: host.clone(),
            cwd: cwd.clone(),
            title: None,
        }));

        if let Some(ref ws_id) = resolved_ws_id
            && let Ok(assigned) = self.block_on_rt(
                self.session_manager
                    .assign_workspace(&summary.id, Some(ws_id.clone())),
            )
        {
            summary = assigned;
        }

        let _ = self.store.upsert_session_async(&summary);
        if let Some(ref ws_id) = resolved_ws_id {
            let _ = self.store.assign_session_workspace(
                &summary.id,
                summary.engine,
                &summary.host,
                Some(ws_id),
                None,
            );
        }

        let sid = summary.id.clone();
        self.refresh_cached_sessions();
        if let Some(ref wid) = explicit_ws_id {
            self.add_session_to_ade_folder(wid, &sid);
        }
        let _ = self.open_or_focus_agent_session_tab(sid.clone())?;
        Ok(sid)
    }

    // -------------------------------------------------------------------------
    // Canonical Active Sessions Aggregation (ADE Right Sidebar & Status Bar)
    // -------------------------------------------------------------------------

    /// Merges live/recently-exited native Agent PTYs from `TerminalRegistry::list_agent_sessions()`
    /// with active headless turns in `SessionManager`, enriched with workspace names and live
    /// tab focus state, sorted by `ActiveSessionActivity::sort_priority()` then recency.
    pub fn list_active_sessions(&self) -> Vec<ActiveSessionSnapshot> {
        let now_ms = Utc::now().timestamp_millis();
        let folders = self.workspaces();
        let active_center_view = self.active_center_view();
        let is_agent_focused = self.focused_target() == FocusTarget::AgentPtyTab;
        let open_session_tabs: HashSet<SessionId> = self
            .ui_state
            .read()
            .map(|ui| ui.center_tabs.session_tabs().into_iter().collect())
            .unwrap_or_default();

        let terminals: Vec<_> = self.terminal_registry.read().map(|reg| {
            reg.list_agent_sessions().into_iter().map(|term| {
                let preview = reg.last_non_empty_line(&term.id);
                (term, preview)
            }).collect()
        }).unwrap_or_default();
        let bridge = self.webview_bridge();
        let webviews = bridge.as_ref().map_or_else(Vec::new, |host| host.active_webview_session_ids());
        let attached: HashSet<_> = terminals.iter()
            .filter_map(|(term, _)| term.kind.agent_session_id().cloned())
            .chain(webviews.iter().cloned())
            .collect();
        let all_sessions = self.block_on_rt(self.session_manager.active_summaries(&attached));
        let by_id: HashMap<&SessionId, &SessionSummary> = all_sessions
            .iter()
            .map(|s| (&s.id, s))
            .collect();
        let cached = self.cached_sessions();
        let cached_by_id: HashMap<&SessionId, &SessionSummary> =
            cached.iter().map(|s| (&s.id, s)).collect();
        let lookup_summary = |sid: &SessionId| -> Option<&SessionSummary> {
            by_id
                .get(sid)
                .copied()
                .or_else(|| cached_by_id.get(sid).copied())
        };

        let mut merged: HashMap<SessionId, ActiveSessionSnapshot> = HashMap::new();

        for (term, last_output_preview) in terminals {
            let Some(session_id) = term.kind.agent_session_id().cloned() else {
                continue;
            };
            // Never let a stale exited PTY overwrite a live running PTY for the same session.
            if !term.running
                && merged
                    .get(&session_id)
                    .is_some_and(|prev| prev.activity != ActiveSessionActivity::Exited)
            {
                continue;
            }
            let engine = term.kind.agent_engine().unwrap_or(EngineKind::Claude);
            let summary = lookup_summary(&session_id);
            let is_center_active = matches!(
                &active_center_view,
                CenterViewKind::Session { session_id: active_sid } if active_sid == &session_id
            );
            let is_focused = is_center_active && is_agent_focused;
            let open_in_center_tab = is_center_active || open_session_tabs.contains(&session_id);

            let mut activity = classify_pty_activity(&term, now_ms, is_focused);
            if term.running
                && activity == ActiveSessionActivity::WaitingInput
                && summary.is_some_and(|s| {
                    s.state == SessionState::Running
                        || self.session_manager.external_session_running(s)
                })
            {
                activity = ActiveSessionActivity::Streaming;
            }

            let effective_host = summary
                .map(|s| s.host.clone())
                .unwrap_or_else(|| term.host.clone());
            let effective_cwd = summary
                .map(|s| s.cwd.clone())
                .filter(|c| !c.trim().is_empty())
                .unwrap_or_else(|| term.cwd.clone());
            let explicit_ws = summary.and_then(|s| s.workspace_id.as_ref());
            let matched_ws = self
                .match_workspace_index_resolved(
                    &folders,
                    &effective_host,
                    &effective_cwd,
                    explicit_ws,
                )
                .and_then(|idx| folders.get(idx));

            let title = summary
                .map(|s| s.effective_title().to_owned())
                .unwrap_or_else(|| term.title.clone());
            let pid = term
                .pid
                .or_else(|| summary.and_then(|s| s.pid))
                .or_else(|| summary.and_then(|s| self.session_manager.external_session_pid(s)));
            let last_activity_at_ms = term
                .last_output_at_ms
                .max(term.last_input_at_ms)
                .max(term.started_at_ms)
                .max(summary.and_then(|s| s.last_activity_at_ms).unwrap_or(0));

            merged.insert(
                session_id.clone(),
                ActiveSessionSnapshot {
                    session_id,
                    title,
                    engine,
                    host: effective_host,
                    cwd: effective_cwd,
                    workspace_id: matched_ws
                        .map(|w| w.id.clone())
                        .or_else(|| explicit_ws.cloned()),
                    workspace_name: matched_ws.map(|w| w.name.clone()),
                    runtime_mode: SessionRuntimeMode::NativePty,
                    activity,
                    terminal_id: Some(term.id.clone()),
                    pid,
                    externally_managed: false,
                    open_in_center_tab,
                    is_focused,
                    unread_output: term.unread_output && !is_focused,
                    exit_code: term.exit_code,
                    started_at_ms: term.started_at_ms,
                    last_activity_at_ms,
                    last_output_preview,
                },
            );
        }

        if let Some(bridge) = bridge {
            for session_id in webviews {
                if merged.contains_key(&session_id) {
                    continue;
                }
                let summary = lookup_summary(&session_id);
                let is_center_active = matches!(
                    &active_center_view,
                    CenterViewKind::Session { session_id: active_sid } if active_sid == &session_id
                );
                let is_focused = is_center_active && is_agent_focused;
                let open_in_center_tab =
                    is_center_active || open_session_tabs.contains(&session_id);
                let is_running = summary.is_some_and(|s| {
                    s.state == SessionState::Running
                        || self.session_manager.external_session_running(s)
                });
                if summary.is_some_and(|s| s.hidden) && !open_in_center_tab && !is_running {
                    continue;
                }
                let activity = match bridge.session_status(&session_id) {
                    WebviewTabStatus::Error(_) => ActiveSessionActivity::NeedsAttention,
                    _ if is_running => ActiveSessionActivity::Streaming,
                    WebviewTabStatus::Loading => ActiveSessionActivity::Starting,
                    WebviewTabStatus::Ready { .. } | WebviewTabStatus::Idle => {
                        ActiveSessionActivity::WaitingInput
                    }
                };
                let pid = summary
                    .and_then(|s| s.pid)
                    .or_else(|| summary.and_then(|s| self.session_manager.external_session_pid(s)));
                let effective_host = summary
                    .map(|s| s.host.clone())
                    .unwrap_or_else(HostId::local);
                let effective_cwd = summary.map(|s| s.cwd.clone()).unwrap_or_default();
                let explicit_ws = summary.and_then(|s| s.workspace_id.as_ref());
                let matched_ws = self
                    .match_workspace_index_resolved(
                        &folders,
                        &effective_host,
                        &effective_cwd,
                        explicit_ws,
                    )
                    .and_then(|idx| folders.get(idx));
                let title = summary
                    .map(|s| s.effective_title().to_owned())
                    .unwrap_or_else(|| session_id.as_str().to_owned());
                let engine = summary.map(|s| s.engine).unwrap_or(EngineKind::Claude);
                let last_activity_at_ms = summary
                    .and_then(|s| s.last_activity_at_ms)
                    .into_iter()
                    .chain(summary.map(|s| s.updated_at_ms))
                    .max()
                    .unwrap_or(now_ms);

                merged.insert(
                    session_id.clone(),
                    ActiveSessionSnapshot {
                        session_id: session_id.clone(),
                        title,
                        engine,
                        host: effective_host,
                        cwd: effective_cwd,
                        workspace_id: matched_ws
                            .map(|w| w.id.clone())
                            .or_else(|| explicit_ws.cloned()),
                        workspace_name: matched_ws.map(|w| w.name.clone()),
                        runtime_mode: SessionRuntimeMode::NativePty,
                        activity,
                        terminal_id: None,
                        pid,
                        externally_managed: self.is_codex_read_only_tab(&session_id),
                        open_in_center_tab,
                        is_focused,
                        unread_output: is_running && !is_focused,
                        exit_code: None,
                        started_at_ms: summary.map(|s| s.updated_at_ms).unwrap_or(now_ms),
                        last_activity_at_ms,
                        last_output_preview: Some("Native Extension GUI".to_owned()),
                    },
                );
            }
        }

        let mut merged_by_external_key: HashMap<(HostId, EngineKind, String), SessionId> =
            HashMap::new();
        for sid in merged.keys() {
            if let Some(s) = lookup_summary(sid)
                && let Some(ext_id) = s
                    .external_session_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
            {
                merged_by_external_key.insert(
                    (self.canonical_host_id(&s.host), s.engine, ext_id.to_owned()),
                    sid.clone(),
                );
            }
        }

        for summary in &all_sessions {
            let external = self.session_manager.external_session_running(summary);
            if summary.state != SessionState::Running && !external {
                continue;
            }
            let canonical_summary_host = self.canonical_host_id(&summary.host);
            let norm_ext_id = summary
                .external_session_id
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(ToOwned::to_owned);
            let target_id = if merged.contains_key(&summary.id) {
                summary.id.clone()
            } else if let Some(ref ext_id) = norm_ext_id
                && let Some(aliased_id) = merged_by_external_key.get(&(
                    canonical_summary_host.clone(),
                    summary.engine,
                    ext_id.clone(),
                ))
            {
                aliased_id.clone()
            } else {
                summary.id.clone()
            };

            if external && summary.hidden && !merged.contains_key(&target_id) {
                continue;
            }
            // A dead PTY must never mask a newly active turn in another client or headless turn.
            if merged.get(&target_id).is_some_and(|s| {
                s.terminal_id.is_some() && s.activity == ActiveSessionActivity::Exited
            }) {
                merged.remove(&target_id);
            }
            let resolved_pid = summary
                .pid
                .or_else(|| self.session_manager.external_session_pid(summary));
            let last_activity_at_ms = summary
                .last_activity_at_ms
                .unwrap_or(summary.updated_at_ms)
                .max(summary.updated_at_ms);

            if let Some(existing) = merged.get_mut(&target_id) {
                if existing.activity == ActiveSessionActivity::WaitingInput
                    || (external
                        && existing.activity == ActiveSessionActivity::Starting
                        && existing.terminal_id.is_none())
                {
                    existing.activity = ActiveSessionActivity::Streaming;
                }
                existing.pid = existing.pid.or(resolved_pid);
                existing.last_activity_at_ms = existing.last_activity_at_ms.max(last_activity_at_ms);
                if existing.workspace_id.is_none() {
                    let matched_ws = self
                        .match_workspace_index_resolved(
                            &folders,
                            &existing.host,
                            &existing.cwd,
                            summary.workspace_id.as_ref(),
                        )
                        .and_then(|idx| folders.get(idx));
                    existing.workspace_id = matched_ws
                        .map(|w| w.id.clone())
                        .or_else(|| summary.workspace_id.clone());
                    if existing.workspace_name.is_none() {
                        existing.workspace_name = matched_ws.map(|w| w.name.clone());
                    }
                }
                if external && existing.terminal_id.is_none() {
                    existing.externally_managed = external || self.is_codex_read_only_tab(&target_id);
                }
                if !existing.is_focused && existing.activity == ActiveSessionActivity::Streaming {
                    existing.unread_output = true;
                }
                continue;
            }
            let is_center_active = matches!(
                &active_center_view,
                CenterViewKind::Session { session_id: active_sid } if active_sid == &summary.id
            );
            let is_focused = is_center_active && is_agent_focused;
            let open_in_center_tab = is_center_active || open_session_tabs.contains(&summary.id);
            let matched_ws = self
                .match_workspace_index_resolved(
                    &folders,
                    &summary.host,
                    &summary.cwd,
                    summary.workspace_id.as_ref(),
                )
                .and_then(|idx| folders.get(idx));

            if let Some(ext_id) = norm_ext_id {
                merged_by_external_key.insert(
                    (canonical_summary_host, summary.engine, ext_id),
                    summary.id.clone(),
                );
            }

            merged.insert(
                summary.id.clone(),
                ActiveSessionSnapshot {
                    session_id: summary.id.clone(),
                    title: summary.effective_title().to_owned(),
                    engine: summary.engine,
                    host: summary.host.clone(),
                    cwd: summary.cwd.clone(),
                    workspace_id: matched_ws
                        .map(|w| w.id.clone())
                        .or(summary.workspace_id.clone()),
                    workspace_name: matched_ws.map(|w| w.name.clone()),
                    runtime_mode: if external {
                        SessionRuntimeMode::NativePty
                    } else {
                        SessionRuntimeMode::HeadlessRpc
                    },
                    activity: ActiveSessionActivity::Streaming,
                    terminal_id: None,
                    pid: resolved_pid,
                    externally_managed: external,
                    open_in_center_tab,
                    is_focused,
                    unread_output: !is_focused,
                    exit_code: None,
                    started_at_ms: summary.updated_at_ms,
                    last_activity_at_ms,
                    last_output_preview: None,
                },
            );
        }

        let mut out: Vec<ActiveSessionSnapshot> = merged.into_values().collect();
        out.sort_by(|a, b| {
            a.activity
                .sort_priority()
                .cmp(&b.activity.sort_priority())
                .then_with(|| b.last_activity_at_ms.cmp(&a.last_activity_at_ms))
                .then_with(|| a.session_id.as_str().cmp(b.session_id.as_str()))
        });
        out
    }
}

pub(crate) fn classify_pty_activity(
    term: &TerminalSummary,
    now_ms: i64,
    is_focused: bool,
) -> ActiveSessionActivity {
    if !term.running {
        return ActiveSessionActivity::Exited;
    }
    if term
        .last_bell_at_ms
        .is_some_and(|bell_ms| bell_ms > term.last_input_at_ms)
        && !is_focused
    {
        return ActiveSessionActivity::NeedsAttention;
    }
    if term.last_output_at_ms == 0
        && now_ms.saturating_sub(term.started_at_ms) < ACTIVE_STREAMING_WINDOW_MS
    {
        return ActiveSessionActivity::Starting;
    }
    if term.last_output_at_ms > 0
        && now_ms.saturating_sub(term.last_output_at_ms) < ACTIVE_STREAMING_WINDOW_MS
    {
        return ActiveSessionActivity::Streaming;
    }
    ActiveSessionActivity::WaitingInput
}
