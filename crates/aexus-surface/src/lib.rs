//! Zero-coupling extensible `SurfacePort` / `SurfaceHost` mounting contract.
//!
//! Pure Rust domain crate with zero GPUI imports. Built-in and future external
//! central-viewport surfaces implement [`SurfacePort`] and project declarative
//! [`SurfaceBlock`] view models via [`SurfaceSnapshot`].

pub mod blocks;
pub mod builtins;
pub mod error;
pub mod host;
pub mod port;

pub const CRATE_NAME: &str = "aexus-surface";

pub use aexus_contract::{SurfaceDescriptor, SurfaceId, SurfaceMountState};
pub use blocks::{BadgeItem, BadgeTone, KeyValueItem, ListItem, SurfaceBlock};
pub use builtins::{
    ExternalSlotSurface, SURFACE_EXTERNAL_SLOT_ID, SURFACE_WELCOME_ID, WelcomeSurface,
};
pub use error::{SurfaceError, SurfaceResult};
pub use host::SurfaceHost;
pub use port::{SurfaceContext, SurfacePort, SurfaceSnapshot};

#[cfg(test)]
mod tests {
    use super::*;
    use aexus_contract::HostId;
    use serde_json::{Value, json};

    struct CounterSurface {
        id: SurfaceId,
        mounted: bool,
        mount_count: u32,
        unmount_count: u32,
        count: i64,
    }

    impl CounterSurface {
        fn new(id: &str) -> Self {
            Self {
                id: SurfaceId::new(id),
                mounted: false,
                mount_count: 0,
                unmount_count: 0,
                count: 0,
            }
        }
    }

    impl SurfacePort for CounterSurface {
        fn descriptor(&self) -> SurfaceDescriptor {
            SurfaceDescriptor {
                id: self.id.clone(),
                title: "Counter Test Surface".to_owned(),
                kind: "test.counter".to_owned(),
                mounted: self.mounted,
                badge: Some(format!("count={}", self.count)),
            }
        }

        fn on_mount(&mut self, _ctx: &SurfaceContext) -> SurfaceResult<()> {
            self.mounted = true;
            self.mount_count += 1;
            Ok(())
        }

        fn on_unmount(&mut self) -> SurfaceResult<()> {
            self.mounted = false;
            self.unmount_count += 1;
            Ok(())
        }

        fn handle_action(&mut self, action_id: &str, payload: Value) -> SurfaceResult<Value> {
            match action_id {
                "increment" => {
                    let delta = payload.get("delta").and_then(Value::as_i64).unwrap_or(1);
                    self.count += delta;
                    Ok(json!({ "count": self.count }))
                }
                _ => Err(SurfaceError::UnknownAction {
                    surface_id: self.id.to_string(),
                    action_id: action_id.to_owned(),
                }),
            }
        }

        fn snapshot(&self) -> SurfaceSnapshot {
            let state = if self.mounted {
                SurfaceMountState::Mounted
            } else {
                SurfaceMountState::Unmounted
            };
            SurfaceSnapshot::new(
                self.descriptor(),
                state,
                u64::from(self.mount_count + self.unmount_count),
                vec![
                    SurfaceBlock::heading(1, "Counter", None),
                    SurfaceBlock::key_value_grid(
                        None,
                        vec![
                            KeyValueItem::new("Count", self.count.to_string()),
                            KeyValueItem::new("Mounts", self.mount_count.to_string()),
                        ],
                    ),
                ],
            )
        }
    }

