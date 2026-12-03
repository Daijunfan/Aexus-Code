use aexus_contract::AppLayoutState;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::error::StoreResult;

use super::{AexusStore, now_ms};

impl AexusStore {
    // -------------------------------------------------------------------------
    // Layout State (Singleton id = 1)
    // -------------------------------------------------------------------------

    pub fn save_layout_state(&self, state: &AppLayoutState) -> StoreResult<()> {
        let state_json = serde_json::to_string(state)?;
        let now = now_ms();
        self.write(move |conn| exec_save_layout_state(conn, &state_json, now))
    }

    /// Non-blocking WAL layout state persistence for high-frequency UI/IPC resize & toggle paths.
    pub fn save_layout_state_async(&self, state: &AppLayoutState) -> StoreResult<()> {
        let state_json = serde_json::to_string(state)?;
        let now = now_ms();
        self.write_async(move |conn| exec_save_layout_state(conn, &state_json, now))
    }

    pub fn load_layout_state(&self) -> StoreResult<Option<AppLayoutState>> {
        self.read(|conn| {
            let mut stmt =
                conn.prepare_cached("SELECT state_json FROM layout_state WHERE id = 1")?;
            let json: Option<String> = stmt.query_row([], |r| r.get(0)).optional()?;
            match json {
                Some(raw) => Ok(Some(serde_json::from_str(&raw)?)),
                None => Ok(None),
            }
        })
    }

    pub fn load_layout_state_or_default(&self) -> StoreResult<AppLayoutState> {
        Ok(self.load_layout_state()?.unwrap_or_default())
    }

    // -------------------------------------------------------------------------
    // KV Preferences CRUD
    // -------------------------------------------------------------------------

    pub fn set_pref_raw(&self, key: &str, value_json: &str) -> StoreResult<()> {
        let key = key.to_owned();
        let value_json = value_json.to_owned();
        self.write(move |conn| exec_set_pref_raw(conn, &key, &value_json))
    }

    pub fn get_pref_raw(&self, key: &str) -> StoreResult<Option<String>> {
        let key = key.to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached("SELECT value_json FROM kv_prefs WHERE key = ?1")?;
            let val = stmt.query_row(params![key], |r| r.get(0)).optional()?;
            Ok(val)
        })
    }

    pub fn set_pref<T: Serialize>(&self, key: &str, value: &T) -> StoreResult<()> {
        let json = serde_json::to_string(value)?;
        self.set_pref_raw(key, &json)
    }

    /// Enqueues a serialized preference update onto the serialized WAL writer without blocking.
    pub fn set_pref_async<T: Serialize>(&self, key: &str, value: &T) -> StoreResult<()> {
        let key = key.to_owned();
        let value_json = serde_json::to_string(value)?;
        self.write_async(move |conn| exec_set_pref_raw(conn, &key, &value_json))
    }

    pub fn get_pref<T: DeserializeOwned>(&self, key: &str) -> StoreResult<Option<T>> {
        match self.get_pref_raw(key)? {
            Some(raw) => Ok(Some(serde_json::from_str(&raw)?)),
            None => Ok(None),
        }
    }

    pub fn delete_pref(&self, key: &str) -> StoreResult<bool> {
        let key = key.to_owned();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM kv_prefs WHERE key = ?1")?;
            let changed = stmt.execute(params![key])?;
            Ok(changed > 0)
        })
    }

    pub fn list_prefs_with_prefix(&self, prefix: &str) -> StoreResult<Vec<(String, String)>> {
        let raw_prefix = prefix.to_owned();
        let pattern = format!("{}%", escape_like_prefix(prefix));
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT key, value_json FROM kv_prefs WHERE key LIKE ?1 ESCAPE '\\' ORDER BY key ASC",
            )?;
            let rows = stmt.query_map(params![pattern], |r| Ok((r.get(0)?, r.get(1)?)))?;
            let mut out = Vec::new();
            for item in rows {
                let (key, value_json): (String, String) = item?;
                if key.starts_with(&raw_prefix) {
                    out.push((key, value_json));
                }
            }
            Ok(out)
        })
    }
}

fn escape_like_prefix(prefix: &str) -> String {
    let mut out = String::with_capacity(prefix.len());
    for ch in prefix.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn exec_save_layout_state(conn: &Connection, state_json: &str, now: i64) -> StoreResult<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO layout_state (id, state_json, updated_at)
         VALUES (1, ?1, ?2)
         ON CONFLICT(id) DO UPDATE SET
            state_json = excluded.state_json,
            updated_at = excluded.updated_at",
    )?;
    stmt.execute(params![state_json, now])?;
    Ok(())
}

fn exec_set_pref_raw(conn: &Connection, key: &str, value_json: &str) -> StoreResult<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO kv_prefs (key, value_json)
         VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json",
    )?;
    stmt.execute(params![key, value_json])?;
    Ok(())
}
