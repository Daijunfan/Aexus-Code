use std::sync::mpsc::{self, Sender};
use std::sync::Mutex;
use std::thread::{self, JoinHandle};

use rusqlite::Connection;

use crate::error::{StoreError, StoreResult};

type WriteJob = Box<dyn FnOnce(&mut Connection) + Send + 'static>;

/// Single-writer background actor that serializes all SQLite mutations cleanly
/// on one dedicated connection in WAL mode.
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
                while let Ok(job) = rx.recv() {
                    job(&mut conn);
                }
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
            let _ = reply_tx.send(res);
        });

        {
            let guard = self.tx.lock().unwrap_or_else(|e| e.into_inner());
            let tx = guard.as_ref().ok_or(StoreError::WriterClosed)?;
            tx.send(job).map_err(|_| StoreError::WriterClosed)?;
        }

        reply_rx.recv().map_err(|_| StoreError::WriterClosed)?
    }
}

impl Drop for StoreWriter {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.tx.lock() {
            guard.take();
        }
        if let Ok(mut handle_guard) = self.handle.lock()
            && let Some(handle) = handle_guard.take()
        {
            let _ = handle.join();
        }
    }
}
