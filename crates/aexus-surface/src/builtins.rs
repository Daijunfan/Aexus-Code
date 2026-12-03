//! Lightweight built-in foundation surfaces demonstrating clean mount/unmount
//! and external extension slot readiness without any orchestration business logic.

use aexus_contract::{SurfaceDescriptor, SurfaceId, SurfaceMountState, default_ipc_socket_path};
use serde_json::{Value, json};

use crate::blocks::{BadgeItem, BadgeTone, KeyValueItem, ListItem, SurfaceBlock};
use crate::error::{SurfaceError, SurfaceResult};
use crate::port::{SurfaceContext, SurfacePort, SurfaceSnapshot};

/// Built-in surface ID for the workspace overview & extension slot surface.
pub const SURFACE_WELCOME_ID: &str = "surface.welcome";

/// Built-in surface ID for the clean external orchestration integration slot.
pub const SURFACE_EXTERNAL_SLOT_ID: &str = "surface.external-slot";

/// Built-in `surface.welcome` ("Workspace Overview & Extension Slot").
///
/// Shows connected surfaces, quick actions, and clean external-orchestrator slot readiness.
#[derive(Debug, Clone)]
pub struct WelcomeSurface {
    mounted: bool,
    revision: u64,
    workspace_root: Option<String>,
    active_host: String,
    ipc_socket_path: String,
    known_surfaces: Vec<SurfaceDescriptor>,
    last_action: Option<String>,
}

impl Default for WelcomeSurface {
    fn default() -> Self {
        Self::new()
    }
}

impl WelcomeSurface {
    pub fn new() -> Self {
        Self {
            mounted: false,
            revision: 0,
            workspace_root: None,
            active_host: "local".to_owned(),
            ipc_socket_path: default_ipc_socket_path(),
            known_surfaces: Vec::new(),
            last_action: None,
        }
    }

    fn build_descriptor(&self) -> SurfaceDescriptor {
        SurfaceDescriptor {
            id: SurfaceId::new(SURFACE_WELCOME_ID),
            title: "Workspace Overview & Extension Slot".to_owned(),
            kind: "builtin.welcome".to_owned(),
            mounted: self.mounted,
            badge: Some("Ready".to_owned()),
        }
    }
}

impl SurfacePort for WelcomeSurface {
    fn descriptor(&self) -> SurfaceDescriptor {
        self.build_descriptor()
    }

    fn on_mount(&mut self, ctx: &SurfaceContext) -> SurfaceResult<()> {
        self.mounted = true;
        self.workspace_root = ctx.workspace_root.clone();
        self.active_host = ctx.active_host.to_string();
        self.ipc_socket_path = ctx.ipc_socket_path.clone();
        self.known_surfaces = ctx.registered_surfaces.clone();
        self.revision = self.revision.saturating_add(1);
        Ok(())
    }

    fn on_context_updated(&mut self, ctx: &SurfaceContext) {
        let new_host = ctx.active_host.to_string();
        let surfaces_changed = !ctx.registered_surfaces.is_empty()
            && self.known_surfaces != ctx.registered_surfaces;
        let env_changed = self.workspace_root != ctx.workspace_root
            || self.active_host != new_host
            || self.ipc_socket_path != ctx.ipc_socket_path;

        self.workspace_root = ctx.workspace_root.clone();
        self.active_host = new_host;
        self.ipc_socket_path = ctx.ipc_socket_path.clone();
        if !ctx.registered_surfaces.is_empty() {
            self.known_surfaces = ctx.registered_surfaces.clone();
        }
        if self.mounted && (env_changed || surfaces_changed) {
            self.revision = self.revision.saturating_add(1);
        }
    }

    fn on_unmount(&mut self) -> SurfaceResult<()> {
        self.mounted = false;
        self.revision = self.revision.saturating_add(1);
        Ok(())
    }

    fn handle_action(&mut self, action_id: &str, payload: Value) -> SurfaceResult<Value> {
        match action_id {
            "refresh" => {
                self.last_action = Some("refresh".to_owned());
                self.revision = self.revision.saturating_add(1);
                Ok(json!({
                    "ok": true,
                    "surface_id": SURFACE_WELCOME_ID,
                    "revision": self.revision,
                    "connected_surfaces": self.known_surfaces.len(),
                }))
            }
            "inspect_slot" => {
                self.last_action = Some("inspect_slot".to_owned());
                self.revision = self.revision.saturating_add(1);
                Ok(json!({
                    "ok": true,
                    "target_surface": SURFACE_EXTERNAL_SLOT_ID,
                    "ipc_socket_path": self.ipc_socket_path,
                    "status": "ready",
                }))
            }
            "ping" => {
                self.last_action = Some("ping".to_owned());
                self.revision = self.revision.saturating_add(1);
                Ok(json!({
                    "ok": true,
                    "pong": true,
                    "echo": payload,
                }))
            }
            _ => Err(SurfaceError::UnknownAction {
                surface_id: SURFACE_WELCOME_ID.to_owned(),
                action_id: action_id.to_owned(),
            }),
        }
    }