    #[test]
    fn surface_blocks_roundtrip_json() {
        let blocks = vec![
            SurfaceBlock::heading(1, "Overview", Some("Subtitle".to_owned())),
            SurfaceBlock::key_value_grid(
                Some("Meta".to_owned()),
                vec![KeyValueItem::new("Host", "local").with_tone(BadgeTone::Info)],
            ),
            SurfaceBlock::list(
                Some("Items".to_owned()),
                vec![
                    ListItem::new("First")
                        .with_id("item-1")
                        .with_secondary("Detail")
                        .with_badge(BadgeItem::new("OK", BadgeTone::Success))
                        .with_action("open"),
                ],
                true,
            ),
            SurfaceBlock::badge_strip(vec![BadgeItem::new("Ready", BadgeTone::Accent)]),
            SurfaceBlock::markdown_note(Some("Note".to_owned()), "**Hello** `world`"),
            SurfaceBlock::action_button("run", "Run", BadgeTone::Warning),
            SurfaceBlock::empty_placeholder(
                "Empty",
                "Nothing connected",
                Some("Attach via IPC".to_owned()),
            ),
        ];

        let encoded = serde_json::to_string(&blocks).expect("serialize blocks");
        let decoded: Vec<SurfaceBlock> = serde_json::from_str(&encoded).expect("deserialize blocks");
        assert_eq!(blocks, decoded);
    }

    #[test]
    fn host_registers_mounts_switches_and_unmounts_builtins() {
        let ctx = SurfaceContext::new(Some("/tmp/demo".to_owned()), HostId::local())
            .with_ipc_socket_path("/tmp/aexus-test.sock");
        let mut host = SurfaceHost::with_builtins_and_context(ctx);

        let listed = host.list();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id.as_str(), SURFACE_WELCOME_ID);
        assert_eq!(listed[1].id.as_str(), SURFACE_EXTERNAL_SLOT_ID);
        assert!(!listed[0].mounted);
        assert!(!listed[1].mounted);
        assert!(host.active_surface().is_none());

        // Mount welcome surface
        let welcome_id = SurfaceId::new(SURFACE_WELCOME_ID);
        let slot_id = SurfaceId::new(SURFACE_EXTERNAL_SLOT_ID);

        let welcome_snap = host.mount(&welcome_id).expect("mount welcome");
        assert_eq!(welcome_snap.mount_state, SurfaceMountState::Mounted);
        assert!(welcome_snap.descriptor.mounted);
        assert_eq!(host.active_surface(), Some(&welcome_id));
        assert!(host.is_mounted(&welcome_id));
        assert!(!host.is_mounted(&slot_id));

        // Dispatch action on welcome surface
        let ping_res = host
            .dispatch_action(&welcome_id, "ping", json!({"hello": "world"}))
            .expect("ping action");
        assert_eq!(ping_res["pong"], json!(true));
        assert_eq!(ping_res["echo"]["hello"], json!("world"));

        // Mounting external-slot cleanly unmounts welcome first
        let slot_snap = host.mount(&slot_id).expect("mount external slot");
        assert_eq!(slot_snap.mount_state, SurfaceMountState::Mounted);
        assert_eq!(host.active_surface(), Some(&slot_id));
        assert!(!host.is_mounted(&welcome_id));
        assert!(host.is_mounted(&slot_id));

        // Check external slot action returns IPC hook path
        let check_res = host
            .dispatch_action(&slot_id, "check_port", Value::Null)
            .expect("check_port action");
        assert_eq!(check_res["ready"], json!(true));
        assert_eq!(check_res["attached"], json!(false));
        assert_eq!(check_res["ipc_socket_path"], json!("/tmp/aexus-test.sock"));

        // Unmount external-slot
        host.unmount(&slot_id).expect("unmount external slot");
        assert!(host.active_surface().is_none());
        assert!(!host.is_mounted(&slot_id));

