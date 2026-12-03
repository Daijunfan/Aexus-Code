use std::collections::HashSet;
use std::str::FromStr;

use aexus_contract::{AdeSessionGroup, EngineKind, HostId, SessionId, WorkspaceId};
use rusqlite::{Connection, OptionalExtension, params};

use crate::error::StoreResult;
use crate::models::DeletedSessionTombstone;
use crate::schema::{canonical_ext_session_id, parse_ext_session_id};

use super::sessions::normalize_opt_text;
use super::{AexusStore, bool_to_int, now_ms};

impl AexusStore {
    // -------------------------------------------------------------------------
    // Deleted Session Tombstones & Hard Delete
    // -------------------------------------------------------------------------

    pub fn add_deleted_tombstone(
        &self,
        id: &SessionId,
        engine: EngineKind,
        host: &HostId,
        source_path: Option<&str>,
    ) -> StoreResult<()> {
        let sid = id.as_str().to_owned();
        let engine_str = engine.as_str().to_owned();
        let host_str = host.as_str().to_owned();
        let source_path = normalize_opt_text(source_path);
        let now = now_ms();

        self.write(move |conn| {
            exec_upsert_tombstone(conn, &sid, &engine_str, &host_str, source_path.as_deref(), now)
        })
    }

    pub fn is_session_tombstoned(&self, id: &SessionId) -> StoreResult<bool> {
        let sid = id.as_str().to_owned();
        let alt_sid = parse_ext_session_id(&sid)
            .map(|(eng, host, ext)| canonical_ext_session_id(eng.as_str(), &host, &ext))
            .filter(|alt| alt != &sid);
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT 1 FROM deleted_session_tombstones WHERE session_id = ?1",
            )?;
            if stmt.query_row(params![&sid], |_| Ok(())).optional()?.is_some() {
                return Ok(true);
            }
            if let Some(ref alt) = alt_sid
                && stmt.query_row(params![alt], |_| Ok(())).optional()?.is_some()
            {
                return Ok(true);
            }
            Ok(false)
        })
    }

    pub fn list_deleted_tombstones(&self) -> StoreResult<Vec<DeletedSessionTombstone>> {
        self.read(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT session_id, engine, host, source_path, deleted_at
                 FROM deleted_session_tombstones
                 ORDER BY deleted_at DESC, session_id ASC",
            )?;
            let rows = stmt.query_map([], row_to_deleted_tombstone)?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item?);
            }
            Ok(out)
        })
    }

    pub fn remove_deleted_tombstone(&self, id: &SessionId) -> StoreResult<bool> {
        let sid = id.as_str().to_owned();
        let alt_sid = parse_ext_session_id(&sid)
            .map(|(eng, host, ext)| canonical_ext_session_id(eng.as_str(), &host, &ext))
            .filter(|alt| alt != &sid);
        self.write(move |conn| {
            let tx = conn.savepoint()?;
            let mut stmt = tx.prepare_cached(
                "DELETE FROM deleted_session_tombstones WHERE session_id = ?1",
            )?;
            let mut changed = stmt.execute(params![&sid])?;
            if let Some(ref alt) = alt_sid {
                changed += stmt.execute(params![alt])?;
            }
            drop(stmt);
            tx.commit()?;
            Ok(changed > 0)
        })
    }

    /// Atomically removes a session (and any bound `ext:<engine>:<id>` / UUID sibling)
    /// from `sessions`, `session_events`, and `session_overrides`, and writes persistent
    /// tombstones to `deleted_session_tombstones` so cold-start rescans never resurrect it.
    pub fn hard_delete_session(
        &self,
        id: &SessionId,
        engine: EngineKind,
        host: &HostId,
        source_path: Option<&str>,
    ) -> StoreResult<()> {
        let sid = id.as_str().to_owned();
        let engine_str = engine.as_str().to_owned();
        let host_str = host.as_str().to_owned();
        let source_path = normalize_opt_text(source_path);
        let now = now_ms();

        self.write(move |conn| {
            let tx = conn.savepoint()?;
            let sess_meta: Option<(String, String, Option<String>, Option<String>)> = tx
                .query_row(
                    "SELECT engine, host, external_session_id, source_path FROM sessions WHERE id = ?1",
                    params![&sid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            let ov_meta: Option<(String, String, Option<String>)> = tx
                .query_row(
                    "SELECT engine, host, external_session_id FROM session_overrides WHERE session_id = ?1",
                    params![&sid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            let parsed_ext = parse_ext_session_id(&sid);

            let (eff_engine, eff_host) = if let Some((ref db_eng, ref db_host, _, _)) = sess_meta {
                (db_eng.clone(), db_host.clone())
            } else if let Some((ref ov_eng, ref ov_host, _)) = ov_meta {
                (ov_eng.clone(), ov_host.clone())
            } else if let Some((p_eng, ref p_host, _)) = parsed_ext {
                let resolved_host = if host_str != "local" {
                    host_str.clone()
                } else {
                    p_host.clone()
                };
                (p_eng.as_str().to_owned(), resolved_host)
            } else {
                (engine_str, host_str)
            };

            let resolved_ext_id = sess_meta
                .as_ref()
                .and_then(|m| normalize_opt_text(m.2.as_deref()))
                .or_else(|| ov_meta.as_ref().and_then(|m| normalize_opt_text(m.2.as_deref())))
                .or_else(|| parsed_ext.map(|(_, _, ext)| ext));

            let mut resolved_source_path = source_path.or_else(|| {
                sess_meta
                    .as_ref()
                    .and_then(|m| normalize_opt_text(m.3.as_deref()))
            });

            let mut ids_to_purge: Vec<String> = vec![sid.clone()];
            let mut seen_ids: HashSet<String> = HashSet::from([sid.clone()]);

            let canonical_ext_sid = resolved_ext_id
                .as_deref()
                .map(|ext| canonical_ext_session_id(&eff_engine, &eff_host, ext));

            if let Some(ref ext_sid) = canonical_ext_sid
                && seen_ids.insert(ext_sid.clone())
            {
                ids_to_purge.push(ext_sid.clone());
            }

            if let Some(ref ext_id) = resolved_ext_id {
                {
                    let mut stmt = tx.prepare_cached(
                        "SELECT id, source_path FROM sessions
                         WHERE engine = ?1 AND host = ?2 AND external_session_id = ?3",
                    )?;
                    let rows = stmt.query_map(params![&eff_engine, &eff_host, ext_id], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
                    })?;
                    for row in rows {
                        let (sib_id, sib_path) = row?;
                        if resolved_source_path.is_none() {
                            resolved_source_path = normalize_opt_text(sib_path.as_deref());
                        }
                        if seen_ids.insert(sib_id.clone()) {
                            ids_to_purge.push(sib_id);
                        }
                    }
                }
                {
                    let mut stmt = tx.prepare_cached(
                        "SELECT session_id FROM session_overrides
                         WHERE engine = ?1 AND host = ?2 AND external_session_id = ?3",
                    )?;
                    let rows = stmt.query_map(params![&eff_engine, &eff_host, ext_id], |r| {
                        r.get::<_, String>(0)
                    })?;
                    for row in rows {
                        let sib_id = row?;
                        if seen_ids.insert(sib_id.clone()) {
                            ids_to_purge.push(sib_id);
                        }
                    }
                }
            }

            {
                let mut del_events =
                    tx.prepare_cached("DELETE FROM session_events WHERE session_id = ?1")?;
                let mut del_sess = tx.prepare_cached("DELETE FROM sessions WHERE id = ?1")?;
                let mut del_ov =
                    tx.prepare_cached("DELETE FROM session_overrides WHERE session_id = ?1")?;
                for target_id in &ids_to_purge {
                    del_events.execute(params![target_id])?;
                    del_sess.execute(params![target_id])?;
                    del_ov.execute(params![target_id])?;
                }
            }

            exec_upsert_tombstone(
                &tx,
                &sid,
                &eff_engine,
                &eff_host,
                resolved_source_path.as_deref(),
                now,
            )?;
            if let Some(ref ext_sid) = canonical_ext_sid
                && ext_sid != &sid
            {
                exec_upsert_tombstone(
                    &tx,
                    ext_sid,
                    &eff_engine,
                    &eff_host,
                    resolved_source_path.as_deref(),
                    now,
                )?;
            }

            tx.commit()?;
            Ok(())
        })
    }

    // -------------------------------------------------------------------------
    // Workspace Session Groups CRUD (`workspace_session_groups`)
    // -------------------------------------------------------------------------

    pub fn list_workspace_session_groups(
        &self,
        workspace_id: Option<&WorkspaceId>,
    ) -> StoreResult<Vec<AdeSessionGroup>> {
        let ws_filter = workspace_id.map(|w| w.as_str().to_owned());
        self.read(move |conn| {
            let mut out = Vec::new();
            match ws_filter {
                Some(ws_id) => {
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, workspace_id, name, sort_order, collapsed, created_at, updated_at
                         FROM workspace_session_groups
                         WHERE workspace_id = ?1
                         ORDER BY sort_order ASC, created_at ASC",
                    )?;
                    let rows = stmt.query_map(params![ws_id], row_to_workspace_session_group)?;
                    for item in rows {
                        out.push(item?);
                    }
                }
                None => {
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, workspace_id, name, sort_order, collapsed, created_at, updated_at
                         FROM workspace_session_groups
                         ORDER BY workspace_id ASC, sort_order ASC, created_at ASC",
                    )?;
                    let rows = stmt.query_map([], row_to_workspace_session_group)?;
                    for item in rows {
                        out.push(item?);
                    }
                }
            }
            Ok(out)
        })
    }

    pub fn upsert_workspace_session_group(&self, group: &AdeSessionGroup) -> StoreResult<()> {
        let group = group.clone();
        let now = now_ms();
        self.write(move |conn| {
            let created_at = if group.created_at_ms > 0 {
                group.created_at_ms
            } else {
                now
            };
            let updated_at = if group.updated_at_ms > 0 {
                group.updated_at_ms
            } else {
                now
            };
            let mut stmt = conn.prepare_cached(
                "INSERT INTO workspace_session_groups
                    (id, workspace_id, name, sort_order, collapsed, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(id) DO UPDATE SET
                    workspace_id = excluded.workspace_id,
                    name = excluded.name,
                    sort_order = excluded.sort_order,
                    collapsed = excluded.collapsed,
                    updated_at = excluded.updated_at",
            )?;
            stmt.execute(params![
                group.id,
                group.workspace_id.as_str(),
                group.name,
                group.sort_order,
                bool_to_int(group.collapsed),
                created_at,
                updated_at,
            ])?;
            Ok(())
        })
    }

    pub fn delete_workspace_session_group(&self, group_id: &str) -> StoreResult<bool> {
        let group_id = group_id.to_owned();
        let now = now_ms();
        self.write(move |conn| {
            let tx = conn.savepoint()?;
            tx.execute(
                "UPDATE session_overrides SET group_id = NULL, updated_at = ?2 WHERE group_id = ?1",
                params![&group_id, now],
            )?;
            let changed = tx.execute(
                "DELETE FROM workspace_session_groups WHERE id = ?1",
                params![&group_id],
            )?;
            tx.commit()?;
            Ok(changed > 0)
        })
    }
}

fn exec_upsert_tombstone(
    conn: &Connection,
    sid: &str,
    engine: &str,
    host: &str,
    source_path: Option<&str>,
    now: i64,
) -> StoreResult<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO deleted_session_tombstones (session_id, engine, host, source_path, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(session_id) DO UPDATE SET
            engine = excluded.engine,
            host = excluded.host,
            source_path = COALESCE(excluded.source_path, deleted_session_tombstones.source_path),
            deleted_at = excluded.deleted_at",
    )?;
    stmt.execute(params![sid, engine, host, source_path, now])?;
    Ok(())
}

fn row_to_deleted_tombstone(r: &rusqlite::Row<'_>) -> rusqlite::Result<DeletedSessionTombstone> {
    let session_id: String = r.get(0)?;
    let engine_str: String = r.get(1)?;
    let host: String = r.get(2)?;
    let source_path: Option<String> = r.get(3)?;
    let deleted_at_ms: i64 = r.get(4)?;

    Ok(DeletedSessionTombstone {
        session_id: SessionId::new(session_id),
        engine: EngineKind::from_str(&engine_str).unwrap_or(EngineKind::Claude),
        host: HostId::new(host),
        source_path,
        deleted_at_ms,
    })
}

fn row_to_workspace_session_group(r: &rusqlite::Row<'_>) -> rusqlite::Result<AdeSessionGroup> {
    Ok(AdeSessionGroup {
        id: r.get(0)?,
        workspace_id: WorkspaceId::new(r.get::<_, String>(1)?),
        name: r.get(2)?,
        sort_order: r.get(3)?,
        collapsed: r.get::<_, i64>(4)? != 0,
        created_at_ms: r.get(5)?,
        updated_at_ms: r.get(6)?,
    })
}
