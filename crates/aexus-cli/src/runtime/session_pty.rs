use std::collections::{HashMap, HashSet};

use aexus_contract::{
    ActiveSessionActivity, ActiveSessionSnapshot, CenterViewKind, EngineKind, HostId, SessionId,
    SessionRuntimeMode, SessionState, SessionSummary, TerminalKind, WorkspaceId,
};
use aexus_session::SessionListFilter;
use aexus_terminal::SpawnTerminalRequest;
use chrono::Utc;
use serde_json::{Value, json};

use super::{AexusRuntime, RuntimeUiEvent};

const STREAMING_ACTIVITY_WINDOW_MS: i64 = 2_500;
const STARTING_ACTIVITY_WINDOW_MS: i64 = 2_000;

impl AexusRuntime {
    /// Opens or reattaches a real native coding-agent CLI PTY inside `TerminalRegistry`
    /// (`TerminalKind::AgentSession`) for `session_id`, optionally focusing its center pane tab.
    pub async fn open_native_session_pty(
        &self,
        session_id: SessionId,
        cols: Option<u16>,
        rows: Option<u16>,
        focus: bool,
    ) -> Result<Value, String> {
        self.ensure_session_known(&session_id).await;
        let mut summary = self
            .sessions
            .get(&session_id)
            .await
            .ok_or_else(|| format!("session not found: {session_id}"))?;

        let existing_live = {
            let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
            reg.terminal_for_session(&session_id)
                .and_then(|tid| reg.get(&tid))
                .filter(|t| t.running)
        };

        let (term_summary, launched_command, resumed) = if let Some(live) = existing_live {
            if let (Some(c), Some(r)) = (cols, rows) {
                let _ = self
                    .terminals
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .resize(&live.id, c, r);
            }
            let refreshed = self
                .terminals
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .get(&live.id)
                .unwrap_or(live);
            let cmd_preview = self
                .sessions
                .native_pty_launch_spec(&session_id)
                .await
                .map(|s| format_command_preview(&s.program, &s.args))
                .unwrap_or_else(|| summary.engine.binary_name().to_owned());
            (refreshed, cmd_preview, true)
        } else {
            for _ in 0..8 {
                let stale_tid = self
                    .terminals
                    .read()
                    .unwrap_or_else(|e| e.into_inner())
                    .terminal_for_session(&session_id);
                let Some(old_tid) = stale_tid else {
                    break;
                };
                if self
                    .terminals
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .terminate(&old_tid)
                    .is_err()
                {
                    break;
                }
            }
            if self.discover_on_workspace_open
                && summary.host.is_local()
                && self.sessions.external_session_running(&summary)
            {
                let _ = self.sessions.refresh_running_external_sessions().await;
                if let Some(fresh) = self.sessions.get(&session_id).await {
                    summary = fresh;
                }
            }
            let ext_writer_busy = self.sessions.codex_writer_active(&summary)
                || self.sessions.external_writer_active(&summary);
            if (ext_writer_busy || summary.engine == EngineKind::Antigravity)
                && summary.host.is_local()
                && self.ui_harness_bridge().is_some()
            {
                let enriched = self.enrich_session_summary(summary);
                let _ = self.sessions.reattach_ui(&session_id).await;
                self.track_open_center_session(&session_id);
                if focus {
                    {
                        let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                        layout.active_memory_mut().active_center_view = CenterViewKind::Session {
                            session_id: session_id.clone(),
                        };
                        layout.bump_epoch();
                        self.persist_layout(&layout);
                    }
                    self.sessions.set_active_ui_session(Some(session_id.clone()));
                    self.emit(RuntimeUiEvent::OpenCenterSession(session_id.clone()));
                    self.emit(RuntimeUiEvent::LayoutChanged);
                }
                self.emit(RuntimeUiEvent::SessionChanged);
                return Ok(json!({
                    "session": enriched,
                    "terminal_id": format!("webview:{session_id}"),
                    "pid": enriched.pid,
                    "launched_command": "webview",
                    "resumed": true,
                    "webview": true,
                }));
            }
            if self.sessions.codex_writer_active(&summary) {
                return Err("This session is already running in another Codex client. Open its history in ADE.".to_owned());
            }
            if self.sessions.external_writer_active(&summary) {
                return Err(format!(
                    "This session is already running in another {} client. Open its history in ADE.",
                    summary.engine.display_name()
                ));
            }

            let spec = self
                .sessions
                .native_pty_launch_spec(&session_id)
                .await
                .ok_or_else(|| format!("session not found: {session_id}"))?;
            let resumed = summary.external_session_id.is_some();
            let preassigned_id = spec.preassigned_external_id;
            let cmd_preview = format_command_preview(&spec.program, &spec.args);
            let cwd_opt = (!spec.cwd.trim().is_empty()).then(|| {
                if summary.host.is_local() && !std::path::Path::new(spec.cwd.trim()).is_dir() {
                    dirs::home_dir()
                        .map(|h| h.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "/tmp".to_owned())
                } else {
                    spec.cwd.clone()
                }
            });
            let env_pairs: Vec<(String, String)> = spec.env.into_iter().collect();

            if !summary.host.is_local()
                && let Ok(host_spec) = self.resolve_host_id_or_alias(&summary.host)
            {
                let mut reg = self.terminals.write().unwrap_or_else(|e| e.into_inner());
                if host_spec.id != summary.host {
                    let mut alias_spec = host_spec.clone();
                    alias_spec.id = summary.host.clone();
                    reg.register_host_spec(alias_spec);
                }
                reg.register_host_spec(host_spec);
            }

            let spawned = self
                .terminals
                .write()
                .unwrap_or_else(|e| e.into_inner())
                .spawn(SpawnTerminalRequest {
                    host: summary.host.clone(),
                    cwd: cwd_opt,
                    title: Some(summary.effective_title().to_owned()),
                    cols: cols.unwrap_or(120),
                    rows: rows.unwrap_or(36),
                    env: env_pairs,
                    env_remove: spec.env_remove,
                    program_override: Some((spec.program, spec.args)),
                    kind: TerminalKind::AgentSession {
                        session_id: session_id.clone(),
                        engine: summary.engine,
                    },
                    ..Default::default()
                })
                .map_err(|e| e.to_string())?;
            if let Some(native_id) = preassigned_id {
                let candidate_dup_id = aexus_session::discovered_session_id_for_host(
                    &summary.host,
                    summary.engine,
                    &native_id,
                );
                summary = self
                    .sessions
                    .bind_external_id(&session_id, native_id)
                    .await
                    .map_err(|err| err.to_string())?;
                if candidate_dup_id != session_id
                    && self.sessions.get(&candidate_dup_id).await.is_none()
                {
                    let _ = self.store.delete_session(&candidate_dup_id);
                    let _ = self.store.delete_session_override(&candidate_dup_id);
                }
            }
            (spawned, cmd_preview, resumed)
        };

        let initial_activity_ms = term_summary
            .last_output_at_ms
            .max(term_summary.started_at_ms);
        if let Some(updated_sum) = self
            .sessions
            .attach_pty_state(
                &session_id,
                term_summary.id.clone(),
                term_summary.pid,
                initial_activity_ms,
            )
            .await
        {
            summary = updated_sum;
        } else {
            summary.runtime_mode = Some(SessionRuntimeMode::NativePty);
            summary.pty_terminal_id = Some(term_summary.id.clone());
            summary.pid = term_summary.pid;
            summary.last_activity_at_ms = Some(initial_activity_ms);
        }
        let _ = self.store.upsert_session(&summary);
        let _ = self.sessions.reattach_ui(&session_id).await;
        self.track_open_center_session(&session_id);

        if focus {
            {
                let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                layout.active_memory_mut().active_center_view = CenterViewKind::Session {
                    session_id: session_id.clone(),
                };
                layout.bump_epoch();
                self.persist_layout(&layout);
            }
            self.sessions.set_active_ui_session(Some(session_id.clone()));
            self.emit(RuntimeUiEvent::OpenCenterSession(session_id));
            self.emit(RuntimeUiEvent::LayoutChanged);
        }

        self.emit(RuntimeUiEvent::TerminalChanged);
        self.emit(RuntimeUiEvent::SessionChanged);

        Ok(json!({
            "session": summary,
            "terminal_id": term_summary.id,
            "pid": term_summary.pid,
            "launched_command": launched_command,
            "resumed": resumed,
        }))
    }

