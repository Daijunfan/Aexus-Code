use thiserror::Error;

pub type StoreResult<T> = Result<T, StoreError>;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("store writer channel closed")]
    WriterClosed,

    #[error("unsupported database schema version {found} (max supported: {expected})")]
    UnsupportedSchemaVersion { found: i32, expected: i32 },

    #[error("invalid stored data for {field}: {detail}")]
    InvalidData { field: &'static str, detail: String },
}
