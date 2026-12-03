use std::sync::mpsc::{self, Sender};
use std::sync::Mutex;
use std::thread::{self, JoinHandle};

use rusqlite::Connection;

use crate::error::{StoreError, StoreResult};

const MAX_COALESCED_JOBS: usize = 64;

type ReplyFn = Box<dyn FnOnce(Option<String>) + Send + 'static>;
type WriteJob = Box<dyn FnOnce(&mut Connection) -> (bool, Option<ReplyFn>) + Send + 'static>;

/// Single-writer background actor that serializes all SQLite mutations cleanly
/// on one dedicated connection in WAL mode, coalescing queued bursts (up to 64
/// jobs) into a single `BEGIN IMMEDIATE` transaction while preserving per-job
/// error isolation and post-commit visibility for `ReadPool` readers.
pub struct StoreWriter {
    tx: Mutex<Option<Sender<WriteJob>>>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

impl StoreWriter {
    pub fn spawn(mut conn: Connection) -> StoreResult<Self> {
        let (tx, rx) = mpsc::channel::<WriteJob>();
        let handle = thread::Builder::new()
            .name("aexus-store-writer".to_owned())
            .spawn(move || {
                let mut batch: Vec<WriteJob> = Vec::with_capacity(MAX_COALESCED_JOBS);
                let mut replies: Vec<ReplyFn> = Vec::with_capacity(MAX_COALESCED_JOBS);

                while let Ok(first_job) = rx.recv() {
                    batch.push(first_job);
                    while batch.len() < MAX_COALESCED_JOBS {
                        match rx.try_recv() {
                            Ok(next_job) => batch.push(next_job),
                            Err(_) => break,
                        }
                    }

                    if batch.len() == 1 {
                        let job = batch.pop().unwrap();
                        let (_job_ok, reply_opt) = job(&mut conn);
                        if !conn.is_autocommit() {
                            let _ = conn.execute_batch("ROLLBACK");
                        }
                        if let Some(reply) = reply_opt {
                            reply(None);
                        }
                        continue;
                    }

                    match conn.execute_batch("BEGIN IMMEDIATE") {
                        Ok(()) => {
                            for job in batch.drain(..) {
                                let sp_started =
                                    conn.execute_batch("SAVEPOINT aexus_batch_job").is_ok();
                                let (job_ok, reply_opt) = job(&mut conn);
                                if sp_started && !conn.is_autocommit() {
                                    if job_ok {
                                        let _ = conn
                                            .execute_batch("RELEASE SAVEPOINT aexus_batch_job");
                                    } else {
                                        let _ = conn.execute_batch(
                                            "ROLLBACK TO SAVEPOINT aexus_batch_job; RELEASE SAVEPOINT aexus_batch_job;",
                                        );
                                    }
                                }
                                if let Some(reply) = reply_opt {
                                    replies.push(reply);
                                }
                            }

                            let commit_err: Option<String> = if !conn.is_autocommit() {
                                match conn.execute_batch("COMMIT") {
                                    Ok(()) => None,
                                    Err(err) => {
                                        let msg = err.to_string();
                                        tracing::error!(
                                            "coalesced store batch COMMIT failed: {err}"
                                        );
                                        if !conn.is_autocommit() {
                                            let _ = conn.execute_batch("ROLLBACK");
                                        }
                                        Some(msg)
                                    }
                                }
                            } else {
                                tracing::error!(
                                    "coalesced store batch transaction aborted before COMMIT"
                                );
                                Some(
                                    "coalesced store batch transaction aborted before COMMIT"
                                        .to_owned(),
                                )
                            };

                            for reply in replies.drain(..) {
                                reply(commit_err.clone());
                            }
                        }
                        Err(begin_err) => {
                            tracing::warn!(
                                "coalesced BEGIN IMMEDIATE failed ({begin_err}); executing individually"
                            );
                            for job in batch.drain(..) {
                                let (_job_ok, reply_opt) = job(&mut conn);
                                if !conn.is_autocommit() {
                                    let _ = conn.execute_batch("ROLLBACK");
                                }
                                if let Some(reply) = reply_opt {
                                    reply(None);
                                }
                            }
                        }
                    }
                }

                if !conn.is_autocommit() {
                    let _ = conn.execute_batch("ROLLBACK");
                }
                let _ = conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE);");
            })?;

        Ok(Self {
            tx: Mutex::new(Some(tx)),
            handle: Mutex::new(Some(handle)),
        })
    }

    pub fn execute<F, T>(&self, f: F) -> StoreResult<T>
    where
        F: FnOnce(&mut Connection) -> StoreResult<T> + Send + 'static,
        T: Send + 'static,
    {
        let (reply_tx, reply_rx) = mpsc::sync_channel::<StoreResult<T>>(1);
        let job: WriteJob = Box::new(move |conn| {
            let res = f(conn);
            let job_ok = res.is_ok();
            let reply: ReplyFn = Box::new(move |commit_err: Option<String>| {
                let final_res = match (res, commit_err) {
                    (Ok(_), Some(detail)) => Err(StoreError::InvalidData {
                        field: "store_writer.commit",
                        detail,
                    }),
                    (other, _) => other,
                };
                let _ = reply_tx.send(final_res);
            });
            (job_ok, Some(reply))
        });

        {
            let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
            let tx = guard.as_ref().ok_or(StoreError::WriterClosed)?;
            tx.send(job).map_err(|_| StoreError::WriterClosed)?;
        }

        reply_rx.recv().map_err(|_| StoreError::WriterClosed)?
    }

    /// Enqueues a write job onto the serialized WAL writer thread without blocking
    /// the calling UI or Tokio worker thread.
    pub fn execute_async<F>(&self, f: F) -> StoreResult<()>
    where
        F: FnOnce(&mut Connection) -> StoreResult<()> + Send + 'static,
    {
        let job: WriteJob = Box::new(move |conn| match f(conn) {
            Ok(()) => (true, None),
            Err(err) => {
                tracing::warn!("async store write failed: {err}");
                (false, None)
            }
        });
        let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        let tx = guard.as_ref().ok_or(StoreError::WriterClosed)?;
        tx.send(job).map_err(|_| StoreError::WriterClosed)
    }

    /// Waits until all previously enqueued synchronous and asynchronous write jobs complete.
    pub fn flush(&self) -> StoreResult<()> {
        self.execute(|_conn| Ok(()))
    }
}

impl Drop for StoreWriter {
    fn drop(&mut self) {
        self.tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(handle) = self.handle.lock().unwrap_or_else(|e| e.into_inner()).take()
            && handle.thread().id() != thread::current().id()
        {
            let _ = handle.join();
        }
    }
}
