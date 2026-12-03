use std::str::FromStr;

use aexus_contract::{
    ContextChip, EngineKind, HostId, SessionEvent, SessionEventKind, SessionId, SessionRuntimeMode,
    SessionState, SessionSummary, ThinkingEffort, WorkspaceId,
};
use rusqlite::{Connection, OptionalExtension, params};

use crate::error::{StoreError, StoreResult};
use crate::schema::{canonical_ext_session_id, parse_ext_session_id};

use super::{AexusStore, bool_to_int, now_ms};

const SESSION_SELECT_COLUMNS: &str = "id, title, custom_title, engine, model, effort, host, cwd,
    state, pinned, hidden, hidden_at, source_path, workspace_id, runtime_mode,
    external_session_id, context_used_tokens, context_window_tokens,
    context_chips_json, updated_at";

impl AexusStore {
    // -------------------------------------------------------------------------
    // Sessions CRUD
    // -------------------------------------------------------------------------

    pub fn upsert_session(&self, session: &SessionSummary) -> StoreResult<()> {
        let (session, chips_json, created_at) = prepare_session_upsert(session)?;
        self.write(move |conn| exec_upsert_session(conn, &session, &chips_json, created_at))
    }

    /// Enqueues a session summary upsert onto the serialized WAL writer without blocking.
    pub fn upsert_session_async(&self, session: &SessionSummary) -> StoreResult<()> {
        let (session, chips_json, created_at) = prepare_session_upsert(session)?;
        self.write_async(move |conn| exec_upsert_session(conn, &session, &chips_json, created_at))
    }

    pub fn get_session(&self, id: &SessionId) -> StoreResult<Option<SessionSummary>> {
        let id = id.as_str().to_owned();
        self.read(move |conn| {
            let sql = format!("SELECT {SESSION_SELECT_COLUMNS} FROM sessions WHERE id = ?1");
            let mut stmt = conn.prepare_cached(&sql)?;
            let row = stmt
                .query_row(params![id], |r| Ok(raw_session_row(r)))
                .optional()?;
            match row {
                Some(raw) => Ok(Some(raw?)),
                None => Ok(None),
            }
        })
    }

