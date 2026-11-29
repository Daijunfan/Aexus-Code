//! Core `SurfacePort` trait, mount context, and declarative `SurfaceSnapshot`.

use aexus_contract::{
    HostId, SurfaceDescriptor, SurfaceId, SurfaceMountState, default_ipc_socket_path,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::blocks::SurfaceBlock;
use crate::error::SurfaceResult;

/// Read-only host environment snapshot provided to a surface when mounted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SurfaceContext {
    /// Active workspace root path, if a workspace is open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    /// Active host identifier (`local` or remote cloud host).
    pub active_host: HostId,
    /// Local IPC socket or Windows named pipe exposed by Aexus Code.
    pub ipc_socket_path: String,
    /// Currently registered surfaces visible to the host at mount time.
    #[serde(default)]
    pub registered_surfaces: Vec<SurfaceDescriptor>,
    /// Optional extensible host metadata.
    #[serde(default)]
    pub metadata: Value,
}

impl Default for SurfaceContext {
    fn default() -> Self {
        Self {
            workspace_root: None,
            active_host: HostId::local(),
            ipc_socket_path: default_ipc_socket_path(),
            registered_surfaces: Vec::new(),
            metadata: Value::Null,
        }
    }
}

impl SurfaceContext {
    pub fn new(workspace_root: Option<String>, active_host: HostId) -> Self {
        Self {
            workspace_root,
            active_host,
            ipc_socket_path: default_ipc_socket_path(),
            registered_surfaces: Vec::new(),
            metadata: Value::Null,
        }
    }

    pub fn with_ipc_socket_path(mut self, socket_path: impl Into<String>) -> Self {
        self.ipc_socket_path = socket_path.into();
        self
    }

    pub fn with_registered_surfaces(mut self, surfaces: Vec<SurfaceDescriptor>) -> Self {
        self.registered_surfaces = surfaces;
        self
    }

    pub fn with_metadata(mut self, metadata: Value) -> Self {
        self.metadata = metadata;
        self
    }
}

/// Complete render-agnostic snapshot of a surface for GPUI or CLI projection.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SurfaceSnapshot {
    pub descriptor: SurfaceDescriptor,
    pub mount_state: SurfaceMountState,
    pub revision: u64,
    pub blocks: Vec<SurfaceBlock>,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub metadata: Value,
}

impl SurfaceSnapshot {
    pub fn new(
        descriptor: SurfaceDescriptor,
        mount_state: SurfaceMountState,
        revision: u64,
        blocks: Vec<SurfaceBlock>,
    ) -> Self {
        Self {
            descriptor,
            mount_state,
            revision,
            blocks,
            metadata: Value::Null,
        }
    }

    pub fn with_metadata(mut self, metadata: Value) -> Self {
        self.metadata = metadata;
        self
    }

    pub fn id(&self) -> &SurfaceId {
        &self.descriptor.id
    }
}

/// Zero-coupling mounting contract for central viewport surfaces.
///
/// Any built-in view or future external orchestration adapter implements this
/// trait without importing GPUI or any workbench internals.
pub trait SurfacePort: Send {
    /// Returns static/live metadata describing this surface.
    fn descriptor(&self) -> SurfaceDescriptor;

    /// Called by [`crate::SurfaceHost`] when the surface is mounted into the central viewport.
    fn on_mount(&mut self, ctx: &SurfaceContext) -> SurfaceResult<()>;

    /// Called by [`crate::SurfaceHost`] when the host environment context changes
    /// (e.g., active IPC socket path updated via `--socket`).
    fn on_context_updated(&mut self, _ctx: &SurfaceContext) {}

    /// Called by [`crate::SurfaceHost`] when the surface is unmounted or unregistered.
    fn on_unmount(&mut self) -> SurfaceResult<()>;

    /// Handles an interactive action triggered from the UI or CLI/IPC.
    fn handle_action(&mut self, action_id: &str, payload: Value) -> SurfaceResult<Value>;

    /// Produces a declarative, render-agnostic snapshot of the surface's current UI.
    fn snapshot(&self) -> SurfaceSnapshot;
}
