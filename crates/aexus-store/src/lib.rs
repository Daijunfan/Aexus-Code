//! High-performance SQLite WAL persistence crate for Aexus Code.
//!
//! Architecture:
//! - Single-writer background actor (`StoreWriter`) serializing all writes cleanly in WAL mode.
//! - Bounded read-only connection pool (`ReadPool`) with `prepare_cached` for non-blocking UI/IPC reads.
//! - Clean additive schema v2 (`workspaces`, `cloud_hosts`, `sessions`, `session_events`,
//!   `session_overrides`, `deleted_session_tombstones`, `workspace_session_groups`,
//!   `layout_state`, `review_hunks`, `review_notes`, `kv_prefs`).
//! - Idempotent lossless legacy importer for `cloud-hosts.json` and non-orchestration keys from `state.vscdb`.

pub mod error;
pub mod legacy_import;
pub mod models;
pub mod pool;
pub mod schema;
pub mod store;
pub mod writer;

pub const CRATE_NAME: &str = "aexus-store";

pub use error::{StoreError, StoreResult};
pub use legacy_import::{
    LEGACY_IMPORT_DONE_KEY, LegacyImportReport, default_legacy_app_support_dir,
    is_allowed_legacy_state_key,
};
pub use models::{DeletedSessionTombstone, ReviewHunkState, WorkspaceRecord};
pub use pool::{DEFAULT_READ_POOL_SIZE, ReadPool};
pub use schema::SCHEMA_VERSION;
pub use store::{AexusStore, StoreConfig, default_db_path};
pub use writer::StoreWriter;

#[cfg(test)]
mod tests;