    /// Unified active sessions view model powering both the ADE Right Sidebar ("Active Sessions")
    /// and `aexus-code session active`. Merges live/recently-exited native Agent PTYs and active
    /// headless turns, sorted by [`ActiveSessionActivity::sort_priority`] then `last_activity_at_ms DESC`.
    pub async fn list_active_sessions(
        &self,
        engine_filter: Option<EngineKind>,
        host_filter: Option<HostId>,
        workspace_filter: Option<WorkspaceId>,
    ) -> Vec<ActiveSessionSnapshot> {
        let now_ms = Utc::now().timestamp_millis();
        let workspaces = self
            .workspaces
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let open_center: HashSet<SessionId> = self
            .open_center_sessions
            .read()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default();
        let focused_sid = match &self
            .layout
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .active_memory()
            .active_center_view
        {
            CenterViewKind::Session { session_id } => Some(session_id.clone()),
            _ => None,
        };

        let all_sessions: HashMap<SessionId, SessionSummary> = self
            .sessions
            .list_filtered(SessionListFilter {
                include_hidden: true,
                ..Default::default()
            })
            .await
            .into_iter()
            .map(|s| (s.id.clone(), s))
            .collect();

        let agent_pty_entries: Vec<(aexus_contract::TerminalSummary, Option<String>)> = {
            let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
            reg.list_agent_sessions()
                .into_iter()
                .map(|term| {
                    let preview = reg.last_non_empty_line(&term.id);
                    (term, preview)
                })
                .collect()
        };

        let mut merged: HashMap<SessionId, ActiveSessionSnapshot> = HashMap::new();

        for (term, preview) in agent_pty_entries {
            let TerminalKind::AgentSession {
                ref session_id,
                engine,
            } = term.kind
            else {
                continue;
            };
            // Never let a stale exited PTY overwrite a live running PTY for the same session.
            if !term.running
                && merged
                    .get(session_id)
                    .is_some_and(|prev| prev.activity != ActiveSessionActivity::Exited)
            {
                continue;
            }

            let maybe_summary = all_sessions.get(session_id);
            let title = maybe_summary
                .map(|s| s.effective_title().to_owned())
                .unwrap_or_else(|| term.title.clone());
            let host = maybe_summary
                .map(|s| s.host.clone())
                .unwrap_or_else(|| term.host.clone());
            let cwd = maybe_summary
                .map(|s| s.cwd.clone())
                .filter(|c| !c.trim().is_empty())
                .unwrap_or_else(|| term.cwd.clone());
            let explicit_ws = maybe_summary.and_then(|s| s.workspace_id.clone());
            let (ws_id, ws_name) =
                self.resolve_workspace_for_session(explicit_ws.as_ref(), &host, &cwd, &workspaces);

            let is_focused = focused_sid.as_ref() == Some(session_id);
            let open_in_center_tab = is_focused || open_center.contains(session_id);
            let mut activity = classify_pty_activity(&term, is_focused, now_ms);
            if term.running
                && activity == ActiveSessionActivity::WaitingInput
                && maybe_summary.is_some_and(|s| {
                    s.state == SessionState::Running || self.sessions.external_session_running(s)
                })
            {
                activity = ActiveSessionActivity::Streaming;
            }
            let last_activity_at_ms = term
                .last_output_at_ms
                .max(term.last_input_at_ms)
                .max(term.started_at_ms)
                .max(
                    maybe_summary
                        .and_then(|s| s.last_activity_at_ms)
                        .unwrap_or(0),
                );
            let pty_pid = term
                .pid
                .or_else(|| maybe_summary.and_then(|s| self.sessions.external_session_pid(s)));

            merged.insert(
                session_id.clone(),
                ActiveSessionSnapshot {
                    session_id: session_id.clone(),
                    title,
                    engine,
                    host,
                    cwd,
                    workspace_id: ws_id,
                    workspace_name: ws_name,
                    runtime_mode: SessionRuntimeMode::NativePty,
                    activity,
                    terminal_id: Some(term.id),
                    pid: pty_pid,
                    externally_managed: false,
                    open_in_center_tab,
                    is_focused,
                    unread_output: term.unread_output && !is_focused,
                    exit_code: term.exit_code,
                    started_at_ms: term.started_at_ms,
                    last_activity_at_ms,
                    last_output_preview: preview,
                },
            );
        }

        // Include headless turns and live activity reported across all 8 engines locally or remotely.
        for (sid, summary) in &all_sessions {
            let external = self.is_external_session_running(summary);
            if summary.state != SessionState::Running && !external {
                continue;
            }
            if external && summary.hidden && !merged.contains_key(sid) {
                continue;
            }
            // A dead PTY must never mask an active headless or external turn.
            if merged
                .get(sid)
                .is_some_and(|prev| prev.activity == ActiveSessionActivity::Exited)
            {
                merged.remove(sid);
            }
            if let Some(existing) = merged.get_mut(sid) {
                if existing.activity == ActiveSessionActivity::WaitingInput {
                    existing.activity = ActiveSessionActivity::Streaming;
                }
                if existing.pid.is_none() {
                    existing.pid = summary
                        .pid
                        .or_else(|| self.sessions.external_session_pid(summary));
                }
                let ext_ts = summary.last_activity_at_ms.unwrap_or(summary.updated_at_ms);
                existing.last_activity_at_ms = existing.last_activity_at_ms.max(ext_ts);
                continue;
            }

            let (ws_id, ws_name) = self.resolve_workspace_for_session(
                summary.workspace_id.as_ref(),
                &summary.host,
                &summary.cwd,
                &workspaces,
            );
            let is_focused = focused_sid.as_ref() == Some(sid);
            let open_in_center_tab = is_focused || open_center.contains(sid);
            let last_activity_at_ms = summary.last_activity_at_ms.unwrap_or(summary.updated_at_ms);
            merged.insert(
                sid.clone(),
                ActiveSessionSnapshot {
                    session_id: sid.clone(),
                    title: summary.effective_title().to_owned(),
                    engine: summary.engine,
                    host: summary.host.clone(),
                    cwd: summary.cwd.clone(),
                    workspace_id: ws_id,
                    workspace_name: ws_name,
                    runtime_mode: if external {
                        SessionRuntimeMode::NativePty
                    } else {
                        SessionRuntimeMode::HeadlessRpc
                    },
                    activity: ActiveSessionActivity::Streaming,
                    terminal_id: None,
                    pid: summary
                        .pid
                        .or_else(|| self.sessions.external_session_pid(summary)),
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

        let mut snapshots: Vec<ActiveSessionSnapshot> = merged.into_values().collect();

        let resolved_ws_filter = workspace_filter.as_ref().and_then(|sel| {
            self.resolve_workspace_selector(sel.as_str())
                .map(|w| w.id)
                .or_else(|| Some(sel.clone()))
        });
        snapshots.retain(|s| {
            engine_filter.is_none_or(|e| s.engine == e)
                && host_filter
                    .as_ref()
                    .is_none_or(|hf| self.hosts_equivalent(&s.host, hf))
                && resolved_ws_filter
                    .as_ref()
                    .is_none_or(|w| s.workspace_id.as_ref() == Some(w))
        });

        snapshots.sort_by(|a, b| {
            a.activity
                .sort_priority()
                .cmp(&b.activity.sort_priority())
                .then_with(|| b.last_activity_at_ms.cmp(&a.last_activity_at_ms))
                .then_with(|| a.session_id.as_str().cmp(b.session_id.as_str()))
        });
        snapshots
    }

    pub(crate) fn read_native_session_pty(
        &self,
        session_id: &SessionId,
        lines: usize,
    ) -> Result<Value, String> {
        let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
        let tid = reg
            .terminal_for_session(session_id)
            .ok_or_else(|| format!("no active native PTY for session: {session_id}"))?;
        let recent = reg
            .read_recent_lines(&tid, lines.max(1))
            .map_err(|e| e.to_string())?;
        Ok(json!({
            "session_id": session_id,
            "terminal_id": tid,
            "lines": recent,
        }))
    }

    pub(crate) fn track_open_center_session(&self, session_id: &SessionId) {
        let mut guard = self
            .open_center_sessions
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if !guard.contains(session_id) {
            guard.push(session_id.clone());
        }
    }

    pub(crate) fn untrack_open_center_session(&self, session_id: &SessionId) {
        let mut guard = self
            .open_center_sessions
            .write()
            .unwrap_or_else(|e| e.into_inner());
        guard.retain(|id| id != session_id);
    }

    /// Determines whether `summary` represents an externally running session across any of the
    /// 8 CLI/IDE engines (as opposed to an in-process native PTY or in-process headless turn).
    ///
    /// Relies on verified live turn activity (`external_session_running`, which checks `inProgress`
    /// / active turn markers) rather than idle writer locks (`codex_writer_active` / `<id>.lock`),
    /// because `ChatGPT.app` / `codex app-server` keeps `<id>.lock` open on completed tabs.
    pub(crate) fn is_external_session_running(&self, summary: &SessionSummary) -> bool {
        let has_live_agent_pty = {
            let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
            reg.terminal_for_session(&summary.id)
                .and_then(|tid| reg.get(&tid))
                .is_some_and(|t| t.running)
        };
        if has_live_agent_pty {
            return false;
        }
        self.sessions.external_session_running(summary)
    }

    pub(crate) fn enrich_session_summary(&self, mut summary: SessionSummary) -> SessionSummary {
        let live_term = {
            let reg = self.terminals.read().unwrap_or_else(|e| e.into_inner());
            reg.terminal_for_session(&summary.id)
                .and_then(|tid| reg.get(&tid))
                .filter(|term| term.running)
        };
        if let Some(term) = live_term {
            summary.pty_terminal_id = Some(term.id.clone());
            summary.pid = term
                .pid
                .or_else(|| self.sessions.external_session_pid(&summary));
            let last_ts = term
                .last_output_at_ms
                .max(term.last_input_at_ms)
                .max(term.started_at_ms);
            if last_ts > 0 {
                summary.last_activity_at_ms = Some(
                    summary
                        .last_activity_at_ms
                        .map_or(last_ts, |prev| prev.max(last_ts)),
                );
            }
            let pty_act = classify_pty_activity(&term, false, Utc::now().timestamp_millis());
            if self.sessions.external_session_running(&summary)
                || matches!(
                    pty_act,
                    ActiveSessionActivity::Streaming | ActiveSessionActivity::Starting
                )
            {
                summary.state = SessionState::Running;
            }
        } else {
            summary.pty_terminal_id = None;
            if self.sessions.external_session_running(&summary) {
                summary.state = SessionState::Running;
                summary.pid = self.sessions.external_session_pid(&summary).or(summary.pid);
                if summary.last_activity_at_ms.is_none() && summary.updated_at_ms > 0 {
                    summary.last_activity_at_ms = Some(summary.updated_at_ms);
                }
            } else if summary.state != SessionState::Running {
                summary.pid = None;
            } else {
                if summary.pid.is_none() {
                    summary.pid = self.sessions.external_session_pid(&summary);
                }
                if summary.last_activity_at_ms.is_none() && summary.updated_at_ms > 0 {
                    summary.last_activity_at_ms = Some(summary.updated_at_ms);
                }
            }
        }
        summary
    }
}

pub(super) fn classify_pty_activity(
    term: &aexus_contract::TerminalSummary,
    is_focused: bool,
    now_ms: i64,
) -> ActiveSessionActivity {
    if !term.running {
        return ActiveSessionActivity::Exited;
    }
    if let Some(bell_ts) = term.last_bell_at_ms
        && bell_ts > term.last_input_at_ms
        && !is_focused
    {
        return ActiveSessionActivity::NeedsAttention;
    }
    if term.last_output_at_ms > 0
        && now_ms.saturating_sub(term.last_output_at_ms) < STREAMING_ACTIVITY_WINDOW_MS
    {
        return ActiveSessionActivity::Streaming;
    }
    if term.last_output_at_ms == 0
        && now_ms.saturating_sub(term.started_at_ms) < STARTING_ACTIVITY_WINDOW_MS
    {
        return ActiveSessionActivity::Starting;
    }
    ActiveSessionActivity::WaitingInput
}

impl AexusRuntime {
    fn resolve_workspace_for_session(
        &self,
        explicit_ws: Option<&WorkspaceId>,
        host: &HostId,
        cwd: &str,
        workspaces: &[aexus_contract::WorkspaceFolder],
    ) -> (Option<WorkspaceId>, Option<String>) {
        if let Some(ws) = workspaces
            .iter()
            .find(|w| self.session_matches_ws(explicit_ws, host, cwd, w))
        {
            return (Some(ws.id.clone()), Some(ws.name.clone()));
        }
        (explicit_ws.cloned(), None)
    }
}

fn format_command_preview(program: &str, args: &[String]) -> String {
    if args.is_empty() {
        program.to_owned()
    } else {
        format!("{program} {}", args.join(" "))
    }
}
