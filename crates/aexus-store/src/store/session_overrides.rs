use std::str::FromStr;

use aexus_contract::{EngineKind, HostId, SessionId, SessionOverrideRecord, WorkspaceId};
use rusqlite::{Connection, OptionalExtension, params};

use crate::error::StoreResult;
use crate::schema::{canonical_ext_session_id, parse_ext_session_id};

use super::sessions::normalize_opt_text;
use super::{AexusStore, bool_to_int, now_ms};

const OVERRIDE_SELECT_COLUMNS: &str = "session_id, engine, host, external_session_id, custom_title,
    pinned, hidden, hidden_at, workspace_id, group_id, sort_order, updated_at";

#[derive(Default)]
struct ExistingSessionSeed {
    external_session_id: Option<String>,
    custom_title: Option<String>,
    pinned: i64,
    hidden: i64,
    hidden_at: Option<i64>,
    workspace_id: Option<String>,
    group_id: Option<String>,
    sort_order: Option<i64>,
}

impl AexusStore {
    pub fn list_session_overrides(&self) -> StoreResult<Vec<SessionOverrideRecord>> {
        self.read(|conn| {
            let sql = format!(
                "SELECT {OVERRIDE_SELECT_COLUMNS} FROM session_overrides ORDER BY updated_at DESC, session_id ASC"
            );
            let mut stmt = conn.prepare_cached(&sql)?;
            let rows = stmt.query_map([], row_to_session_override)?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item?);
            }
            Ok(out)
        })
    }

    pub fn get_session_override(
        &self,
        id: &SessionId,
    ) -> StoreResult<Option<SessionOverrideRecord>> {
        let id = id.as_str().to_owned();
        self.read(move |conn| {
            let sql = format!(
                "SELECT {OVERRIDE_SELECT_COLUMNS} FROM session_overrides WHERE session_id = ?1"
            );
            let mut stmt = conn.prepare_cached(&sql)?;
            let row = stmt
                .query_row(params![id], row_to_session_override)
                .optional()?;
            Ok(row)
        })
    }

    pub fn upsert_session_override(&self, rec: &SessionOverrideRecord) -> StoreResult<()> {
        let rec = rec.clone();
        let now = now_ms();
        self.write(move |conn| {
            let tx = conn.savepoint()?;
            let custom_title = normalize_opt_text(rec.custom_title.as_deref());
            let hidden_at = if rec.hidden {
                rec.hidden_at_ms.or(Some(now))
            } else {
                None
            };
            let updated_at = if rec.updated_at_ms > 0 {
                rec.updated_at_ms
            } else {
                now
            };
            let ws_id = rec.workspace_id.as_ref().map(WorkspaceId::as_str);
            let ext_id = normalize_opt_text(rec.external_session_id.as_deref()).or_else(|| {
                parse_ext_session_id(rec.session_id.as_str()).map(|(_, _, ext)| ext)
            });

            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO session_overrides (
                        session_id, engine, host, external_session_id, custom_title,
                        pinned, hidden, hidden_at, workspace_id, group_id, sort_order, updated_at
                     )
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                     ON CONFLICT(session_id) DO UPDATE SET
                        engine = excluded.engine,
                        host = excluded.host,
                        external_session_id = excluded.external_session_id,
                        custom_title = excluded.custom_title,
                        pinned = excluded.pinned,
                        hidden = excluded.hidden,
                        hidden_at = excluded.hidden_at,
                        workspace_id = excluded.workspace_id,
                        group_id = excluded.group_id,
                        sort_order = excluded.sort_order,
                        updated_at = excluded.updated_at",
                )?;
                stmt.execute(params![
                    rec.session_id.as_str(),
                    rec.engine.as_str(),
                    rec.host.as_str(),
                    &ext_id,
                    &custom_title,
                    bool_to_int(rec.pinned),
                    bool_to_int(rec.hidden),
                    hidden_at,
                    ws_id,
                    &rec.group_id,
                    rec.sort_order,
                    updated_at,
                ])?;
            }
            {
                let mut stmt = tx.prepare_cached(
                    "UPDATE sessions
                     SET custom_title = ?2, pinned = ?3, hidden = ?4, hidden_at = ?5, workspace_id = ?6
                     WHERE id = ?1",
                )?;
                stmt.execute(params![
                    rec.session_id.as_str(),
                    &custom_title,
                    bool_to_int(rec.pinned),
                    bool_to_int(rec.hidden),
                    hidden_at,
                    ws_id,
                ])?;
            }
            if let Some(ref ext) = ext_id {
                let mut stmt = tx.prepare_cached(
                    "UPDATE sessions
                     SET custom_title = ?1, pinned = ?2, hidden = ?3, hidden_at = ?4, workspace_id = ?5
                     WHERE engine = ?6 AND host = ?7 AND external_session_id = ?8",
                )?;
                stmt.execute(params![
                    &custom_title,
                    bool_to_int(rec.pinned),
                    bool_to_int(rec.hidden),
                    hidden_at,
                    ws_id,
                    rec.engine.as_str(),
                    rec.host.as_str(),
                    ext,
                ])?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    pub fn delete_session_override(&self, id: &SessionId) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        self.write(move |conn| {
            let mut stmt =
                conn.prepare_cached("DELETE FROM session_overrides WHERE session_id = ?1")?;
            let changed = stmt.execute(params![id])?;
            Ok(changed > 0)
        })
    }

    /// Sets or resets (`None` / whitespace-only) a session's user-defined custom title.
    pub fn set_session_custom_title(
        &self,
        id: &SessionId,
        engine: EngineKind,
        host: &HostId,
        external_session_id: Option<&str>,
        custom_title: Option<String>,
    ) -> StoreResult<()> {
        let sid = id.as_str().to_owned();
        let engine_str = engine.as_str().to_owned();
        let host_str = host.as_str().to_owned();
        let ext_id = normalize_opt_text(external_session_id);
        let custom_title = normalize_opt_text(custom_title.as_deref());
        let now = now_ms();

        self.write(move |conn| {
            let tx = conn.savepoint()?;
            let seed = load_existing_session_seed(&tx, &sid)?;
            let insert_ext = ext_id.clone().or(seed.external_session_id);

            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO session_overrides (
                        session_id, engine, host, external_session_id, custom_title,
                        pinned, hidden, hidden_at, workspace_id, group_id, sort_order, updated_at
                     )
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                     ON CONFLICT(session_id) DO UPDATE SET
                        custom_title = excluded.custom_title,
                        external_session_id = COALESCE(?13, session_overrides.external_session_id, excluded.external_session_id),
                        updated_at = excluded.updated_at",
                )?;
                stmt.execute(params![
                    &sid,
                    &engine_str,
                    &host_str,
                    &insert_ext,
                    &custom_title,
                    seed.pinned,
                    seed.hidden,
                    seed.hidden_at,
                    &seed.workspace_id,
                    &seed.group_id,
                    seed.sort_order,
                    now,
                    &ext_id,
                ])?;
            }
            {
                let mut stmt =
                    tx.prepare_cached("UPDATE sessions SET custom_title = ?2 WHERE id = ?1")?;
                stmt.execute(params![&sid, &custom_title])?;
            }
            if let Some(ref ext) = insert_ext {
                let mut stmt = tx.prepare_cached(
                    "UPDATE sessions SET custom_title = ?1
                     WHERE engine = ?2 AND host = ?3 AND external_session_id = ?4",
                )?;
                stmt.execute(params![&custom_title, &engine_str, &host_str, ext])?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    /// Soft-hides or restores a single session cleanly without touching native engine disk files.
    pub fn set_session_hidden(
        &self,
        id: &SessionId,
        engine: EngineKind,
        host: &HostId,
        external_session_id: Option<&str>,
        workspace_id: Option<&WorkspaceId>,
        hidden: bool,
    ) -> StoreResult<()> {
        let sid = id.as_str().to_owned();
        let engine_str = engine.as_str().to_owned();
        let host_str = host.as_str().to_owned();
        let ext_id = normalize_opt_text(external_session_id);
        let ws_id = workspace_id.map(|w| w.as_str().to_owned());
        let now = now_ms();
        let hidden_int = bool_to_int(hidden);
        let hidden_at = if hidden { Some(now) } else { None };

        self.write(move |conn| {
            let tx = conn.savepoint()?;
            let seed = load_existing_session_seed(&tx, &sid)?;
            let insert_ext = ext_id.clone().or(seed.external_session_id);
            let insert_ws = ws_id.clone().or(seed.workspace_id);

            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO session_overrides (
                        session_id, engine, host, external_session_id, custom_title,
                        pinned, hidden, hidden_at, workspace_id, group_id, sort_order, updated_at
                     )
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                     ON CONFLICT(session_id) DO UPDATE SET
                        hidden = excluded.hidden,
                        hidden_at = excluded.hidden_at,
                        external_session_id = COALESCE(?13, session_overrides.external_session_id, excluded.external_session_id),
                        workspace_id = COALESCE(?14, session_overrides.workspace_id),
                        updated_at = excluded.updated_at",
                )?;
                stmt.execute(params![
                    &sid,
                    &engine_str,
                    &host_str,
                    &insert_ext,
                    &seed.custom_title,
                    seed.pinned,
                    hidden_int,
                    hidden_at,
                    &insert_ws,
                    &seed.group_id,
                    seed.sort_order,
                    now,
                    &ext_id,
                    &ws_id,
                ])?;
            }
            {
                let mut stmt = tx.prepare_cached(
                    "UPDATE sessions
                     SET hidden = ?2, hidden_at = ?3, workspace_id = COALESCE(?4, workspace_id)
                     WHERE id = ?1",
                )?;
                stmt.execute(params![&sid, hidden_int, hidden_at, &ws_id])?;
            }
            if let Some(ref ext) = insert_ext {
                let mut stmt = tx.prepare_cached(
                    "UPDATE sessions
                     SET hidden = ?1, hidden_at = ?2, workspace_id = COALESCE(?3, workspace_id)
                     WHERE engine = ?4 AND host = ?5 AND external_session_id = ?6",
                )?;
                stmt.execute(params![
                    hidden_int,
                    hidden_at,
                    &ws_id,
                    &engine_str,
                    &host_str,
                    ext,
                ])?;
            }
            if !hidden {
                let mut del_tomb = tx.prepare_cached(
                    "DELETE FROM deleted_session_tombstones WHERE session_id = ?1",
                )?;
                del_tomb.execute(params![&sid])?;
                if let Some(ref ext) = insert_ext {
                    let ext_sid = canonical_ext_session_id(&engine_str, &host_str, ext);
                    if ext_sid != sid {
                        del_tomb.execute(params![&ext_sid])?;
                    }
                }
            }
            tx.commit()?;
            Ok(())
        })
    }

    /// Restores all soft-hidden sessions (globally or within a specific workspace),
    /// returning the sorted list of restored `SessionId`s.
    pub fn restore_all_hidden_sessions(
        &self,
        workspace_id: Option<&WorkspaceId>,
    ) -> StoreResult<Vec<SessionId>> {
        let ws_filter = workspace_id.map(|w| w.as_str().to_owned());
        let now = now_ms();

        self.write(move |conn| {
            let tx = conn.savepoint()?;
            let restored_ids: Vec<String> = match &ws_filter {
                Some(ws_id) => {
                    let mut stmt = tx.prepare_cached(
                        "SELECT session_id FROM session_overrides WHERE hidden != 0 AND workspace_id = ?1
                         UNION
                         SELECT id FROM sessions WHERE hidden != 0 AND workspace_id = ?1
                         ORDER BY 1 ASC",
                    )?;
                    let rows = stmt.query_map(params![ws_id], |r| r.get::<_, String>(0))?;
                    let mut out = Vec::new();
                    for row in rows {
                        out.push(row?);
                    }
                    out
                }
                None => {
                    let mut stmt = tx.prepare_cached(
                        "SELECT session_id FROM session_overrides WHERE hidden != 0
                         UNION
                         SELECT id FROM sessions WHERE hidden != 0
                         ORDER BY 1 ASC",
                    )?;
                    let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                    let mut out = Vec::new();
                    for row in rows {
                        out.push(row?);
                    }
                    out
                }
            };

            if !restored_ids.is_empty() {
                match &ws_filter {
                    Some(_) => {
                        let mut ov_stmt = tx.prepare_cached(
                            "UPDATE session_overrides SET hidden = 0, hidden_at = NULL, updated_at = ?2
                             WHERE session_id = ?1",
                        )?;
                        let mut sess_stmt = tx.prepare_cached(
                            "UPDATE sessions SET hidden = 0, hidden_at = NULL WHERE id = ?1",
                        )?;
                        for sid in &restored_ids {
                            ov_stmt.execute(params![sid, now])?;
                            sess_stmt.execute(params![sid])?;
                        }
                    }
                    None => {
                        tx.execute(
                            "UPDATE session_overrides SET hidden = 0, hidden_at = NULL, updated_at = ?1
                             WHERE hidden != 0",
                            params![now],
                        )?;
                        tx.execute(
                            "UPDATE sessions SET hidden = 0, hidden_at = NULL WHERE hidden != 0",
                            [],
                        )?;
                    }
                }

                {
                    let mut del_tomb = tx.prepare_cached(
                        "DELETE FROM deleted_session_tombstones WHERE session_id = ?1",
                    )?;
                    let mut ext_lookup_stmt = tx.prepare_cached(
                        "SELECT engine, host, external_session_id FROM session_overrides
                         WHERE session_id = ?1 AND external_session_id IS NOT NULL
                         UNION ALL
                         SELECT engine, host, external_session_id FROM sessions
                         WHERE id = ?1 AND external_session_id IS NOT NULL
                         LIMIT 1",
                    )?;
                    for sid in &restored_ids {
                        del_tomb.execute(params![sid])?;
                        if let Some((eng, host, ext)) = parse_ext_session_id(sid) {
                            let canonical = canonical_ext_session_id(eng.as_str(), &host, &ext);
                            if &canonical != sid {
                                del_tomb.execute(params![&canonical])?;
                            }
                        } else if let Some((eng_str, host_str, ext_id)) = ext_lookup_stmt
                            .query_row(params![sid], |r| {
                                Ok((
                                    r.get::<_, String>(0)?,
                                    r.get::<_, String>(1)?,
                                    r.get::<_, String>(2)?,
                                ))
                            })
                            .optional()?
                            && let Some(clean_ext) = normalize_opt_text(Some(&ext_id))
                        {
                            let canonical =
                                canonical_ext_session_id(&eng_str, &host_str, &clean_ext);
                            if &canonical != sid {
                                del_tomb.execute(params![&canonical])?;
                            }
                        }
                    }
                }
            }

            tx.commit()?;
            Ok(restored_ids.into_iter().map(SessionId::new).collect())
        })
    }

    /// Assigns (or unassigns when `None`) a session to a workspace folder and optional ADE group.
    pub fn assign_session_workspace(
        &self,
        id: &SessionId,
        engine: EngineKind,
        host: &HostId,
        workspace_id: Option<&WorkspaceId>,
        group_id: Option<&str>,
    ) -> StoreResult<()> {
        let sid = id.as_str().to_owned();
        let engine_str = engine.as_str().to_owned();
        let host_str = host.as_str().to_owned();
        let ws_id = workspace_id.map(|w| w.as_str().to_owned());
        let group_id = normalize_opt_text(group_id);
        let now = now_ms();

        self.write(move |conn| {
            let tx = conn.savepoint()?;
            let seed = load_existing_session_seed(&tx, &sid)?;

            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO session_overrides (
                        session_id, engine, host, external_session_id, custom_title,
                        pinned, hidden, hidden_at, workspace_id, group_id, sort_order, updated_at
                     )
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                     ON CONFLICT(session_id) DO UPDATE SET
                        workspace_id = excluded.workspace_id,
                        group_id = excluded.group_id,
                        external_session_id = COALESCE(session_overrides.external_session_id, excluded.external_session_id),
                        updated_at = excluded.updated_at",
                )?;
                stmt.execute(params![
                    &sid,
                    &engine_str,
                    &host_str,
                    &seed.external_session_id,
                    &seed.custom_title,
                    seed.pinned,
                    seed.hidden,
                    seed.hidden_at,
                    &ws_id,
                    &group_id,
                    seed.sort_order,
                    now,
                ])?;
            }
            {
                let mut stmt =
                    tx.prepare_cached("UPDATE sessions SET workspace_id = ?2 WHERE id = ?1")?;
                stmt.execute(params![&sid, &ws_id])?;
            }
            if let Some(ref ext) = seed.external_session_id {
                let mut stmt = tx.prepare_cached(
                    "UPDATE sessions SET workspace_id = ?1
                     WHERE engine = ?2 AND host = ?3 AND external_session_id = ?4",
                )?;
                stmt.execute(params![&ws_id, &engine_str, &host_str, ext])?;
            }
            tx.commit()?;
            Ok(())
        })
    }

    /// Pins or unpins a session across both `session_overrides` and `sessions`.
    pub fn set_session_pinned(
        &self,
        id: &SessionId,
        engine: EngineKind,
        host: &HostId,
        pinned: bool,
    ) -> StoreResult<()> {
        let sid = id.as_str().to_owned();
        let engine_str = engine.as_str().to_owned();
        let host_str = host.as_str().to_owned();
        let pinned_int = bool_to_int(pinned);
        let now = now_ms();

        self.write(move |conn| {
            let tx = conn.savepoint()?;
            let seed = load_existing_session_seed(&tx, &sid)?;

            {
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO session_overrides (
                        session_id, engine, host, external_session_id, custom_title,
                        pinned, hidden, hidden_at, workspace_id, group_id, sort_order, updated_at
                     )
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                     ON CONFLICT(session_id) DO UPDATE SET
                        pinned = excluded.pinned,
                        external_session_id = COALESCE(session_overrides.external_session_id, excluded.external_session_id),
                        updated_at = excluded.updated_at",
                )?;
                stmt.execute(params![
                    &sid,
                    &engine_str,
                    &host_str,
                    &seed.external_session_id,
                    &seed.custom_title,
                    pinned_int,
                    seed.hidden,
                    seed.hidden_at,
                    &seed.workspace_id,
                    &seed.group_id,
                    seed.sort_order,
                    now,
                ])?;
            }
            {
                let mut stmt = tx.prepare_cached("UPDATE sessions SET pinned = ?2 WHERE id = ?1")?;
                stmt.execute(params![&sid, pinned_int])?;
            }
            if let Some(ref ext) = seed.external_session_id {
                let mut stmt = tx.prepare_cached(
                    "UPDATE sessions SET pinned = ?1
                     WHERE engine = ?2 AND host = ?3 AND external_session_id = ?4",
                )?;
                stmt.execute(params![pinned_int, &engine_str, &host_str, ext])?;
            }
            tx.commit()?;
            Ok(())
        })
    }
}

