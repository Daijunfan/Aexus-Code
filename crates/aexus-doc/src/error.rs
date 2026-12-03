use std::path::PathBuf;

use aexus_contract::{DocumentId, ResourceId};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum DocError {
    #[error("document not found: {0}")]
    NotFound(DocumentId),

    #[error("resource is not a local file: {0}")]
    NotLocalResource(ResourceId),

    #[error("image previews are read-only: {0}")]
    ReadOnlyImage(ResourceId),

    #[error("external modification conflict for {resource}: disk content changed since last open/save")]
    ExternalModificationConflict {
        resource: ResourceId,
        expected_hash: u64,
        actual_hash: u64,
    },

    #[error("I/O error for {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("file {path} is not valid UTF-8: {source}")]
    InvalidUtf8 {
        path: PathBuf,
        #[source]
        source: std::string::FromUtf8Error,
    },

    #[error("syntax highlight error: {0}")]
    Highlight(String),

    #[error("invalid search pattern: {0}")]
    InvalidSearchPattern(String),
}
