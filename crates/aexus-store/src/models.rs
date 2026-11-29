use aexus_contract::{HostId, HunkId, ResourceId, WorkspaceFolder, WorkspaceId};
use serde::{Deserialize, Serialize};

/// Persisted workspace row with ordering and sidebar collapse state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceRecord {
    pub id: WorkspaceId,
    pub name: String,
    pub host: HostId,
    pub path: String,
    pub sort_order: i64,
    pub collapsed: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

impl WorkspaceRecord {
    pub fn resource_id(&self) -> ResourceId {
        ResourceId::new(self.host.clone(), self.path.clone())
    }

    pub fn to_workspace_folder(&self, active: bool) -> WorkspaceFolder {
        WorkspaceFolder {
            id: self.id.clone(),
            name: self.name.clone(),
            root: self.resource_id(),
            active,
            added_at_ms: self.created_at,
        }
    }

    pub fn from_workspace_folder(
        folder: &WorkspaceFolder,
        sort_order: i64,
        collapsed: bool,
        updated_at: i64,
    ) -> Self {
        Self {
            id: folder.id.clone(),
            name: folder.name.clone(),
            host: folder.root.host.clone(),
            path: folder.root.path.clone(),
            sort_order,
            collapsed,
            created_at: folder.added_at_ms,
            updated_at,
        }
    }
}

/// Persisted review state for a single diff hunk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewHunkState {
    pub resource: ResourceId,
    pub hunk_id: HunkId,
    pub reviewed: bool,
    pub updated_at_ms: i64,
}
