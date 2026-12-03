//! Panel layout mutations (Structural Fix #2), layout presets, Left Activity Bar views,
//! and live `UiInspectSnapshot` assembly for `app inspect` / `--visual-harness`.

use std::collections::HashMap;

use aexus_contract::{
    AppLayoutState, CenterViewKind, DocumentId, LayoutPreset, PanelId, SessionId,
    UiInspectSnapshot, WorkbenchMode, WorkspaceId,
};
use aexus_design::{
    clamp_bottom_panel_height_zoomed, clamp_left_sidebar_width_zoomed,
    clamp_right_panel_manual_width_zoomed, compute_initial_right_panel_width_zoomed,
};

use super::context::{ACTIVITY_BAR_VISIBLE_PREF_KEY, WorkbenchContext};
use super::navigation::CenterTabEntry;
use super::signals::{LeftAdeView, LeftIdeView, UiRefreshEvent};

impl WorkbenchContext {
    // -------------------------------------------------------------------------
    // Layout & Panel Geometry
    // -------------------------------------------------------------------------

    /// Returns a cloned snapshot of the current [`AppLayoutState`].
    pub fn layout_state(&self) -> AppLayoutState {
        self.layout.read().map(|l| l.clone()).unwrap_or_default()
    }

    /// Mutates [`AppLayoutState`] atomically, bumps `LayoutEpoch`, persists asynchronously,
    /// and notifies `UiRefreshEvent::LayoutChanged`.
    pub fn update_layout<F, R>(&self, f: F) -> R
    where
        F: FnOnce(&mut AppLayoutState) -> R,
    {
        let result = {
            let mut guard = self
                .layout
                .write()
                .expect("AppLayoutState RwLock poisoned");
            let out = f(&mut guard);
            guard.bump_epoch();
            out
        };
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::LayoutChanged);
        result
    }

    /// Toggles Left / Bottom / Right panel visibility in the active mode's `ModeLayoutMemory`,
    /// applying Structural Fix #2 against the current recorded window width.
    pub fn toggle_panel(&self, panel: PanelId) {
        let (window_w, _) = self.window_size();
        self.toggle_panel_for_window(panel, window_w);
    }

    /// Toggles Left / Bottom / Right panel visibility with an explicit `window_width_px`.
    pub fn toggle_panel_for_window(&self, panel: PanelId, window_width_px: f32) {
        let zoom = self.zoom_level();
        if let Ok(mut layout) = self.layout.write() {
            let mem = layout.active_memory_mut();
            match panel {
                PanelId::Left => mem.left_open = !mem.left_open,
                PanelId::Bottom => mem.bottom_open = !mem.bottom_open,
                PanelId::Right => {
                    let opening = !mem.right_open;
                    mem.right_open = opening;
                    if opening {
                        mem.right_width = compute_initial_right_panel_width_zoomed(
                            window_width_px,
                            Some(mem.right_width),
                            mem.right_user_resized,
                            zoom,
                        );
                    }
                }
            }
            layout.bump_epoch();
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    /// Explicitly opens or closes a panel (applying Structural Fix #2 when opening `PanelId::Right`).
    pub fn set_panel_open(&self, panel: PanelId, open: bool) {
        let (window_w, _) = self.window_size();
        let zoom = self.zoom_level();
        let changed = if let Ok(mut layout) = self.layout.write() {
            let mem = layout.active_memory_mut();
            let did_change = match panel {
                PanelId::Left => {
                    let c = mem.left_open != open;
                    mem.left_open = open;
                    c
                }
                PanelId::Bottom => {
                    let c = mem.bottom_open != open;
                    mem.bottom_open = open;
                    c
                }
                PanelId::Right => {
                    let c = mem.right_open != open;
                    mem.right_open = open;
                    if open && c {
                        mem.right_width = compute_initial_right_panel_width_zoomed(
                            window_w,
                            Some(mem.right_width),
                            mem.right_user_resized,
                            zoom,
                        );
                    }
                    c
                }
            };
            if did_change {
                layout.bump_epoch();
            }
            did_change
        } else {
            false
        };
        if changed {
            self.persist_layout();
            self.notify_ui(UiRefreshEvent::LayoutChanged);
        }
    }

    /// Updates the width of `PanelId::Left` or `PanelId::Right`, clamping safely against current
    /// window width & zoom and recording `right_user_resized` when manually dragged.
    pub fn set_panel_width(&self, panel: PanelId, width_px: f32, user_resized: bool) {
        let (window_w, _) = self.window_size();
        let zoom = self.zoom_level();
        if let Ok(mut layout) = self.layout.write() {
            let mem = layout.active_memory_mut();
            match panel {
                PanelId::Left => {
                    mem.left_width = clamp_left_sidebar_width_zoomed(width_px, window_w, zoom);
                }
                PanelId::Right => {
                    mem.right_width =
                        clamp_right_panel_manual_width_zoomed(width_px, window_w, zoom);
                    if user_resized {
                        mem.right_user_resized = true;
                    }
                }
                PanelId::Bottom => return,
            }
            layout.bump_epoch();
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    /// Updates the height of `PanelId::Bottom`, clamping safely against current window height & zoom.
    pub fn set_panel_height(&self, panel: PanelId, height_px: f32) {
        if panel != PanelId::Bottom {
            return;
        }
        let (_, window_h) = self.window_size();
        let zoom = self.zoom_level();
        if let Ok(mut layout) = self.layout.write() {
            let mem = layout.active_memory_mut();
            mem.bottom_height = clamp_bottom_panel_height_zoomed(height_px, window_h, zoom);
            layout.bump_epoch();
        }
        self.persist_layout();
        self.notify_ui(UiRefreshEvent::LayoutChanged);
    }

    /// Applies one of the 4 built-in [`LayoutPreset`] configurations cleanly.
    pub fn apply_layout_preset(&self, preset: LayoutPreset) {
        let (window_w, _) = self.window_size();
        let zoom = self.zoom_level();
        self.update_layout(|layout| match preset {
            LayoutPreset::Preset1 => {
                layout.mode = WorkbenchMode::Ide;
                let mem = layout.active_memory_mut();
                mem.left_open = true;
                mem.bottom_open = false;
                mem.right_open = false;
                mem.active_center_view = CenterViewKind::Editor;
            }
            LayoutPreset::Preset2 => {
                layout.mode = WorkbenchMode::Ade;
                let mem = layout.active_memory_mut();
                mem.left_open = true;
                mem.bottom_open = false;
                mem.right_open = true;
                mem.right_width = compute_initial_right_panel_width_zoomed(
                    window_w,
                    Some(mem.right_width),
                    mem.right_user_resized,
                    zoom,
                );
            }
            LayoutPreset::Preset3 => {
                let mem = layout.active_memory_mut();
                mem.left_open = false;
                mem.bottom_open = true;
                mem.right_open = false;
            }
            LayoutPreset::Preset4 => {
                let mem = layout.active_memory_mut();
                mem.left_open = true;
                mem.bottom_open = false;
                mem.right_open = false;
                mem.active_center_view = CenterViewKind::Multibuffer;
            }
        });
        if let Ok(mut ui) = self.ui_state.write() {
            let active_view = self.active_center_view();
            ui.active_center_session = match &active_view {
                CenterViewKind::Session { session_id } => Some(session_id.clone()),
                _ => None,
            };
            if preset == LayoutPreset::Preset4 {
                ui.center_tabs
                    .ensure(CenterTabEntry::Special(CenterViewKind::Multibuffer));
            }
        }
        if preset == LayoutPreset::Preset4 {
            self.notify_ui(UiRefreshEvent::ReviewChanged);
        }
        self.notify_ui(UiRefreshEvent::ActivityBarChanged);
    }

    // -------------------------------------------------------------------------
    // Left Activity Bar & Sidebar Views
    // -------------------------------------------------------------------------

    pub fn ide_left_view(&self) -> LeftIdeView {
        self.ui_state
            .read()
            .map(|ui| ui.ide_left_view)
            .unwrap_or(LeftIdeView::Explorer)
    }

    pub fn set_ide_left_view(&self, view: LeftIdeView) {
        let changed = if let Ok(mut ui) = self.ui_state.write() {
            if ui.ide_left_view != view {
                ui.ide_left_view = view;
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            self.notify_ui(UiRefreshEvent::ActivityBarChanged);
            self.notify_ui(UiRefreshEvent::LayoutChanged);
        }
    }

    /// Backward-compatible alias for [`Self::set_ide_left_view`].
    pub fn set_activity_view(&self, view: LeftIdeView) {
        self.set_ide_left_view(view);
    }

    pub fn ade_left_view(&self) -> LeftAdeView {
        self.ui_state
            .read()
            .map(|ui| ui.ade_left_view)
            .unwrap_or(LeftAdeView::Projects)
    }

    pub fn set_ade_left_view(&self, view: LeftAdeView) {
        let changed = if let Ok(mut ui) = self.ui_state.write() {
            if ui.ade_left_view != view {
                ui.ade_left_view = view;
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            self.notify_ui(UiRefreshEvent::ActivityBarChanged);
            self.notify_ui(UiRefreshEvent::LayoutChanged);
        }
    }

    pub fn activity_bar_visible(&self) -> bool {
        self.ui_state
            .read()
            .map(|ui| ui.activity_bar_visible)
            .unwrap_or(true)
    }

    pub fn set_activity_bar_visible(&self, visible: bool) {
        let changed = if let Ok(mut ui) = self.ui_state.write() {
            if ui.activity_bar_visible != visible {
                ui.activity_bar_visible = visible;
                true
            } else {
                false
            }
        } else {
            false
        };
        if changed {
            let _ = self
                .store
                .set_pref_async(ACTIVITY_BAR_VISIBLE_PREF_KEY, &visible);
            self.notify_ui(UiRefreshEvent::ActivityBarChanged);
            self.notify_ui(UiRefreshEvent::LayoutChanged);
        }
    }

    pub fn toggle_activity_bar(&self) -> bool {
        let next = !self.activity_bar_visible();
        self.set_activity_bar_visible(next);
        next
    }

    // -------------------------------------------------------------------------
    // Live GUI Inspection Snapshot (`app inspect` / `--visual-harness`)
    // -------------------------------------------------------------------------

    /// Assembles a live [`UiInspectSnapshot`] combining mode, theme, zoom, window dimensions,
    /// focused selector, unified open tabs, active coding-agent session IDs, workspace IDs,
    /// and (optionally) all recorded GPUI pixel bounding rects.
    pub fn build_inspect_snapshot(&self, include_bounds: bool) -> UiInspectSnapshot {
        let (window_width, window_height) = self.window_size();
        let focused_selector = self
            .bounds_registry
            .focused_selector()
            .or_else(|| Some(self.focused_target().as_selector().to_owned()));
        let active_center_view = self.active_center_view();

        let doc_tabs = self.doc_store.tabs_snapshot();
        let doc_uri_map: HashMap<&DocumentId, String> = doc_tabs
            .iter()
            .map(|t| (&t.document_id, t.resource.to_uri()))
            .collect();
        let open_tabs: Vec<String> = self
            .center_tabs()
            .into_iter()
            .map(|entry| match &entry {
                CenterTabEntry::Document(doc_id) => doc_uri_map
                    .get(doc_id)
                    .cloned()
                    .unwrap_or_else(|| entry.inspect_key()),
                CenterTabEntry::Special(_) => entry.inspect_key(),
            })
            .collect();

        let active_session_ids: Vec<SessionId> = self
            .list_active_sessions()
            .into_iter()
            .map(|s| s.session_id)
            .collect();

        let workspace_ids: Vec<WorkspaceId> = self
            .workspaces()
            .into_iter()
            .map(|w| w.id)
            .collect();

        let bounds = if include_bounds {
            self.bounds_registry.snapshot_bounds()
        } else {
            HashMap::new()
        };

        UiInspectSnapshot {
            mode: self.mode(),
            theme: self.theme_kind(),
            zoom_percent: self.zoom_percent(),
            window_width,
            window_height,
            focused_selector,
            active_center_view,
            open_tabs,
            active_session_ids,
            workspace_ids,
            bounds,
        }
    }
}
