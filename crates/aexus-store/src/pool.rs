use std::ops::{Deref, DerefMut};
use std::path::Path;
use std::sync::{Condvar, Mutex};

use rusqlite::{Connection, OpenFlags};

use crate::error::StoreResult;
use crate::schema::configure_reader_connection;

pub const DEFAULT_READ_POOL_SIZE: usize = 4;

/// Bounded pool of read-only SQLite WAL connections so concurrent UI/IPC reads
/// never block on the single writer or open connections per query.
pub struct ReadPool {
    idle: Mutex<Vec<Connection>>,
    available: Condvar,
    size: usize,
}

pub struct PooledReadConn<'a> {
    pool: &'a ReadPool,
    conn: Option<Connection>,
}

impl Deref for PooledReadConn<'_> {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        self.conn.as_ref().expect("pooled connection taken")
    }
}

impl DerefMut for PooledReadConn<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.conn.as_mut().expect("pooled connection taken")
    }
}

impl Drop for PooledReadConn<'_> {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            let mut guard = self.pool.idle.lock().unwrap_or_else(|e| e.into_inner());
            guard.push(conn);
            self.pool.available.notify_one();
        }
    }
}

impl ReadPool {
    pub fn open(path: &Path, size: usize) -> StoreResult<Self> {
        let count = size.max(1);
        let mut conns = Vec::with_capacity(count);
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;

        for _ in 0..count {
            let conn = Connection::open_with_flags(path, flags)?;
            configure_reader_connection(&conn)?;
            // Enforce strict bounded page cache (2 MiB) + 64 MiB zero-copy mmap per reader.
            let _ = conn.execute_batch(
                "PRAGMA cache_size = -2048;
                 PRAGMA mmap_size = 67108864;",
            );
            conns.push(conn);
        }

        Ok(Self {
            idle: Mutex::new(conns),
            available: Condvar::new(),
            size: count,
        })
    }

    pub fn size(&self) -> usize {
        self.size
    }

    pub fn try_get(&self) -> Option<PooledReadConn<'_>> {
        let mut guard = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        guard.pop().map(|conn| PooledReadConn {
            pool: self,
            conn: Some(conn),
        })
    }

    pub fn get(&self) -> PooledReadConn<'_> {
        let mut guard = self.idle.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            if let Some(conn) = guard.pop() {
                return PooledReadConn {
                    pool: self,
                    conn: Some(conn),
                };
            }
            guard = self.available.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
    }
}
