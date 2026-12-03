use aexus_contract::{HunkId, ResourceId, ReviewNote, ReviewNoteId};
use chrono::{DateTime, TimeZone, Utc};
use rusqlite::{Connection, OptionalExtension, params};

use crate::error::{StoreError, StoreResult};
use crate::models::ReviewHunkState;

use super::{AexusStore, bool_to_int, now_ms};

impl AexusStore {
    pub fn set_review_hunk(
        &self,
        resource: &ResourceId,
        hunk_id: &HunkId,
        reviewed: bool,
    ) -> StoreResult<()> {
        let uri = resource.to_uri();
        let hunk_id = hunk_id.as_str().to_owned();
        let now = now_ms();
        self.write(move |conn| exec_set_review_hunk(conn, &uri, &hunk_id, reviewed, now))
    }

    /// Enqueues a review hunk status update onto the serialized WAL writer without blocking.
    pub fn set_review_hunk_async(
        &self,
        resource: &ResourceId,
        hunk_id: &HunkId,
        reviewed: bool,
    ) -> StoreResult<()> {
        let uri = resource.to_uri();
        let hunk_id = hunk_id.as_str().to_owned();
        let now = now_ms();
        self.write_async(move |conn| exec_set_review_hunk(conn, &uri, &hunk_id, reviewed, now))
    }

    pub fn list_review_hunks(&self, resource: &ResourceId) -> StoreResult<Vec<ReviewHunkState>> {
        let uri = resource.to_uri();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT resource_uri, hunk_id, reviewed, updated_at
                 FROM review_hunks WHERE resource_uri = ?1 ORDER BY hunk_id ASC",
            )?;
            let rows = stmt.query_map(params![uri], |r| {
                let res_uri: String = r.get(0)?;
                let hunk_id: String = r.get(1)?;
                let reviewed: i64 = r.get(2)?;
                let updated_at: i64 = r.get(3)?;
                Ok((res_uri, hunk_id, reviewed != 0, updated_at))
            })?;
            let mut out = Vec::new();
            for row in rows {
                let (res_uri, hunk_id, reviewed, updated_at_ms) = row?;
                let parsed_resource =
                    ResourceId::from_uri(&res_uri).map_err(|e| StoreError::InvalidData {
                        field: "review_hunks.resource_uri",
                        detail: e.to_string(),
                    })?;
                out.push(ReviewHunkState {
                    resource: parsed_resource,
                    hunk_id: HunkId::new(hunk_id),
                    reviewed,
                    updated_at_ms,
                });
            }
            Ok(out)
        })
    }

    pub fn clear_review_hunks(&self, resource: &ResourceId) -> StoreResult<usize> {
        let uri = resource.to_uri();
        self.write(move |conn| {
            let mut stmt =
                conn.prepare_cached("DELETE FROM review_hunks WHERE resource_uri = ?1")?;
            let removed = stmt.execute(params![uri])?;
            Ok(removed)
        })
    }

    pub fn upsert_review_note(&self, note: &ReviewNote) -> StoreResult<()> {
        let id = note.id.as_str().to_owned();
        let uri = note.resource.to_uri();
        let hunk_id = note.hunk_id.as_ref().map(|h| h.as_str().to_owned());
        let line = note.line as i64;
        let body = note.body.clone();
        let created_at = note.created_at.timestamp_millis();

        self.write(move |conn| {
            exec_upsert_review_note(conn, &id, &uri, hunk_id.as_deref(), line, &body, created_at)
        })
    }

    /// Enqueues a review note upsert onto the serialized WAL writer without blocking.
    pub fn upsert_review_note_async(&self, note: &ReviewNote) -> StoreResult<()> {
        let id = note.id.as_str().to_owned();
        let uri = note.resource.to_uri();
        let hunk_id = note.hunk_id.as_ref().map(|h| h.as_str().to_owned());
        let line = note.line as i64;
        let body = note.body.clone();
        let created_at = note.created_at.timestamp_millis();

        self.write_async(move |conn| {
            exec_upsert_review_note(conn, &id, &uri, hunk_id.as_deref(), line, &body, created_at)
        })
    }

    pub fn get_review_note(&self, id: &ReviewNoteId) -> StoreResult<Option<ReviewNote>> {
        let id = id.as_str().to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, resource_uri, hunk_id, line, body, created_at
                 FROM review_notes WHERE id = ?1",
            )?;
            let row = stmt
                .query_row(params![id], raw_review_note_row)
                .optional()?;
            match row {
                Some(raw) => Ok(Some(decode_review_note(raw)?)),
                None => Ok(None),
            }
        })
    }

    pub fn list_review_notes(&self, resource: Option<&ResourceId>) -> StoreResult<Vec<ReviewNote>> {
        let uri_filter = resource.map(ResourceId::to_uri);
        self.read(move |conn| {
            let mut out = Vec::new();
            match uri_filter {
                Some(uri) => {
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, resource_uri, hunk_id, line, body, created_at
                         FROM review_notes WHERE resource_uri = ?1
                         ORDER BY line ASC, created_at ASC",
                    )?;
                    let rows = stmt.query_map(params![uri], raw_review_note_row)?;
                    for item in rows {
                        out.push(decode_review_note(item?)?);
                    }
                }
                None => {
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, resource_uri, hunk_id, line, body, created_at
                         FROM review_notes
                         ORDER BY resource_uri ASC, line ASC, created_at ASC",
                    )?;
                    let rows = stmt.query_map([], raw_review_note_row)?;
                    for item in rows {
                        out.push(decode_review_note(item?)?);
                    }
                }
            }
            Ok(out)
        })
    }

    pub fn delete_review_note(&self, id: &ReviewNoteId) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM review_notes WHERE id = ?1")?;
            let changed = stmt.execute(params![id])?;
            Ok(changed > 0)
        })
    }

    /// Enqueues a review note deletion onto the serialized WAL writer without blocking.
    pub fn delete_review_note_async(&self, id: &ReviewNoteId) -> StoreResult<()> {
        let id = id.as_str().to_owned();
        self.write_async(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM review_notes WHERE id = ?1")?;
            stmt.execute(params![id])?;
            Ok(())
        })
    }
}

