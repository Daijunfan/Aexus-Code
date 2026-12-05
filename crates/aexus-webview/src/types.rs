//! Pure-Rust public types for `aexus-webview` (zero GPUI dependency).

use std::sync::atomic::{AtomicU32, Ordering};

use aexus_contract::SessionId;
use serde::{Deserialize, Serialize};

/// Logical pixel rectangle in GPUI window coordinates (top-left origin, Y-down).
#[derive(Copy, Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct WebviewViewportRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl WebviewViewportRect {
    pub const fn new(x: f32, y: f32, width: f32, height: f32) -> Self {
        Self {
            x,
            y,
            width,
            height,
        }
    }

    /// Returns true if the viewport has non-zero finite dimensions.
    #[inline]
    pub fn is_valid(&self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.height.is_finite()
            && self.width >= 1.0
            && self.height >= 1.0
    }

    /// Returns true if any coordinate or dimension differs from `other` by at least `threshold`.
    #[inline]
    pub fn differs_from(&self, other: &Self, threshold: f32) -> bool {
        (self.x - other.x).abs() >= threshold
            || (self.y - other.y).abs() >= threshold
            || (self.width - other.width).abs() >= threshold
            || (self.height - other.height).abs() >= threshold
    }
}

/// Viewport synchronization payload sent from GPUI layout prepaint to the native WebView host.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WebviewViewportSync {
    pub session_id: SessionId,
    pub rect: WebviewViewportRect,
    pub zoom: f32,
    pub visible: bool,
}

/// SSH transport metadata passed to `aexus-exthost` when opening a remote cloud session GUI WebView.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteHostTransport {
    pub host_id: String,
    pub alias: String,
    pub hostname: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proxy_jump: Option<String>,
    pub os: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
}

/// Lifecycle state of an extension-backed WebView session.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum WebviewSessionStatus {
    #[default]
    Idle,
    Loading,
    Ready {
        webview_id: String,
        extension_id: String,
    },
    Error(String),
}

impl WebviewSessionStatus {
    pub fn is_ready(&self) -> bool {
        matches!(self, Self::Ready { .. })
    }
}

/// Offscreen RGBA8 pixel capture of the currently visible native `WKWebView`.
#[derive(Clone, Debug, PartialEq)]
pub struct CapturedWebviewFrame {
    pub width_px: u32,
    pub height_px: u32,
    pub rect: WebviewViewportRect,
    pub rgba: Vec<u8>,
}

/// Host events emitted by `WebviewController` for GPUI / workbench consumption.
#[derive(Clone, Debug, PartialEq)]
pub enum WebviewHostEvent {
    StatusChanged {
        session_id: SessionId,
        status: WebviewSessionStatus,
    },
    TitleChanged {
        session_id: SessionId,
        title: String,
    },
    NativeSession {
        session_id: SessionId,
        native_id: String,
    },
    OpenFile {
        path: String,
        line: Option<u32>,
        column: Option<u32>,
    },
    OpenDiff {
        left_path: String,
        right_path: String,
        title: Option<String>,
    },
    OpenExternal {
        uri: String,
    },
    ShortcutForward {
        key: String,
        cmd: bool,
        shift: bool,
        alt: bool,
        ctrl: bool,
    },
    LogOutput {
        channel: String,
        level: String,
        text: String,
    },
}

/// Named GPUI overlay slots that must occlude native `WKWebView` layers while open.
#[repr(u32)]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash)]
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
}

/// Lock-free occlusion state tracker combining idempotent named overlay slots
/// with a refcounted dynamic context-menu counter.
///
/// Note: In the live GPUI workbench, `aexus_ui::state::OverlayOcclusionTracker` is the
/// authoritative runtime tracker wired to `WebviewController::set_occluded`; this type
/// preserves standalone crate-level slot/menu accounting compatibility.
#[derive(Debug, Default)]
pub struct OverlayOcclusion {
    slots: AtomicU32,
    dynamic_menus: AtomicU32,
}

impl OverlayOcclusion {
    pub const fn new() -> Self {
        Self {
            slots: AtomicU32::new(0),
            dynamic_menus: AtomicU32::new(0),
        }
    }

    /// Returns `true` when any named overlay slot or dynamic menu is active.
    #[inline]
    pub fn is_occluded(&self) -> bool {
        self.slots.load(Ordering::Acquire) != 0 || self.dynamic_menus.load(Ordering::Acquire) != 0
    }

    /// Sets or clears a named overlay slot. Returns `(was_occluded, is_now_occluded)`.
    pub fn set_slot(&self, slot: OverlaySlot, open: bool) -> (bool, bool) {
        let mask = slot as u32;
        let prev_slots = if open {
            self.slots.fetch_or(mask, Ordering::AcqRel)
        } else {
            self.slots.fetch_and(!mask, Ordering::AcqRel)
        };
        let menus = self.dynamic_menus.load(Ordering::Acquire);
        let next_slots = if open {
            prev_slots | mask
        } else {
            prev_slots & !mask
        };
        (prev_slots != 0 || menus != 0, next_slots != 0 || menus != 0)
    }