fn load_existing_session_seed(conn: &Connection, sid: &str) -> StoreResult<ExistingSessionSeed> {
    let ov_row = conn
        .query_row(
            "SELECT external_session_id, custom_title, pinned, hidden, hidden_at, workspace_id, group_id, sort_order
             FROM session_overrides WHERE session_id = ?1",
            params![sid],
            |r| {
                Ok(ExistingSessionSeed {
                    external_session_id: r.get(0)?,
                    custom_title: r.get(1)?,
                    pinned: r.get(2)?,
                    hidden: r.get(3)?,
                    hidden_at: r.get(4)?,
                    workspace_id: r.get(5)?,
                    group_id: r.get(6)?,
                    sort_order: r.get(7)?,
                })
            },
        )
        .optional()?;

    let sess_row = conn
        .query_row(
            "SELECT external_session_id, custom_title, pinned, hidden, hidden_at, workspace_id
             FROM sessions WHERE id = ?1",
            params![sid],
            |r| {
                Ok(ExistingSessionSeed {
                    external_session_id: r.get(0)?,
                    custom_title: r.get(1)?,
                    pinned: r.get(2)?,
                    hidden: r.get(3)?,
                    hidden_at: r.get(4)?,
                    workspace_id: r.get(5)?,
                    group_id: None,
                    sort_order: None,
                })
            },
        )
        .optional()?;

    let inferred_ext = parse_ext_session_id(sid).map(|(_, _, ext)| ext);

    let mut seed = match (ov_row, sess_row) {
        (Some(mut ov), Some(sess)) => {
            if ov.external_session_id.is_none() {
                ov.external_session_id = sess.external_session_id;
            }
            if ov.workspace_id.is_none() {
                ov.workspace_id = sess.workspace_id;
            }
            ov
        }
        (Some(ov), None) => ov,
        (None, Some(sess)) => sess,
        (None, None) => ExistingSessionSeed::default(),
    };

    seed.external_session_id =
        normalize_opt_text(seed.external_session_id.as_deref()).or(inferred_ext);
    seed.custom_title = normalize_opt_text(seed.custom_title.as_deref());
    Ok(seed)
}

