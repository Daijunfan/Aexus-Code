use aexus_contract::{CenterViewKind, IpcCommand};
use serde_json::{Value, json};

use super::{AexusRuntime, RuntimeUiEvent, to_json};

impl AexusRuntime {
    pub(super) async fn exec_surface(&self, cmd: IpcCommand) -> Result<Value, String> {
        match cmd {
            IpcCommand::SurfaceList => {
                let list = self
                    .surfaces
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .list();
                to_json(&list)
            }

            IpcCommand::SurfaceMount { surface_id } => {
                let snapshot = self
                    .surfaces
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .mount(&surface_id)
                    .map_err(|e| e.to_string())?;
                {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    layout.active_memory_mut().active_center_view = CenterViewKind::Surface {
                        surface_id: surface_id.clone(),
                    };
                    layout.bump_epoch();
                    self.persist_layout(&layout);
                }
                self.emit(RuntimeUiEvent::SurfaceChanged);
                self.emit(RuntimeUiEvent::LayoutChanged);
                to_json(&snapshot)
            }

            IpcCommand::SurfaceUnmount { surface_id } => {
                self.surfaces
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .unmount(&surface_id)
                    .map_err(|e| e.to_string())?;
                let reverted_center = {
                    let mut layout = self.layout.write().unwrap_or_else(|e| e.into_inner());
                    let matches_active = matches!(
                        layout.active_memory().active_center_view,
                        CenterViewKind::Surface { surface_id: ref active_id } if active_id == &surface_id
                    );
                    if matches_active {
                        layout.active_memory_mut().active_center_view = CenterViewKind::Editor;
                        layout.bump_epoch();
                        self.persist_layout(&layout);
                    }
                    matches_active
                };
                self.emit(RuntimeUiEvent::SurfaceChanged);
                if reverted_center {
                    self.emit(RuntimeUiEvent::LayoutChanged);
                }
                Ok(json!({
                    "unmounted": true,
                    "surface_id": surface_id,
                }))
            }

            IpcCommand::SurfaceDispatchAction {
                surface_id,
                action_id,
                payload,
            } => {
                let result = self
                    .surfaces
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .dispatch_action(&surface_id, &action_id, payload)
                    .map_err(|e| e.to_string())?;
                self.emit(RuntimeUiEvent::SurfaceChanged);
                Ok(result)
            }

            IpcCommand::SurfaceSnapshot { surface_id } => {
                let snapshot = self
                    .surfaces
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .snapshot(&surface_id)
                    .ok_or_else(|| format!("surface not found: {surface_id}"))?;
                to_json(&snapshot)
            }

            other => Err(format!("unhandled surface command: {other:?}")),
        }
    }
}