        // Unmounting again returns NotMounted
        assert_eq!(
            host.unmount(&slot_id),
            Err(SurfaceError::NotMounted(SURFACE_EXTERNAL_SLOT_ID.to_owned()))
        );
    }

    #[test]
    fn host_register_duplicate_and_unregister_mounted_surface() {
        let mut host = SurfaceHost::new();
        let id = SurfaceId::new("surface.counter");

        host.register(Box::new(CounterSurface::new("surface.counter")))
            .expect("register counter");
        assert_eq!(
            host.register(Box::new(CounterSurface::new("surface.counter"))),
            Err(SurfaceError::AlreadyRegistered(
                "surface.counter".to_owned()
            ))
        );

        host.mount(&id).expect("mount counter");
        let res = host
            .dispatch_action(&id, "increment", json!({"delta": 5}))
            .expect("increment");
        assert_eq!(res["count"], json!(5));

        let snap = host.snapshot(&id).expect("snapshot exists");
        assert_eq!(snap.mount_state, SurfaceMountState::Mounted);
        assert_eq!(snap.descriptor.badge.as_deref(), Some("count=5"));

        // Unregistering a mounted surface cleanly unmounts it and clears active_surface
        host.unregister(&id).expect("unregister");
        assert!(host.active_surface().is_none());
        assert!(host.snapshot(&id).is_none());
        assert_eq!(
            host.mount(&id),
            Err(SurfaceError::NotFound("surface.counter".to_owned()))
        );
    }

    #[test]
    fn unknown_action_returns_typed_error() {
        let mut host = SurfaceHost::with_builtins();
        let welcome_id = SurfaceId::new(SURFACE_WELCOME_ID);
        let err = host
            .dispatch_action(&welcome_id, "does_not_exist", Value::Null)
            .expect_err("unknown action should fail");
        assert_eq!(
            err,
            SurfaceError::UnknownAction {
                surface_id: SURFACE_WELCOME_ID.to_owned(),
                action_id: "does_not_exist".to_owned(),
            }
        );
    }

    #[test]
    fn custom_ipc_socket_path_propagates_to_external_slot_snapshot() {
        let slot_id = SurfaceId::new(SURFACE_EXTERNAL_SLOT_ID);

        // 1. Custom socket path in initial context is reflected even before mount.
        let ctx = SurfaceContext::new(Some("/tmp/ws".to_owned()), HostId::local())
            .with_ipc_socket_path("/tmp/custom-initial.sock");
        let mut host = SurfaceHost::with_builtins_and_context(ctx);
        let pre_mount = host.snapshot(&slot_id).expect("external slot exists");
        assert_eq!(
            pre_mount.metadata["ipc_socket_path"],
            json!("/tmp/custom-initial.sock")
        );

        // 2. Updating socket path live via `set_ipc_socket_path` updates snapshot metadata
        //    both when mounted and unmounted.
        host.mount(&slot_id).expect("mount external slot");
        host.set_ipc_socket_path("/tmp/aexus-e2e-live.sock");
        let live_snap = host.snapshot(&slot_id).expect("external slot snapshot");
        assert_eq!(
            live_snap.metadata["ipc_socket_path"],
            json!("/tmp/aexus-e2e-live.sock")
        );
        let check_res = host
            .dispatch_action(&slot_id, "check_port", Value::Null)
            .expect("check_port");
        assert_eq!(
            check_res["ipc_socket_path"],
            json!("/tmp/aexus-e2e-live.sock")
        );
    }

    #[test]
    fn mounted_welcome_surface_syncs_live_registrations_and_idempotent_remount() {
        let mut host = SurfaceHost::with_builtins();
        let welcome_id = SurfaceId::new(SURFACE_WELCOME_ID);

        let snap1 = host.mount(&welcome_id).expect("mount welcome");
        let rev1 = snap1.revision;
        assert_eq!(rev1, 1);

        // Idempotent remount of already-mounted surface does not double-fire on_mount
        let snap_same = host.mount(&welcome_id).expect("idempotent mount");
        assert_eq!(snap_same.revision, rev1);

        // Registering a new surface while welcome is mounted updates Connected Surfaces & bumps revision
        let counter_id = SurfaceId::new("surface.live-counter");
        host.register(Box::new(CounterSurface::new("surface.live-counter")))
            .expect("register counter");

        let snap2 = host.snapshot(&welcome_id).expect("welcome snapshot");
        assert!(snap2.revision > rev1);
        let refresh = host
            .dispatch_action(&welcome_id, "refresh", Value::Null)
            .expect("refresh welcome");
        assert_eq!(refresh["connected_surfaces"], json!(3));

        // Unregistering updates Connected Surfaces back to 2
        host.unregister(&counter_id).expect("unregister counter");
        let refresh2 = host
            .dispatch_action(&welcome_id, "refresh", Value::Null)
            .expect("refresh welcome after unregister");
        assert_eq!(refresh2["connected_surfaces"], json!(2));
    }
}
