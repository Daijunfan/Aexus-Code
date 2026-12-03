//! Registry and lifecycle manager (`SurfaceHost`) for central viewport surfaces.

use std::collections::HashMap;

use aexus_contract::{SurfaceDescriptor, SurfaceId, SurfaceMountState};
use serde_json::Value;

use crate::builtins::{ExternalSlotSurface, WelcomeSurface};
use crate::error::{SurfaceError, SurfaceResult};
use crate::port::{SurfaceContext, SurfacePort, SurfaceSnapshot};

struct SurfaceEntry {
    port: Box<dyn SurfacePort>,
    mount_state: SurfaceMountState,
}

/// Manages registered [`SurfacePort`] implementations and central viewport mounting.
pub struct SurfaceHost {
    order: Vec<SurfaceId>,
    entries: HashMap<SurfaceId, SurfaceEntry>,
    active_surface: Option<SurfaceId>,
    context: SurfaceContext,
}

impl Default for SurfaceHost {
    fn default() -> Self {
        Self::new()
    }
}

impl SurfaceHost {
    /// Creates an empty `SurfaceHost` with default context.
    pub fn new() -> Self {
        Self {
            order: Vec::new(),
            entries: HashMap::new(),
            active_surface: None,
            context: SurfaceContext::default(),
        }
    }

    /// Creates an empty `SurfaceHost` using the provided base [`SurfaceContext`].
    pub fn with_context(context: SurfaceContext) -> Self {
        Self {
            order: Vec::new(),
            entries: HashMap::new(),
            active_surface: None,
            context,
        }
    }

    /// Creates a `SurfaceHost` pre-populated with the built-in foundation surfaces
    /// (`surface.welcome` and `surface.external-slot`).
    pub fn with_builtins() -> Self {
        let mut host = Self::new();
        host.register_builtins();
        host
    }

    /// Creates a `SurfaceHost` with custom context and pre-populated built-in surfaces.
    pub fn with_builtins_and_context(context: SurfaceContext) -> Self {
        let mut host = Self::with_context(context);
        host.register_builtins();
        host
    }

    /// Registers the two lightweight built-in foundation surfaces.
    pub fn register_builtins(&mut self) {
        let _ = self.register(Box::new(WelcomeSurface::new()));
        let _ = self.register(Box::new(ExternalSlotSurface::new()));
    }

    fn propagate_context(&mut self) {
        self.context.registered_surfaces = self.list();
        for entry in self.entries.values_mut() {
            entry.port.on_context_updated(&self.context);
        }
    }

    /// Updates the host context used on subsequent `mount` calls and propagates the updated
    /// environment to all registered surfaces.
    pub fn set_context(&mut self, context: SurfaceContext) {
        self.context = context;
        self.propagate_context();
    }

    /// Updates the active IPC socket path in the host context and propagates it live to
    /// all registered surfaces (mounted or unmounted).
    pub fn set_ipc_socket_path(&mut self, socket_path: impl Into<String>) {
        self.context.ipc_socket_path = socket_path.into();
        self.propagate_context();
    }

    /// Returns the base host context.
    pub fn context(&self) -> &SurfaceContext {
        &self.context
    }

    /// Registers a new surface port. Fails if a surface with the same ID is already registered.
    pub fn register(&mut self, mut surface: Box<dyn SurfacePort>) -> SurfaceResult<SurfaceDescriptor> {
        let mut descriptor = surface.descriptor();
        let id = descriptor.id.clone();
        if self.entries.contains_key(&id) {
            return Err(SurfaceError::AlreadyRegistered(id.to_string()));
        }
        surface.on_context_updated(&self.context);
        descriptor.mounted = false;
        self.order.push(id.clone());
        self.entries.insert(
            id,
            SurfaceEntry {
                port: surface,
                mount_state: SurfaceMountState::Unmounted,
            },
        );
        self.propagate_context();
        Ok(descriptor)
    }

    /// Unregisters a surface port, unmounting it cleanly first if currently mounted.
    pub fn unregister(&mut self, id: &SurfaceId) -> SurfaceResult<()> {
        if !self.entries.contains_key(id) {
            return Err(SurfaceError::NotFound(id.to_string()));
        }

        if self.is_mounted(id) {
            self.unmount(id)?;
        }

        self.entries.remove(id);
        self.order.retain(|existing| existing != id);
        if self.active_surface.as_ref() == Some(id) {
            self.active_surface = None;
        }
        self.propagate_context();
        Ok(())
    }

    /// Lists all registered surfaces in deterministic registration order with live `mounted` state.
    pub fn list(&self) -> Vec<SurfaceDescriptor> {
        self.order
            .iter()
            .filter_map(|id| {
                self.entries.get(id).map(|entry| {
                    let mut desc = entry.port.descriptor();
                    desc.mounted = entry.mount_state == SurfaceMountState::Mounted;
                    desc
                })
            })
            .collect()
    }

