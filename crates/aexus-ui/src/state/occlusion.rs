//! Leak-proof atomic [`OverlayOcclusionTracker`] preventing native macOS `WKWebView`
//! subviews from bleeding over GPUI overlays, modals, popovers, and context menus.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, RwLock};

use gpui::Global;

/// Callback invoked synchronously whenever aggregate occlusion transitions `false <-> true`.
pub type OcclusionChangeCallback = Arc<dyn Fn(bool) + Send + Sync>;

/// Named idempotent overlay slots tracked by [`OverlayOcclusionTracker`].
///
/// Using a bitmask guarantees double-setting a slot can never leak occlusion state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u32)]
pub enum OverlaySlot {
    WorkbenchOverlay = 1 << 0,
    OmniJump = 1 << 1,
    DirtyCloseModal = 1 << 2,
    TabContextMenu = 1 << 3,
    EditorMoreMenu = 1 << 4,
    ProjectSwitcher = 1 << 5,
    SettingsMenu = 1 << 6,
    TerminalGridPopover = 1 << 7,
    CloudHostsDrawer = 1 << 8,
    AgentHeaderMenu = 1 << 9,
    SidebarPopover = 1 << 10,
    RightSidebarMenu = 1 << 11,
}

impl OverlaySlot {
    #[inline]
    pub const fn bit(self) -> u32 {
        self as u32
    }
}

/// Zero-lock atomic occlusion tracker shared across all workbench views and `ContextMenuNav`s.
pub struct OverlayOcclusionTracker {
    slots: AtomicU32,
    dynamic_menus: AtomicU32,
    on_change: RwLock<Option<OcclusionChangeCallback>>,
}

impl Default for OverlayOcclusionTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Debug for OverlayOcclusionTracker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OverlayOcclusionTracker")
            .field("slots", &self.slots.load(Ordering::Acquire))
            .field("dynamic_menus", &self.dynamic_menus.load(Ordering::Acquire))
            .field("occluded", &self.is_occluded())
            .finish()
    }
}

impl OverlayOcclusionTracker {
    pub fn new() -> Self {
        Self {
            slots: AtomicU32::new(0),
            dynamic_menus: AtomicU32::new(0),
            on_change: RwLock::new(None),
        }
    }

    /// Returns `true` if ANY named overlay slot OR dynamic context menu is currently open.
    #[inline]
    pub fn is_occluded(&self) -> bool {
        self.slots.load(Ordering::Acquire) != 0 || self.dynamic_menus.load(Ordering::Acquire) != 0
    }

    /// Returns the raw bitmask of active named [`OverlaySlot`]s.
    #[inline]
    pub fn active_slots_mask(&self) -> u32 {
        self.slots.load(Ordering::Acquire)
    }

    /// Returns the current count of open dynamic context menus.
    #[inline]
    pub fn dynamic_menu_count(&self) -> u32 {
        self.dynamic_menus.load(Ordering::Acquire)
    }

    /// Registers (or clears) a synchronous callback fired whenever `is_occluded()` changes.
    pub fn set_on_change(&self, cb: Option<OcclusionChangeCallback>) {
        if let Ok(mut guard) = self.on_change.write() {
            *guard = cb;
        }
    }

    /// Idempotently sets or clears a named [`OverlaySlot`], firing `on_change` on edge transitions.
    pub fn set_slot(&self, slot: OverlaySlot, open: bool) {
        let bit = slot.bit();
        let prev_menus = self.dynamic_menus.load(Ordering::Acquire);
        let prev_slots = if open {
            self.slots.fetch_or(bit, Ordering::AcqRel)
        } else {
            self.slots.fetch_and(!bit, Ordering::AcqRel)
        };
        let next_slots = if open {
            prev_slots | bit
        } else {
            prev_slots & !bit
        };
        let was_occluded = prev_slots != 0 || prev_menus != 0;
        let now_occluded = next_slots != 0 || self.dynamic_menus.load(Ordering::Acquire) != 0;
        if was_occluded != now_occluded {
            self.fire_on_change(now_occluded);
        }
    }

    /// Increments the active dynamic context-menu count (called by `ContextMenuNav` on open).
    pub fn inc_menu(&self) {
        let prev_menus = self.dynamic_menus.fetch_add(1, Ordering::AcqRel);
        if prev_menus == 0 && self.slots.load(Ordering::Acquire) == 0 {
            self.fire_on_change(true);
        }
    }

    /// Decrements the active dynamic context-menu count (called by `ContextMenuNav` on close/Drop).
    /// Saturates cleanly at 0 so mismatched calls can never underflow.
    pub fn dec_menu(&self) {
        let mut cur = self.dynamic_menus.load(Ordering::Acquire);
        loop {
            if cur == 0 {
                return;
            }
            match self.dynamic_menus.compare_exchange_weak(
                cur,
                cur - 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(prev) => {
                    if prev == 1 && self.slots.load(Ordering::Acquire) == 0 {
                        self.fire_on_change(false);
                    }
                    return;
                }
                Err(actual) => cur = actual,
            }
        }
    }

    fn fire_on_change(&self, occluded: bool) {
        let cb = self.on_change.read().ok().and_then(|g| g.clone());
        if let Some(cb) = cb {
            cb(occluded);
        }
    }
}

/// GPUI `App` global allowing every `ContextMenuNav::new(cx)` across all views (including
/// sidebars, editors, terminals, and chrome) to auto-attach to the workbench's tracker.
pub struct OverlayOcclusionGlobal(pub Arc<OverlayOcclusionTracker>);

impl Global for OverlayOcclusionGlobal {}
