//! Error types for the `aexus-surface` mounting contract.

use thiserror::Error;

/// Result alias for surface operations.
pub type SurfaceResult<T> = Result<T, SurfaceError>;

/// Errors produced by [`crate::SurfacePort`] implementations and [`crate::SurfaceHost`].
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum SurfaceError {
    /// No surface with the given identifier is registered in the host.
    #[error("surface not found: {0}")]
    NotFound(String),

    /// A surface with the same identifier is already registered.
    #[error("surface already registered: {0}")]
    AlreadyRegistered(String),

    /// An operation required the surface to be mounted first.
    #[error("surface is not mounted: {0}")]
    NotMounted(String),

    /// The surface does not recognize the dispatched action identifier.
    #[error("unknown action '{action_id}' for surface '{surface_id}'")]
    UnknownAction {
        surface_id: String,
        action_id: String,
    },

    /// The action payload was invalid or missing required fields.
    #[error("invalid action payload: {0}")]
    InvalidPayload(String),

    /// A surface lifecycle hook (`on_mount` / `on_unmount`) failed.
    #[error("surface lifecycle error: {0}")]
    LifecycleError(String),
}