    /// Increments the dynamic context-menu count. Returns `(was_occluded, is_now_occluded)`.
    pub fn push_menu(&self) -> (bool, bool) {
        let prev_menus = self.dynamic_menus.fetch_add(1, Ordering::AcqRel);
        let slots = self.slots.load(Ordering::Acquire);
        (slots != 0 || prev_menus != 0, true)
    }

    /// Decrements the dynamic context-menu count (saturating at 0). Returns `(was_occluded, is_now_occluded)`.
    pub fn pop_menu(&self) -> (bool, bool) {
        let mut prev = self.dynamic_menus.load(Ordering::Acquire);
        loop {
            if prev == 0 {
                let slots = self.slots.load(Ordering::Acquire);
                return (slots != 0, slots != 0);
            }
            match self.dynamic_menus.compare_exchange_weak(
                prev,
                prev - 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    let slots = self.slots.load(Ordering::Acquire);
                    return (slots != 0 || prev != 0, slots != 0 || (prev - 1) != 0);
                }
                Err(actual) => prev = actual,
            }
        }
    }

    /// Clears all slots and dynamic menu counts.
    pub fn reset(&self) {
        self.slots.store(0, Ordering::Release);
        self.dynamic_menus.store(0, Ordering::Release);
    }
}

/// Normalizes a window/screen backing scale factor, falling back to `2.0` (Retina)
/// when unattached, zero, negative, or non-finite.
#[inline]
pub fn normalize_backing_scale(backing_scale: f64) -> f64 {
    if backing_scale.is_finite() && backing_scale >= 1.0 {
        backing_scale
    } else {
        2.0
    }
}

/// Snaps a logical coordinate or dimension `value` onto the physical Retina pixel grid
/// `(value * scale).round() / scale` for `backing_scale`.
#[inline]
pub fn snap_to_backing_pixels(value: f64, backing_scale: f64) -> f64 {
    let scale = normalize_backing_scale(backing_scale);
    (value * scale).round() / scale
}

/// Snaps a GPUI top-left [`WebviewViewportRect`] onto the physical Retina pixel grid
/// so both origin and trailing edges align to exact device pixels (`width >= 1.0, height >= 1.0`).
#[inline]
pub fn snap_viewport_rect_to_backing(
    rect: WebviewViewportRect,
    backing_scale: f64,
) -> WebviewViewportRect {
    let scale = normalize_backing_scale(backing_scale);
    let raw_x0 = f64::from(rect.x);
    let raw_y0 = f64::from(rect.y);
    let raw_w = f64::from(rect.width).max(1.0);
    let raw_h = f64::from(rect.height).max(1.0);

    let x0 = snap_to_backing_pixels(raw_x0, scale);
    let x1 = snap_to_backing_pixels(raw_x0 + raw_w, scale);
    let w = snap_to_backing_pixels((x1 - x0).max(1.0), scale).max(1.0);

    let y0 = snap_to_backing_pixels(raw_y0, scale);
    let y1 = snap_to_backing_pixels(raw_y0 + raw_h, scale);
    let h = snap_to_backing_pixels((y1 - y0).max(1.0), scale).max(1.0);

    WebviewViewportRect::new(x0 as f32, y0 as f32, w as f32, h as f32)
}

/// Converts a GPUI top-left (Y-down) viewport rect into AppKit `NSView` coordinates
/// `(x, y, width, height)`, respecting `[parent_view isFlipped]`.
///
/// When `is_flipped == false` (AppKit default, as in `GPUIView`), Y is flipped via
/// `parent_height - rect.y - rect.height`.
#[inline]
pub fn gpui_rect_to_appkit_rect(
    parent_height: f64,
    is_flipped: bool,
    rect: WebviewViewportRect,
) -> (f64, f64, f64, f64) {
    let x = f64::from(rect.x).round();
    let w = f64::from(rect.width).max(1.0).round();
    let h = f64::from(rect.height).max(1.0).round();
    let y = if is_flipped {
        f64::from(rect.y).round()
    } else {
        (parent_height - f64::from(rect.y) - f64::from(rect.height)).round()
    };
    (x, y, w, h)
}