    fn snapshot(&self) -> SurfaceSnapshot {
        let mount_state = if self.mounted {
            SurfaceMountState::Mounted
        } else {
            SurfaceMountState::Unmounted
        };

        let surface_items: Vec<ListItem> = if self.known_surfaces.is_empty() {
            vec![
                ListItem::new("No additional surfaces reported yet")
                    .with_secondary("Mount this surface via SurfaceHost to populate connected ports"),
            ]
        } else {
            self.known_surfaces
                .iter()
                .map(|surface| {
                    let mut item = ListItem::new(&surface.title)
                        .with_id(surface.id.as_str())
                        .with_secondary(format!("{} ({})", surface.id, surface.kind));
                    if let Some(badge) = &surface.badge {
                        item = item.with_badge(BadgeItem::new(badge, BadgeTone::Info));
                    }
                    item
                })
                .collect()
        };

        let blocks = vec![
            SurfaceBlock::heading(
                1,
                "Workspace Overview & Extension Slot",
                Some(
                    "Zero-coupling central viewport surface host for Aexus Code and future external extensions."
                        .to_owned(),
                ),
            ),
            SurfaceBlock::badge_strip(vec![
                BadgeItem::new("SurfacePort v1", BadgeTone::Accent),
                BadgeItem::new(
                    if self.mounted { "Mounted" } else { "Standby" },
                    if self.mounted {
                        BadgeTone::Success
                    } else {
                        BadgeTone::Neutral
                    },
                ),
                BadgeItem::new("External Slot Ready", BadgeTone::Info),
            ]),
            SurfaceBlock::key_value_grid(
                Some("Environment".to_owned()),
                vec![
                    KeyValueItem::new(
                        "Workspace",
                        self.workspace_root
                            .as_deref()
                            .unwrap_or("(no workspace open)"),
                    ),
                    KeyValueItem::new("Active Host", &self.active_host),
                    KeyValueItem::new("IPC Endpoint", &self.ipc_socket_path),
                    KeyValueItem::new(
                        "External Orchestration Slot",
                        format!("{SURFACE_EXTERNAL_SLOT_ID} (Ready)"),
                    )
                    .with_tone(BadgeTone::Success),
                ],
            ),
            SurfaceBlock::list(Some("Connected Surfaces".to_owned()), surface_items, false),
            SurfaceBlock::action_button("refresh", "Refresh Overview", BadgeTone::Neutral),
            SurfaceBlock::action_button(
                "inspect_slot",
                "Inspect External Slot",
                BadgeTone::Accent,
            ),
        ];

        SurfaceSnapshot::new(self.build_descriptor(), mount_state, self.revision, blocks)
            .with_metadata(json!({
                "last_action": self.last_action,
                "external_slot_id": SURFACE_EXTERNAL_SLOT_ID,
            }))
    }
}

/// Built-in `surface.external-slot` ("External Orchestration Port (Ready)").
///
/// Clean empty integration slot exposing the IPC/Socket hook point for a future
/// standalone Aexus-Orchestration application, with ZERO orchestration business
/// logic inside Aexus Code.
#[derive(Debug, Clone)]
pub struct ExternalSlotSurface {
    mounted: bool,
    revision: u64,
    ipc_socket_path: String,
    active_host: String,
}

impl Default for ExternalSlotSurface {
    fn default() -> Self {
        Self::new()
    }
}

impl ExternalSlotSurface {
    pub fn new() -> Self {
        Self {
            mounted: false,
            revision: 0,
            ipc_socket_path: default_ipc_socket_path(),
            active_host: "local".to_owned(),
        }
    }

    fn build_descriptor(&self) -> SurfaceDescriptor {
        SurfaceDescriptor {
            id: SurfaceId::new(SURFACE_EXTERNAL_SLOT_ID),
            title: "External Orchestration Port (Ready)".to_owned(),
            kind: "extension.slot".to_owned(),
            mounted: self.mounted,
            badge: Some("Slot Ready".to_owned()),
        }
    }
}