fn exec_set_review_hunk(
    conn: &Connection,
    uri: &str,
    hunk_id: &str,
    reviewed: bool,
    now: i64,
) -> StoreResult<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO review_hunks (resource_uri, hunk_id, reviewed, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(resource_uri, hunk_id) DO UPDATE SET
            reviewed = excluded.reviewed,
            updated_at = excluded.updated_at",
    )?;
    stmt.execute(params![uri, hunk_id, bool_to_int(reviewed), now])?;
    Ok(())
}

fn exec_upsert_review_note(
    conn: &Connection,
    id: &str,
    uri: &str,
    hunk_id: Option<&str>,
    line: i64,
    body: &str,
    created_at: i64,
) -> StoreResult<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO review_notes (id, resource_uri, hunk_id, line, body, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET
            resource_uri = excluded.resource_uri,
            hunk_id = excluded.hunk_id,
            line = excluded.line,
            body = excluded.body",
    )?;
    stmt.execute(params![id, uri, hunk_id, line, body, created_at])?;
    Ok(())
}

type RawReviewNoteTuple = (String, String, Option<String>, i64, String, i64);

fn raw_review_note_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<RawReviewNoteTuple> {
    Ok((
        r.get(0)?,
        r.get(1)?,
        r.get(2)?,
        r.get(3)?,
        r.get(4)?,
        r.get(5)?,
    ))
}

fn decode_review_note(raw: RawReviewNoteTuple) -> StoreResult<ReviewNote> {
    let (id, resource_uri, hunk_id, line, body, created_at_ms) = raw;
    let resource = ResourceId::from_uri(&resource_uri).map_err(|e| StoreError::InvalidData {
        field: "review_notes.resource_uri",
        detail: e.to_string(),
    })?;
    let created_at: DateTime<Utc> = Utc
        .timestamp_millis_opt(created_at_ms)
        .single()
        .unwrap_or_else(Utc::now);

    Ok(ReviewNote {
        id: ReviewNoteId::new(id),
        resource,
        hunk_id: hunk_id.map(HunkId::new),
        line: line.max(0) as usize,
        body,
        created_at,
    })
}
