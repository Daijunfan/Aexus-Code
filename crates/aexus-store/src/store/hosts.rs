use std::str::FromStr;

use aexus_contract::{HostId, HostSource, HostSpec, OsKind};
use rusqlite::{Connection, OptionalExtension, params};

use crate::error::StoreResult;

use super::{AexusStore, now_ms};

impl AexusStore {
    pub fn upsert_cloud_host(&self, host: &HostSpec) -> StoreResult<()> {
        let host = host.clone();
        let now = now_ms();
        self.write(move |conn| exec_upsert_cloud_host(conn, &host, now))
    }

    /// Enqueues a cloud host upsert onto the serialized WAL writer without blocking.
    pub fn upsert_cloud_host_async(&self, host: &HostSpec) -> StoreResult<()> {
        let host = host.clone();
        let now = now_ms();
        self.write_async(move |conn| exec_upsert_cloud_host(conn, &host, now))
    }

    pub fn get_cloud_host(&self, id: &HostId) -> StoreResult<Option<HostSpec>> {
        let id = id.as_str().to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, alias, name, hostname, port, user, identity_file, os, default_dir, source, proxy_jump
                 FROM cloud_hosts WHERE id = ?1",
            )?;
            let row = stmt
                .query_row(params![id], row_to_host_spec)
                .optional()?;
            Ok(row)
        })
    }

    pub fn get_cloud_host_by_alias(&self, alias: &str) -> StoreResult<Option<HostSpec>> {
        let alias = alias.to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, alias, name, hostname, port, user, identity_file, os, default_dir, source, proxy_jump
                 FROM cloud_hosts WHERE alias = ?1",
            )?;
            let row = stmt
                .query_row(params![alias], row_to_host_spec)
                .optional()?;
            Ok(row)
        })
    }

    pub fn list_cloud_hosts(&self) -> StoreResult<Vec<HostSpec>> {
        self.read(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, alias, name, hostname, port, user, identity_file, os, default_dir, source, proxy_jump
                 FROM cloud_hosts ORDER BY alias ASC",
            )?;
            let rows = stmt.query_map([], row_to_host_spec)?;
            let mut out = Vec::new();
            for item in rows {
                out.push(item?);
            }
            Ok(out)
        })
    }

    pub fn upsert_cloud_hosts_batch(&self, hosts: &[HostSpec]) -> StoreResult<usize> {
        if hosts.is_empty() {
            return Ok(0);
        }
        let hosts = hosts.to_vec();
        let now = now_ms();
        self.write(move |conn| {
            let tx = conn.savepoint()?;
            let mut count = 0usize;
            {
                let mut user_alias_guard = tx.prepare_cached(
                    "SELECT 1 FROM cloud_hosts WHERE alias = ?1 AND id != ?2 AND source = 'user'",
                )?;
                let mut del_conflict = tx.prepare_cached(
                    "DELETE FROM cloud_hosts WHERE alias = ?1 AND id != ?2",
                )?;
                let mut stmt = tx.prepare_cached(
                    "INSERT INTO cloud_hosts
                        (id, alias, name, hostname, port, user, identity_file, os, default_dir, source, proxy_jump, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
                     ON CONFLICT(id) DO UPDATE SET
                        alias = excluded.alias,
                        name = excluded.name,
                        hostname = excluded.hostname,
                        port = excluded.port,
                        user = excluded.user,
                        identity_file = excluded.identity_file,
                        os = excluded.os,
                        default_dir = excluded.default_dir,
                        source = excluded.source,
                        proxy_jump = excluded.proxy_jump,
                        updated_at = excluded.updated_at",
                )?;
                for host in hosts {
                    let alias = if host.alias.is_empty() {
                        host.id.as_str()
                    } else {
                        host.alias.as_str()
                    };
                    if host.source != HostSource::User
                        && user_alias_guard
                            .query_row(params![alias, host.id.as_str()], |_| Ok(()))
                            .optional()?
                            .is_some()
                    {
                        continue;
                    }
                    del_conflict.execute(params![alias, host.id.as_str()])?;
                    stmt.execute(params![
                        host.id.as_str(),
                        alias,
                        host.name,
                        host.hostname,
                        i64::from(host.port),
                        host.user,
                        host.identity_file,
                        host.os.as_str(),
                        host.default_dir,
                        host_source_to_str(host.source),
                        host.proxy_jump,
                        now,
                    ])?;
                    count += 1;
                }
            }
            tx.commit()?;
            Ok(count)
        })
    }

    pub fn delete_cloud_host(&self, id: &HostId) -> StoreResult<bool> {
        let id = id.as_str().to_owned();
        self.write(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM cloud_hosts WHERE id = ?1")?;
            let changed = stmt.execute(params![id])?;
            Ok(changed > 0)
        })
    }

    /// Enqueues a cloud host deletion onto the serialized WAL writer without blocking.
    pub fn delete_cloud_host_async(&self, id: &HostId) -> StoreResult<()> {
        let id = id.as_str().to_owned();
        self.write_async(move |conn| {
            let mut stmt = conn.prepare_cached("DELETE FROM cloud_hosts WHERE id = ?1")?;
            stmt.execute(params![id])?;
            Ok(())
        })
    }
}

