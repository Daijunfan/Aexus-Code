use std::collections::HashSet;

use aexus_contract::{HostId, WorkspaceId};
use rusqlite::{Connection, OptionalExtension, params};

use crate::error::{StoreError, StoreResult};
use crate::models::WorkspaceRecord;

use super::{AexusStore, bool_to_int, now_ms};

impl AexusStore {
    pub fn upsert_workspace(&self, ws: &WorkspaceRecord) -> StoreResult<()> {
        let ws = ws.clone();
        self.write(move |conn| exec_upsert_workspace(conn, &ws))
    }

    /// Enqueues a workspace upsert onto the serialized WAL writer without blocking.
    pub fn upsert_workspace_async(&self, ws: &WorkspaceRecord) -> StoreResult<()> {
        let ws = ws.clone();
        self.write_async(move |conn| exec_upsert_workspace(conn, &ws))
    }

    pub fn get_workspace(&self, id: &WorkspaceId) -> StoreResult<Option<WorkspaceRecord>> {
        let id = id.as_str().to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, name, host, path, sort_order, collapsed, created_at, updated_at
                 FROM workspaces WHERE id = ?1",
            )?;
            let row = stmt
                .query_row(params![id], row_to_workspace_record)
                .optional()?;
            Ok(row)
        })
    }

    pub fn list_workspaces(&self) -> StoreResult<Vec<WorkspaceRecord>> {
        self.list_workspace_records()
    }

    /// Lists all persisted workspaces with full `sort_order`, `collapsed`, and timestamp metadata.
    pub fn list_workspace_records(&self) -> StoreResult<Vec<WorkspaceRecord>> {
        self.read(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, name, host, path, sort_order, collapsed, created_at, updated_at
                 FROM workspaces ORDER BY sort_order ASC, created_at ASC",
            )?;
            let rows = stmt.query_map([], row_to_workspace_record)?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item?);
            }
            Ok(out)
        })
    }

    /// Renames a persisted workspace's display name. Returns `true` if a row was updated.
    pub fn rename_workspace(&self, id: &WorkspaceId, name: &str) -> StoreResult<bool> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(StoreError::InvalidData {
                field: "workspaces.name",
                detail: "workspace name must not be empty".to_owned(),
            });
        }
        let id = id.as_str().to_owned();
        let new_name = trimmed.to_owned();
        let now = now_ms();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "UPDATE workspaces SET name = ?2, updated_at = ?3 WHERE id = ?1",
            )?;
            let changed = stmt.execute(params![id, new_name, now])?;
            Ok(changed > 0)
        })
    }

    /// Transactionally updates `sort_order` for workspaces matching `ordered_ids`, keeping any
    /// remaining workspaces in their relative order afterwards. Returns the count of matched IDs.
    pub fn reorder_workspaces(&self, ordered_ids: &[WorkspaceId]) -> StoreResult<usize> {
        if ordered_ids.is_empty() {
            return Ok(0);
        }
        let requested: Vec<String> = ordered_ids.iter().map(|id| id.as_str().to_owned()).collect();
        let now = now_ms();
        self.write(move |conn| {
            let tx = conn.savepoint()?;
            let existing: Vec<String> = {
                let mut stmt = tx.prepare_cached(
                    "SELECT id FROM workspaces ORDER BY sort_order ASC, created_at ASC",
                )?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                let mut out = Vec::new();
                for row in rows {
                    out.push(row?);
                }
                out
            };

            let existing_set: HashSet<&str> = existing.iter().map(String::as_str).collect();
            let mut seen = HashSet::new();
            let mut final_order: Vec<String> = Vec::with_capacity(existing.len());
            let mut matched = 0usize;

            for id in &requested {
                if existing_set.contains(id.as_str()) && seen.insert(id.clone()) {
                    final_order.push(id.clone());
                    matched += 1;
                }
            }

            if matched == 0 {
                return Ok(0);
            }

            for id in &existing {
                if seen.insert(id.clone()) {
                    final_order.push(id.clone());
                }
            }

            {
                let mut stmt = tx.prepare_cached(
                    "UPDATE workspaces SET sort_order = ?2, updated_at = ?3 WHERE id = ?1",
                )?;
                for (idx, id) in final_order.iter().enumerate() {
                    stmt.execute(params![id, idx as i64, now])?;
                }
            }

            tx.commit()?;
            Ok(matched)
        })
    }

    pub fn set_workspace_collapsed(&self, id: &WorkspaceId, collapsed: bool) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        let now = now_ms();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached(
                "UPDATE workspaces SET collapsed = ?2, updated_at = ?3 WHERE id = ?1",
            )?;
            let changed = stmt.execute(params![id, bool_to_int(collapsed), now])?;
            Ok(changed > 0)
        })
    }

    pub fn delete_workspace(&self, id: &WorkspaceId) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        let now = now_ms();
        self.write(move |conn| exec_delete_workspace(conn, &id, now))
    }

    /// Enqueues a workspace deletion onto the serialized WAL writer without blocking.
    pub fn delete_workspace_async(&self, id: &WorkspaceId) -> StoreResult<()> {
        let id = id.as_str().to_owned();
        let now = now_ms();
        self.write_async(move |conn| {
            let _ = exec_delete_workspace(conn, &id, now)?;
            Ok(())
        })
    }
}

fn exec_delete_workspace(conn: &mut Connection, id: &str, now: i64) -> StoreResult<bool> {
    let tx = conn.savepoint()?;
    tx.execute(
        "UPDATE session_overrides SET workspace_id = NULL, group_id = NULL, updated_at = ?2 WHERE workspace_id = ?1",
        params![id, now],
    )?;
    tx.execute(
        "UPDATE sessions SET workspace_id = NULL WHERE workspace_id = ?1",
        params![id],
    )?;
    tx.execute(
        "DELETE FROM workspace_session_groups WHERE workspace_id = ?1",
        params![id],
    )?;
    let changed = tx.execute("DELETE FROM workspaces WHERE id = ?1", params![id])?;
    tx.commit()?;
    Ok(changed > 0)
}

fn row_to_workspace_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<WorkspaceRecord> {
    Ok(WorkspaceRecord {
        id: WorkspaceId::new(r.get::<_, String>(0)?),
        name: r.get(1)?,
        host: HostId::new(r.get::<_, String>(2)?),
        path: r.get(3)?,
        sort_order: r.get(4)?,
        collapsed: r.get::<_, i64>(5)? != 0,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
    })
}

fn exec_upsert_workspace(conn: &Connection, ws: &WorkspaceRecord) -> StoreResult<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO workspaces (id, name, host, path, sort_order, collapsed, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            host = excluded.host,
            path = excluded.path,
            sort_order = excluded.sort_order,
            collapsed = excluded.collapsed,
            updated_at = excluded.updated_at",
    )?;
    stmt.execute(params![
        ws.id.as_str(),
        ws.name,
        ws.host.as_str(),
        ws.path,
        ws.sort_order,
        bool_to_int(ws.collapsed),
        ws.created_at,
        ws.updated_at,
    ])?;
    Ok(())
}