    pub fn list_sessions(&self) -> StoreResult<Vec<SessionSummary>> {
        self.read(|conn| {
            let sql = format!(
                "SELECT {SESSION_SELECT_COLUMNS} FROM sessions
                 WHERE id NOT IN (SELECT session_id FROM deleted_session_tombstones)
                 ORDER BY pinned DESC, updated_at DESC"
            );
            let mut stmt = conn.prepare_cached(&sql)?;
            let rows = stmt.query_map([], |r| Ok(raw_session_row(r)))?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item??);
            }
            Ok(out)
        })
    }

    /// Lists non-hidden persisted sessions, optionally scoped to a workspace.
    pub fn list_visible_sessions(
        &self,
        workspace_id: Option<&WorkspaceId>,
    ) -> StoreResult<Vec<SessionSummary>> {
        let ws = workspace_id.map(|w| w.as_str().to_owned());
        self.read(move |conn| query_sessions_by_visibility(conn, false, ws.as_deref()))
    }

    /// Lists soft-hidden persisted sessions, optionally scoped to a workspace.
    pub fn list_hidden_sessions(
        &self,
        workspace_id: Option<&WorkspaceId>,
    ) -> StoreResult<Vec<SessionSummary>> {
        let ws = workspace_id.map(|w| w.as_str().to_owned());
        self.read(move |conn| query_sessions_by_visibility(conn, true, ws.as_deref()))
    }

    /// Updates a persisted session's execution runtime mode (`native_pty` vs `headless_rpc`).
    pub fn set_session_runtime_mode(
        &self,
        id: &SessionId,
        mode: SessionRuntimeMode,
    ) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        let mode_str = mode.as_str();
        self.write(move |conn| {
            let mut stmt =
                conn.prepare_cached("UPDATE sessions SET runtime_mode = ?2 WHERE id = ?1")?;
            let changed = stmt.execute(params![id, mode_str])?;
            Ok(changed > 0)
        })
    }

    /// Updates only the automatic/extension-reported `title` column on an existing persisted
    /// session without touching `custom_title` or override/lifecycle flags, and without inserting
    /// tombstoned or deleted rows.
    pub fn set_session_reported_title(&self, id: &SessionId, title: &str) -> StoreResult<bool> {
        let Some(clean_title) = normalize_opt_text(Some(title)) else {
            return Ok(false);
        };
        let id = id.as_str().to_owned();
        let now = now_ms();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "UPDATE sessions SET title = ?2, updated_at = ?3
                 WHERE id = ?1
                   AND id NOT IN (SELECT session_id FROM deleted_session_tombstones)",
            )?;
            let changed = stmt.execute(params![id, clean_title, now])?;
            Ok(changed > 0)
        })
    }

    /// Non-blocking WAL variant of [`Self::set_session_reported_title`].
    pub fn set_session_reported_title_async(
        &self,
        id: &SessionId,
        title: &str,
    ) -> StoreResult<()> {
        let Some(clean_title) = normalize_opt_text(Some(title)) else {
            return Ok(());
        };
        let id = id.as_str().to_owned();
        let now = now_ms();
        self.write_async(move |conn| {
            let mut stmt = conn.prepare_cached(
                "UPDATE sessions SET title = ?2, updated_at = ?3
                 WHERE id = ?1
                   AND id NOT IN (SELECT session_id FROM deleted_session_tombstones)",
            )?;
            stmt.execute(params![id, clean_title, now])?;
            Ok(())
        })
    }

    pub fn delete_session(&self, id: &SessionId) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM sessions WHERE id = ?1")?;
            let changed = stmt.execute(params![id])?;
            Ok(changed > 0)
        })
    }

    // -------------------------------------------------------------------------
    // Session Events CRUD
    // -------------------------------------------------------------------------

    pub fn append_session_event(&self, event: &SessionEvent) -> StoreResult<()> {
        let session_id = event.session_id.as_str().to_owned();
        let seq = i64::try_from(event.seq).unwrap_or(i64::MAX);
        let timestamp_ms = event.timestamp_ms;
        let kind_json = serde_json::to_string(&event.kind)?;
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "INSERT INTO session_events (session_id, seq, timestamp_ms, kind_json)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(session_id, seq) DO UPDATE SET
                    timestamp_ms = excluded.timestamp_ms,
                    kind_json = excluded.kind_json",
            )?;
            stmt.execute(params![session_id, seq, timestamp_ms, kind_json])?;
            Ok(())
        })
    }

    /// Enqueues a batch of session events onto the serialized WAL writer inside one transaction without blocking.
    pub fn append_session_events_async(&self, events: &[SessionEvent]) -> StoreResult<()> {
        if events.is_empty() {
            return Ok(());
        }
        let serialized = serialize_session_events(events)?;
        self.write_async(move |conn| exec_append_session_events(conn, serialized, true))
    }

    pub fn append_session_events(&self, events: &[SessionEvent]) -> StoreResult<()> {
        if events.is_empty() {
            return Ok(());
        }
        let serialized = serialize_session_events(events)?;
        self.write(move |conn| exec_append_session_events(conn, serialized, false))
    }

    pub fn list_session_events(
        &self,
        session_id: &SessionId,
        after_seq: Option<u64>,
        limit: Option<usize>,
    ) -> StoreResult<Vec<SessionEvent>> {
        let session_id_str = session_id.as_str().to_owned();
        let after = after_seq
            .map(|v| i64::try_from(v).unwrap_or(i64::MAX))
            .unwrap_or(-1);
        let limit_val = limit
            .map(|v| i64::try_from(v).unwrap_or(i64::MAX))
            .unwrap_or(-1);

        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT session_id, seq, timestamp_ms, kind_json
                 FROM session_events
                 WHERE session_id = ?1 AND seq > ?2
                 ORDER BY seq ASC
                 LIMIT ?3",
            )?;
            let rows = stmt.query_map(params![session_id_str, after, limit_val], |r| {
                let sid: String = r.get(0)?;
                let seq: i64 = r.get(1)?;
                let ts: i64 = r.get(2)?;
                let kind_json: String = r.get(3)?;
                Ok((sid, seq, ts, kind_json))
            })?;

            let mut out = Vec::new();
            for row in rows {
                let (sid, seq, ts, kind_json) = row?;
                let kind: SessionEventKind = match serde_json::from_str(&kind_json) {
                    Ok(parsed) => parsed,
                    Err(err) => {
                        tracing::warn!(
                            session_id = %sid,
                            seq,
                            error = %err,
                            "skipping malformed persisted session_event row"
                        );
                        continue;
                    }
                };
                out.push(SessionEvent {
                    seq: seq.max(0) as u64,
                    session_id: SessionId::new(sid),
                    timestamp_ms: ts,
                    kind,
                });
            }
            Ok(out)
        })
    }

    pub fn delete_session_events(&self, session_id: &SessionId) -> StoreResult<usize> {
        let session_id = session_id.as_str().to_owned();
        self.write(move |conn| {
            let mut stmt =
                conn.prepare_cached("DELETE FROM session_events WHERE session_id = ?1")?;
            let removed = stmt.execute(params![session_id])?;
            Ok(removed)
        })
    }
}