fn exec_upsert_cloud_host(conn: &mut Connection, host: &HostSpec, now: i64) -> StoreResult<()> {
    let tx = conn.savepoint()?;
    let alias = if host.alias.is_empty() {
        host.id.as_str()
    } else {
        host.alias.as_str()
    };
    {
        if host.source != HostSource::User {
            let mut user_alias_guard = tx.prepare_cached(
                "SELECT 1 FROM cloud_hosts WHERE alias = ?1 AND id != ?2 AND source = 'user'",
            )?;
            if user_alias_guard
                .query_row(params![alias, host.id.as_str()], |_| Ok(()))
                .optional()?
                .is_some()
            {
                return Ok(());
            }
        }
        let mut del_conflict =
            tx.prepare_cached("DELETE FROM cloud_hosts WHERE alias = ?1 AND id != ?2")?;
        del_conflict.execute(params![alias, host.id.as_str()])?;

        let mut stmt = tx.prepare_cached(
            "INSERT INTO cloud_hosts
                (id, alias, name, hostname, port, user, identity_file, os, default_dir, source, proxy_jump, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(id) DO UPDATE SET
                alias = excluded.alias,
                name = excluded.name,
                hostname = excluded.hostname,
                port = excluded.port,
                user = excluded.user,
                identity_file = excluded.identity_file,
                os = excluded.os,
                default_dir = excluded.default_dir,
                source = excluded.source,
                proxy_jump = excluded.proxy_jump,
                updated_at = excluded.updated_at",
        )?;
        stmt.execute(params![
            host.id.as_str(),
            alias,
            host.name,
            host.hostname,
            i64::from(host.port),
            host.user,
            host.identity_file,
            host.os.as_str(),
            host.default_dir,
            host_source_to_str(host.source),
            host.proxy_jump,
            now,
        ])?;
    }
    tx.commit()?;
    Ok(())
}

pub(super) fn host_source_to_str(src: HostSource) -> &'static str {
    match src {
        HostSource::User => "user",
        HostSource::SshConfig => "ssh_config",
        HostSource::LegacyImport => "legacy_import",
    }
}

fn host_source_from_str(s: &str) -> HostSource {
    match s {
        "ssh_config" => HostSource::SshConfig,
        "legacy_import" => HostSource::LegacyImport,
        _ => HostSource::User,
    }
}

fn row_to_host_spec(r: &rusqlite::Row<'_>) -> rusqlite::Result<HostSpec> {
    let id: String = r.get(0)?;
    let alias: String = r.get(1)?;
    let name: String = r.get(2)?;
    let hostname: String = r.get(3)?;
    let port: i64 = r.get(4)?;
    let user: Option<String> = r.get(5)?;
    let identity_file: Option<String> = r.get(6)?;
    let os_str: String = r.get(7)?;
    let default_dir: Option<String> = r.get(8)?;
    let source_str: String = r.get(9)?;
    let proxy_jump: Option<String> = r.get(10)?;

    Ok(HostSpec {
        id: HostId::new(id),
        alias,
        name,
        hostname,
        port: u16::try_from(port).unwrap_or(22),
        user,
        identity_file,
        os: OsKind::from_str(&os_str).unwrap_or(OsKind::Unknown),
        default_dir,
        source: host_source_from_str(&source_str),
        proxy_jump,
    })
}