fn row_to_session_override(r: &rusqlite::Row<'_>) -> rusqlite::Result<SessionOverrideRecord> {
    let session_id: String = r.get(0)?;
    let engine_str: String = r.get(1)?;
    let host: String = r.get(2)?;
    let external_session_id: Option<String> = r.get(3)?;
    let custom_title: Option<String> = r.get(4)?;
    let pinned: i64 = r.get(5)?;
    let hidden: i64 = r.get(6)?;
    let hidden_at_ms: Option<i64> = r.get(7)?;
    let workspace_id: Option<String> = r.get(8)?;
    let group_id: Option<String> = r.get(9)?;
    let sort_order: Option<i64> = r.get(10)?;
    let updated_at_ms: i64 = r.get(11)?;

    let engine = EngineKind::from_str(&engine_str).unwrap_or(EngineKind::Claude);
    let is_hidden = hidden != 0;

    Ok(SessionOverrideRecord {
        session_id: SessionId::new(session_id),
        engine,
        host: HostId::new(host),
        external_session_id,
        custom_title: normalize_opt_text(custom_title.as_deref()),
        pinned: pinned != 0,
        hidden: is_hidden,
        hidden_at_ms: if is_hidden { hidden_at_ms } else { None },
        workspace_id: workspace_id.map(WorkspaceId::new),
        group_id,
        sort_order,
        updated_at_ms,
    })
}