    /// Mounts the specified surface into the central viewport and returns its fresh snapshot.
    ///
    /// If another surface is currently active, it is cleanly unmounted first so the
    /// central viewport always has at most one active surface.
    pub fn mount(&mut self, id: &SurfaceId) -> SurfaceResult<SurfaceSnapshot> {
        if !self.entries.contains_key(id) {
            return Err(SurfaceError::NotFound(id.to_string()));
        }

        if self.active_surface.as_ref() == Some(id) && self.is_mounted(id) {
            self.propagate_context();
            return self
                .snapshot(id)
                .ok_or_else(|| SurfaceError::NotFound(id.to_string()));
        }

        if let Some(prev_id) = self.active_surface.clone()
            && &prev_id != id
            && self.is_mounted(&prev_id)
        {
            self.unmount(&prev_id)?;
        }

        let mut mount_ctx = self.context.clone();
        let mut surfaces = self.list();
        for desc in &mut surfaces {
            desc.mounted = &desc.id == id;
        }
        mount_ctx.registered_surfaces = surfaces;

        let mount_res = {
            let entry = self
                .entries
                .get_mut(id)
                .ok_or_else(|| SurfaceError::NotFound(id.to_string()))?;
            entry.port.on_mount(&mount_ctx)
        };

        match mount_res {
            Ok(()) => {
                if let Some(entry) = self.entries.get_mut(id) {
                    entry.mount_state = SurfaceMountState::Mounted;
                }
                self.active_surface = Some(id.clone());
                self.propagate_context();
                self.snapshot(id)
                    .ok_or_else(|| SurfaceError::NotFound(id.to_string()))
            }
            Err(err) => {
                if let Some(entry) = self.entries.get_mut(id) {
                    entry.mount_state = SurfaceMountState::Error;
                }
                if self.active_surface.as_ref() == Some(id) {
                    self.active_surface = None;
                }
                self.propagate_context();
                Err(err)
            }
        }
    }

    /// Unmounts the specified surface and clears `active_surface` if it was active.
    pub fn unmount(&mut self, id: &SurfaceId) -> SurfaceResult<()> {
        let unmount_res = {
            let entry = self
                .entries
                .get_mut(id)
                .ok_or_else(|| SurfaceError::NotFound(id.to_string()))?;

            if entry.mount_state != SurfaceMountState::Mounted {
                return Err(SurfaceError::NotMounted(id.to_string()));
            }

            entry.port.on_unmount()
        };

        match unmount_res {
            Ok(()) => {
                if let Some(entry) = self.entries.get_mut(id) {
                    entry.mount_state = SurfaceMountState::Unmounted;
                }
                if self.active_surface.as_ref() == Some(id) {
                    self.active_surface = None;
                }
                self.propagate_context();
                Ok(())
            }
            Err(err) => {
                if let Some(entry) = self.entries.get_mut(id) {
                    entry.mount_state = SurfaceMountState::Error;
                }
                if self.active_surface.as_ref() == Some(id) {
                    self.active_surface = None;
                }
                self.propagate_context();
                Err(err)
            }
        }
    }

    /// Returns the currently active (mounted) surface identifier, if any.
    pub fn active_surface(&self) -> Option<&SurfaceId> {
        self.active_surface.as_ref()
    }

    /// Returns the snapshot of the currently active surface, if any.
    pub fn active_snapshot(&self) -> Option<SurfaceSnapshot> {
        let active_id = self.active_surface.as_ref()?;
        self.snapshot(active_id)
    }

    /// Dispatches an action to the target surface.
    pub fn dispatch_action(
        &mut self,
        id: &SurfaceId,
        action_id: &str,
        payload: Value,
    ) -> SurfaceResult<Value> {
        let entry = self
            .entries
            .get_mut(id)
            .ok_or_else(|| SurfaceError::NotFound(id.to_string()))?;
        entry.port.handle_action(action_id, payload)
    }

    /// Returns a declarative snapshot for the specified surface, if registered.
    pub fn snapshot(&self, id: &SurfaceId) -> Option<SurfaceSnapshot> {
        let entry = self.entries.get(id)?;
        let mut snapshot = entry.port.snapshot();
        snapshot.mount_state = entry.mount_state;
        snapshot.descriptor.mounted = entry.mount_state == SurfaceMountState::Mounted;
        Some(snapshot)
    }

    /// Returns the current [`SurfaceMountState`] of a registered surface.
    pub fn mount_state(&self, id: &SurfaceId) -> Option<SurfaceMountState> {
        self.entries.get(id).map(|entry| entry.mount_state)
    }

    /// Returns `true` if the surface exists and is currently mounted.
    pub fn is_mounted(&self, id: &SurfaceId) -> bool {
        self.mount_state(id) == Some(SurfaceMountState::Mounted)
    }
}
