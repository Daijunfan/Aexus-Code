use serde::{Deserialize, Serialize};

pub use crate::ids::SurfaceId;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SurfaceMountState {
    #[default]
    Unmounted,
    Mounted,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SurfaceDescriptor {
    pub id: SurfaceId,
    pub title: String,
    pub kind: String,
    pub mounted: bool,
    pub badge: Option<String>,
}