type SerializedSessionEvent = (String, i64, i64, String);

fn query_sessions_by_visibility(
    conn: &Connection,
    hidden: bool,
    workspace_id: Option<&str>,
) -> StoreResult<Vec<SessionSummary>> {
    let hidden_val = bool_to_int(hidden);
    let mut out = Vec::new();
    match workspace_id {
        Some(ws_id) => {
            let sql = format!(
                "SELECT {SESSION_SELECT_COLUMNS} FROM sessions
                 WHERE workspace_id = ?1 AND hidden = ?2
                   AND id NOT IN (SELECT session_id FROM deleted_session_tombstones)
                 ORDER BY pinned DESC, updated_at DESC"
            );
            let mut stmt = conn.prepare_cached(&sql)?;
            let rows = stmt.query_map(params![ws_id, hidden_val], |r| Ok(raw_session_row(r)))?;
            for item in rows {
                out.push(item??);
            }
        }
        None => {
            let sql = format!(
                "SELECT {SESSION_SELECT_COLUMNS} FROM sessions
                 WHERE hidden = ?1
                   AND id NOT IN (SELECT session_id FROM deleted_session_tombstones)
                 ORDER BY pinned DESC, updated_at DESC"
            );
            let mut stmt = conn.prepare_cached(&sql)?;
            let rows = stmt.query_map(params![hidden_val], |r| Ok(raw_session_row(r)))?;
            for item in rows {
                out.push(item??);
            }
        }
    }
    Ok(out)
}