/// Retina-aligned variant of [`gpui_rect_to_appkit_rect`] that snaps `(x, y, width, height)`
/// onto the host `NSWindow` physical pixel grid `(v * scale).round() / scale` (defaulting to
/// `2.0` when unattached), preventing CoreAnimation sub-pixel bilinear resampling blur while
/// preserving exact `0.5pt` (`1px` physical) Retina border alignment (`width >= 1.0, height >= 1.0`).
#[inline]
pub fn gpui_rect_to_appkit_rect_scaled(
    parent_height: f64,
    is_flipped: bool,
    rect: WebviewViewportRect,
    backing_scale: f64,
) -> (f64, f64, f64, f64) {
    let scale = normalize_backing_scale(backing_scale);
    let raw_x0 = f64::from(rect.x);
    let raw_y0 = f64::from(rect.y);
    let raw_w = f64::from(rect.width).max(1.0);
    let raw_h = f64::from(rect.height).max(1.0);

    let x = snap_to_backing_pixels(raw_x0, scale);
    let x1 = snap_to_backing_pixels(raw_x0 + raw_w, scale);
    let w = snap_to_backing_pixels((x1 - x).max(1.0), scale).max(1.0);

    let top = snap_to_backing_pixels(raw_y0, scale);
    let bottom = snap_to_backing_pixels(raw_y0 + raw_h, scale);
    let h = snap_to_backing_pixels((bottom - top).max(1.0), scale).max(1.0);

    let y = if is_flipped {
        top
    } else {
        let snapped_parent_h = snap_to_backing_pixels(parent_height, scale);
        snap_to_backing_pixels(snapped_parent_h - top - h, scale)
    };
    (x, y, w, h)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coordinate_flip_unflipped_and_flipped_parent() {
        let rect = WebviewViewportRect::new(260.0, 96.0, 820.0, 640.0);
        // Unflipped AppKit view (GPUIView default): y = 900 - 96 - 640 = 164
        assert_eq!(
            gpui_rect_to_appkit_rect(900.0, false, rect),
            (260.0, 164.0, 820.0, 640.0)
        );
        // Flipped view: y stays 96
        assert_eq!(
            gpui_rect_to_appkit_rect(900.0, true, rect),
            (260.0, 96.0, 820.0, 640.0)
        );
        // Clamps tiny sizes to at least 1x1 and rounds sub-pixels
        let sub = WebviewViewportRect::new(10.4, 20.6, 0.2, 0.0);
        assert_eq!(
            gpui_rect_to_appkit_rect(500.0, false, sub),
            (10.0, 479.0, 1.0, 1.0)
        );
    }

    #[test]
    fn retina_scaled_rect_snaps_to_physical_pixel_grid_without_blur() {
        // Fractional 0.33 / 0.5 coordinates snap cleanly onto 2x physical pixel boundaries (0.5pt steps)
        let frac = WebviewViewportRect::new(240.33, 63.5, 800.33, 600.5);
        let (x, y, w, h) = gpui_rect_to_appkit_rect_scaled(700.0, false, frac, 2.0);
        assert_eq!((x, y, w, h), (240.5, 36.0, 800.0, 600.5));
        for v in [x, y, w, h] {
            assert!(((v * 2.0) - (v * 2.0).round()).abs() < 1e-9);
        }
        assert!(w >= 1.0 && h >= 1.0);

        // Unattached / invalid scale factor defaults safely to 2.0x Retina
        assert_eq!(
            gpui_rect_to_appkit_rect_scaled(700.0, false, frac, 0.0),
            (240.5, 36.0, 800.0, 600.5)
        );
        assert_eq!(
            gpui_rect_to_appkit_rect_scaled(700.0, true, frac, f64::NAN),
            (240.5, 63.5, 800.0, 600.5)
        );

        // Tiny dimensions clamp safely to >= 1.0pt
        let tiny = WebviewViewportRect::new(12.26, 8.74, 0.1, 0.0);
        let (tx, ty, tw, th) = gpui_rect_to_appkit_rect_scaled(500.0, false, tiny, 2.0);
        assert_eq!((tx, ty, tw, th), (12.5, 490.5, 1.0, 1.0));
    }

    #[test]
    fn viewport_rect_diff_threshold() {
        let a = WebviewViewportRect::new(100.0, 50.0, 800.0, 600.0);
        let b = WebviewViewportRect::new(100.2, 50.3, 800.4, 600.1);
        assert!(!a.differs_from(&b, 0.5));
        let c = WebviewViewportRect::new(100.6, 50.0, 800.0, 600.0);
        assert!(a.differs_from(&c, 0.5));
        assert!(a.is_valid());
        assert!(!WebviewViewportRect::new(0.0, 0.0, 0.0, 100.0).is_valid());
    }

    #[test]
    fn overlay_occlusion_state_transitions_are_idempotent_and_safe() {
        let occ = OverlayOcclusion::new();
        assert!(!occ.is_occluded());

        // Setting same slot twice is idempotent and does not leak on clear
        assert_eq!(occ.set_slot(OverlaySlot::OmniJump, true), (false, true));
        assert_eq!(occ.set_slot(OverlaySlot::OmniJump, true), (true, true));
        assert!(occ.is_occluded());

        // Overlapping slot keeps occlusion active until both clear
        assert_eq!(
            occ.set_slot(OverlaySlot::WorkbenchOverlay, true),
            (true, true)
        );
        assert_eq!(occ.set_slot(OverlaySlot::OmniJump, false), (true, true));
        assert!(occ.is_occluded());
        assert_eq!(
            occ.set_slot(OverlaySlot::WorkbenchOverlay, false),
            (true, false)
        );
        assert!(!occ.is_occluded());

        // Dynamic context menus nest and saturate safely at 0
        assert_eq!(occ.push_menu(), (false, true));
        assert_eq!(occ.push_menu(), (true, true));
        assert_eq!(occ.pop_menu(), (true, true));
        assert_eq!(occ.pop_menu(), (true, false));
        assert_eq!(occ.pop_menu(), (false, false));
        assert!(!occ.is_occluded());
    }
}