impl SurfacePort for ExternalSlotSurface {
    fn descriptor(&self) -> SurfaceDescriptor {
        self.build_descriptor()
    }

    fn on_mount(&mut self, ctx: &SurfaceContext) -> SurfaceResult<()> {
        self.mounted = true;
        self.ipc_socket_path = ctx.ipc_socket_path.clone();
        self.active_host = ctx.active_host.to_string();
        self.revision = self.revision.saturating_add(1);
        Ok(())
    }

    fn on_context_updated(&mut self, ctx: &SurfaceContext) {
        let new_host = ctx.active_host.to_string();
        let changed =
            self.ipc_socket_path != ctx.ipc_socket_path || self.active_host != new_host;
        self.ipc_socket_path = ctx.ipc_socket_path.clone();
        self.active_host = new_host;
        if self.mounted && changed {
            self.revision = self.revision.saturating_add(1);
        }
    }

    fn on_unmount(&mut self) -> SurfaceResult<()> {
        self.mounted = false;
        self.revision = self.revision.saturating_add(1);
        Ok(())
    }

    fn handle_action(&mut self, action_id: &str, _payload: Value) -> SurfaceResult<Value> {
        match action_id {
            "check_port" => {
                self.revision = self.revision.saturating_add(1);
                Ok(json!({
                    "ok": true,
                    "surface_id": SURFACE_EXTERNAL_SLOT_ID,
                    "attached": false,
                    "ready": true,
                    "ipc_socket_path": self.ipc_socket_path,
                    "protocol": "aexus-surface-ipc-v1",
                }))
            }
            "copy_hook_info" => {
                self.revision = self.revision.saturating_add(1);
                Ok(json!({
                    "ok": true,
                    "endpoint": self.ipc_socket_path,
                    "commands": [
                        "surface.list",
                        "surface.mount",
                        "surface.unmount",
                        "surface.dispatch_action",
                        "surface.snapshot"
                    ],
                }))
            }
            _ => Err(SurfaceError::UnknownAction {
                surface_id: SURFACE_EXTERNAL_SLOT_ID.to_owned(),
                action_id: action_id.to_owned(),
            }),
        }
    }

    fn snapshot(&self) -> SurfaceSnapshot {
        let mount_state = if self.mounted {
            SurfaceMountState::Mounted
        } else {
            SurfaceMountState::Unmounted
        };

        let blocks = vec![
            SurfaceBlock::heading(
                1,
                "External Orchestration Port (Ready)",
                Some(
                    "Clean empty mounting slot reserved for a future standalone orchestration client."
                        .to_owned(),
                ),
            ),
            SurfaceBlock::badge_strip(vec![
                BadgeItem::new("Zero Orchestration Coupling", BadgeTone::Success),
                BadgeItem::new("IPC Hook Ready", BadgeTone::Accent),
                BadgeItem::new("Unattached", BadgeTone::Neutral),
            ]),
            SurfaceBlock::empty_placeholder(
                "No External Orchestration App Connected",
                "This central viewport slot is ready to mount declarative SurfaceBlock streams from a standalone external application over local IPC.",
                Some(format!(
                    "Connect via {} using the surface.* IPC commands.",
                    self.ipc_socket_path
                )),
            ),
            SurfaceBlock::key_value_grid(
                Some("Integration Hook Point".to_owned()),
                vec![
                    KeyValueItem::new("Surface ID", SURFACE_EXTERNAL_SLOT_ID),
                    KeyValueItem::new("IPC Endpoint", &self.ipc_socket_path),
                    KeyValueItem::new("Active Host", &self.active_host),
                    KeyValueItem::new("Contract", "SurfacePort / SurfaceBlock (JSON)"),
                ],
            ),
            SurfaceBlock::markdown_note(
                Some("How External Surfaces Attach".to_owned()),
                "External apps project pure `SurfaceBlock` snapshots and receive `handle_action(action_id, payload)` callbacks through the Aexus Code IPC socket—without linking GPUI or embedding orchestration state in Aexus Code.",
            ),
            SurfaceBlock::action_button("check_port", "Check Port Readiness", BadgeTone::Accent),
            SurfaceBlock::action_button("copy_hook_info", "Inspect IPC Hook Spec", BadgeTone::Neutral),
        ];

        SurfaceSnapshot::new(self.build_descriptor(), mount_state, self.revision, blocks)
            .with_metadata(json!({
                "attached": false,
                "ipc_socket_path": self.ipc_socket_path,
            }))
    }
}