pub(super) fn normalize_opt_text(input: Option<&str>) -> Option<String> {
    input
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn prepare_session_upsert(session: &SessionSummary) -> StoreResult<(SessionSummary, String, i64)> {
    let session = session.clone();
    let chips_json = serde_json::to_string(&session.context_chips)?;
    let created_at = if session.updated_at_ms > 0 {
        session.updated_at_ms
    } else {
        now_ms()
    };
    Ok((session, chips_json, created_at))
}

fn exec_upsert_session(
    conn: &mut Connection,
    session: &SessionSummary,
    chips_json: &str,
    created_at: i64,
) -> StoreResult<()> {
    let tx = conn.savepoint()?;
    let ext_lookup = normalize_opt_text(session.external_session_id.as_deref())
        .or_else(|| parse_ext_session_id(session.id.as_str()).map(|(_, _, ext)| ext));

    // Never resurrect a hard-deleted session from an in-flight async upsert (`turn_observer` / `TitleChanged`).
    {
        let mut tomb_stmt = tx.prepare_cached(
            "SELECT 1 FROM deleted_session_tombstones WHERE session_id = ?1",
        )?;
        if tomb_stmt
            .query_row(params![session.id.as_str()], |_| Ok(()))
            .optional()?
            .is_some()
        {
            return Ok(());
        }
        if let Some(ref ext) = ext_lookup {
            let canonical_ext =
                canonical_ext_session_id(session.engine.as_str(), session.host.as_str(), ext);
            if canonical_ext != session.id.as_str()
                && tomb_stmt
                    .query_row(params![&canonical_ext], |_| Ok(()))
                    .optional()?
                    .is_some()
            {
                return Ok(());
            }
        }
    }

    let raw_title = session
        .original_title
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&session.title);
    let custom_title = normalize_opt_text(session.custom_title.as_deref());

    type OverrideTuple = (Option<String>, i64, i64, Option<i64>, Option<String>);
    let mut existing_ov: Option<OverrideTuple> = tx
        .query_row(
            "SELECT custom_title, pinned, hidden, hidden_at, workspace_id
             FROM session_overrides WHERE session_id = ?1",
            params![session.id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;

    if existing_ov.is_none()
        && let Some(ref ext) = ext_lookup
    {
        existing_ov = tx
            .query_row(
                "SELECT custom_title, pinned, hidden, hidden_at, workspace_id
                 FROM session_overrides
                 WHERE engine = ?1 AND host = ?2 AND external_session_id = ?3
                 ORDER BY updated_at DESC LIMIT 1",
                params![session.engine.as_str(), session.host.as_str(), ext],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;
    }

    let (eff_custom_title, eff_pinned, eff_hidden, eff_hidden_at, eff_workspace_id) =
        match existing_ov {
            Some((ov_title, ov_pinned, ov_hidden, ov_hidden_at, ov_ws_id)) => {
                // `session_overrides` is the authoritative record for user-owned fields
                // (`custom_title`, `pinned`, `hidden`, `hidden_at`, `workspace_id`) so an
                // async full-summary upsert never reverts concurrent rename/reset/hide/pin.
                let merged_title = normalize_opt_text(ov_title.as_deref());
                let is_hidden = ov_hidden != 0;
                let merged_hidden_at = if is_hidden {
                    ov_hidden_at.or(session.hidden_at_ms)
                } else {
                    None
                };
                let merged_ws = ov_ws_id.or_else(|| {
                    session
                        .workspace_id
                        .as_ref()
                        .map(|w| w.as_str().to_owned())
                });
                (
                    merged_title,
                    ov_pinned,
                    bool_to_int(is_hidden),
                    merged_hidden_at,
                    merged_ws,
                )
            }
            None => {
                let hidden_at = if session.hidden {
                    session.hidden_at_ms
                } else {
                    None
                };
                (
                    custom_title,
                    bool_to_int(session.pinned),
                    bool_to_int(session.hidden),
                    hidden_at,
                    session.workspace_id.as_ref().map(|w| w.as_str().to_owned()),
                )
            }
        };

    let runtime_mode = session.runtime_mode.unwrap_or_default().as_str();

    {
        let mut stmt = tx.prepare_cached(
            "INSERT INTO sessions (
                id, title, custom_title, engine, model, effort, host, cwd, state, pinned,
                hidden, hidden_at, source_path, workspace_id, runtime_mode,
                external_session_id, context_used_tokens, context_window_tokens,
                context_chips_json, created_at, updated_at
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                custom_title = excluded.custom_title,
                engine = excluded.engine,
                model = excluded.model,
                effort = excluded.effort,
                host = excluded.host,
                cwd = excluded.cwd,
                state = excluded.state,
                pinned = excluded.pinned,
                hidden = excluded.hidden,
                hidden_at = excluded.hidden_at,
                source_path = COALESCE(excluded.source_path, sessions.source_path),
                workspace_id = excluded.workspace_id,
                runtime_mode = excluded.runtime_mode,
                external_session_id = COALESCE(excluded.external_session_id, sessions.external_session_id),
                context_used_tokens = excluded.context_used_tokens,
                context_window_tokens = excluded.context_window_tokens,
                context_chips_json = excluded.context_chips_json,
                updated_at = excluded.updated_at",
        )?;
        stmt.execute(params![
            session.id.as_str(),
            raw_title,
            eff_custom_title,
            session.engine.as_str(),
            session.model,
            session.effort.map(ThinkingEffort::as_str),
            session.host.as_str(),
            session.cwd,
            session_state_to_str(session.state),
            eff_pinned,
            eff_hidden,
            eff_hidden_at,
            session.source_path,
            eff_workspace_id,
            runtime_mode,
            session.external_session_id,
            i64::try_from(session.context_used_tokens).unwrap_or(i64::MAX),
            i64::try_from(session.context_window_tokens).unwrap_or(i64::MAX),
            chips_json,
            created_at,
            session.updated_at_ms,
        ])?;
    }
    tx.commit()?;
    Ok(())
}

fn serialize_session_events(events: &[SessionEvent]) -> StoreResult<Vec<SerializedSessionEvent>> {
    let mut serialized = Vec::with_capacity(events.len());
    for ev in events {
        serialized.push((
            ev.session_id.as_str().to_owned(),
            i64::try_from(ev.seq).unwrap_or(i64::MAX),
            ev.timestamp_ms,
            serde_json::to_string(&ev.kind)?,
        ));
    }
    Ok(serialized)
}

fn exec_append_session_events(
    conn: &mut Connection,
    serialized: Vec<SerializedSessionEvent>,
    ignore_missing_session: bool,
) -> StoreResult<()> {
    let tx = conn.savepoint()?;
    {
        let sql = if ignore_missing_session {
            "INSERT INTO session_events (session_id, seq, timestamp_ms, kind_json)
             SELECT ?1, ?2, ?3, ?4
             WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?1)
             ON CONFLICT(session_id, seq) DO UPDATE SET
                timestamp_ms = excluded.timestamp_ms,
                kind_json = excluded.kind_json"
        } else {
            "INSERT INTO session_events (session_id, seq, timestamp_ms, kind_json)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(session_id, seq) DO UPDATE SET
                timestamp_ms = excluded.timestamp_ms,
                kind_json = excluded.kind_json"
        };
        let mut stmt = tx.prepare_cached(sql)?;
        for (session_id, seq, timestamp_ms, kind_json) in serialized {
            stmt.execute(params![session_id, seq, timestamp_ms, kind_json])?;
        }
    }
    tx.commit()?;
    Ok(())
}

fn session_state_to_str(state: SessionState) -> &'static str {
    match state {
        SessionState::Idle => "idle",
        SessionState::Running => "running",
        SessionState::Error => "error",
        SessionState::Detached => "detached",
    }
}

fn session_state_from_str(s: &str) -> SessionState {
    match s {
        "running" => SessionState::Running,
        "error" => SessionState::Error,
        "detached" => SessionState::Detached,
        _ => SessionState::Idle,
    }
}

fn raw_session_row(r: &rusqlite::Row<'_>) -> StoreResult<SessionSummary> {
    let id: String = r.get(0)?;
    let raw_title: String = r.get(1)?;
    let raw_custom_title: Option<String> = r.get(2)?;
    let engine_str: String = r.get(3)?;
    let model: Option<String> = r.get(4)?;
    let effort_str: Option<String> = r.get(5)?;
    let host: String = r.get(6)?;
    let cwd: String = r.get(7)?;
    let state_str: String = r.get(8)?;
    let pinned: i64 = r.get(9)?;
    let hidden_int: i64 = r.get(10)?;
    let hidden_at: Option<i64> = r.get(11)?;
    let source_path: Option<String> = r.get(12)?;
    let workspace_id: Option<String> = r.get(13)?;
    let runtime_mode_str: String = r.get(14)?;
    let external_session_id: Option<String> = r.get(15)?;
    let context_used_tokens: i64 = r.get(16)?;
    let context_window_tokens: i64 = r.get(17)?;
    let chips_json: String = r.get(18)?;
    let updated_at: i64 = r.get(19)?;

    let engine = EngineKind::from_str(&engine_str).map_err(|e| StoreError::InvalidData {
        field: "sessions.engine",
        detail: e.to_string(),
    })?;

    let effort = effort_str
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|raw| match ThinkingEffort::from_str(raw) {
            Ok(eff) => Some(eff),
            Err(err) => {
                tracing::warn!(
                    session_id = %id,
                    effort = %raw,
                    error = %err,
                    "ignoring unrecognized persisted session effort"
                );
                None
            }
        });

    let custom_title = normalize_opt_text(raw_custom_title.as_deref());
    let title = custom_title.clone().unwrap_or_else(|| raw_title.clone());
    let hidden = hidden_int != 0;
    let runtime_mode = Some(SessionRuntimeMode::from_str(&runtime_mode_str).unwrap_or_default());
    let context_chips: Vec<ContextChip> = match serde_json::from_str(&chips_json) {
        Ok(chips) => chips,
        Err(err) => {
            tracing::warn!(
                session_id = %id,
                error = %err,
                "ignoring malformed persisted session context_chips_json"
            );
            Vec::new()
        }
    };

    Ok(SessionSummary {
        id: SessionId::new(id),
        title,
        original_title: Some(raw_title),
        custom_title,
        engine,
        model,
        effort,
        host: HostId::new(host),
        cwd,
        state: session_state_from_str(&state_str),
        pinned: pinned != 0,
        hidden,
        hidden_at_ms: if hidden { hidden_at } else { None },
        workspace_id: workspace_id.map(WorkspaceId::new),
        source_path,
        runtime_mode,
        pty_terminal_id: None,
        pid: None,
        last_activity_at_ms: None,
        context_used_tokens: context_used_tokens.max(0) as u64,
        context_window_tokens: context_window_tokens.max(0) as u64,
        external_session_id,
        updated_at_ms: updated_at,
        context_chips,
    })
}
