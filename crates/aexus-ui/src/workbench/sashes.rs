//! `4px` hit / `1px` `border_focus` highlight panel sashes, closed-edge pull-out handles,
//! double-click default reset, and snap-collapse focus rescue back to active Editor / Agent PTY.

use std::time::Duration;

use aexus_contract::{PanelId, WorkbenchMode};
use aexus_design::geometry::{
    ACTIVITY_BAR_WIDTH, BOTTOM_PANEL_DEFAULT_PX, LEFT_SIDEBAR_ADE_DEFAULT_PX,
    LEFT_SIDEBAR_DEFAULT_PX, RIGHT_PANEL_DEFAULT_PX, STATUS_BAR_HEIGHT,
};
use aexus_design::{
    clamp_bottom_panel_height_zoomed, clamp_left_sidebar_width_zoomed,
    clamp_right_panel_manual_width_zoomed,
};
use gpui::prelude::*;
use gpui::{
    AnyElement, Context, CursorStyle, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent,
    Window, div, px,
};

use super::AexusWorkbench;
use crate::actions::{ToggleBottomPanel, ToggleLeftPanel, ToggleRightPanel};
use crate::state::UiRefreshEvent;
use crate::theme::{ThemePalette, rgba_color};

const SASH_HIT_PX: f32 = 4.0;
const SASH_VISUAL_PX: f32 = 1.0;
const SASH_HOVER_DELAY_MS: u64 = 180;
const EDGE_PULLOUT_THRESHOLD_PX: f32 = 16.0;
const BOTTOM_PULLOUT_START_PX: f32 = 4.0;
const BOTTOM_DRAG_MIN_TRACK_PX: f32 = 48.0;
const BOTTOM_RELEASE_CLOSE_PX: f32 = 90.0;
const BOTTOM_RELEASE_MIN_OPEN_PX: f32 = 120.0;
const SNAP_COLLAPSE_LEFT_PX: f32 = 84.0;
const SNAP_COLLAPSE_RIGHT_PX: f32 = 148.0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum DragTarget {
    Left,
    Right,
    Bottom,
    LeftPullOut { start_x: f32 },
    RightPullOut { start_x: f32 },
    BottomPullOut { start_y: f32 },
}

impl AexusWorkbench {
    pub(super) fn activity_bar_effective_width(&self, zoom: f32) -> f32 {
        if self.ctx.activity_bar_visible() {
            ACTIVITY_BAR_WIDTH * zoom
        } else {
            0.0
        }
    }

    pub(super) fn set_sash_hover(&mut self, panel: PanelId, hovered: bool, cx: &mut Context<Self>) {
        if self.dragging.is_some() {
            return;
        }
        if hovered {
            self.hovered_sash = Some(panel);
            self.sash_hover_seq = self.sash_hover_seq.wrapping_add(1);
            let seq = self.sash_hover_seq;
            cx.spawn(async move |this, cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(SASH_HOVER_DELAY_MS))
                    .await;
                let _ = this.update(cx, |wb, cx| {
                    if wb.sash_hover_seq == seq && wb.hovered_sash == Some(panel) {
                        wb.sash_hover_visible = Some(panel);
                        cx.notify();
                    }
                });
            })
            .detach();
        } else if self.hovered_sash == Some(panel) {
            self.hovered_sash = None;
            self.sash_hover_seq = self.sash_hover_seq.wrapping_add(1);
            if self.sash_hover_visible == Some(panel) {
                self.sash_hover_visible = None;
                cx.notify();
            }
        }
    }

    pub(super) fn reset_sash_default(
        &mut self,
        panel: PanelId,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let zoom = self.ctx.zoom_level();
        let win_w: f32 = window.bounds().size.width.into();
        let win_h: f32 = window.bounds().size.height.into();
        let mode = self.ctx.mode();
        if let Ok(mut layout) = self.ctx.layout.write() {
            let mem = layout.active_memory_mut();
            match panel {
                PanelId::Left => {
                    let base = if mode == WorkbenchMode::Ade {
                        LEFT_SIDEBAR_ADE_DEFAULT_PX
                    } else {
                        LEFT_SIDEBAR_DEFAULT_PX
                    };
                    mem.left_width = clamp_left_sidebar_width_zoomed(base * zoom, win_w, zoom);
                }
                PanelId::Right => {
                    mem.right_width = clamp_right_panel_manual_width_zoomed(
                        RIGHT_PANEL_DEFAULT_PX * zoom,
                        win_w,
                        zoom,
                    );
                    mem.right_user_resized = false;
                }
                PanelId::Bottom => {
                    mem.bottom_height = clamp_bottom_panel_height_zoomed(
                        BOTTOM_PANEL_DEFAULT_PX * zoom,
                        win_h,
                        zoom,
                    );
                }
            }
            layout.bump_epoch();
        }
        self.ctx.persist_layout();
        self.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
        cx.notify();
    }

    pub(super) fn handle_sash_mouse_move(
        &mut self,
        ev: &MouseMoveEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(target) = self.dragging else { return };
        // A release outside the workbench (or over a native host) may not reach
        // its mouse-up listener. Finish the drag before processing a plain move.
        if ev.pressed_button != Some(MouseButton::Left) {
            self.finish_sash_drag(window, cx);
            return;
        }
        let zoom = self.ctx.zoom_level();
        let win_w: f32 = window.bounds().size.width.into();
        let win_h: f32 = window.bounds().size.height.into();
        let mx: f32 = ev.position.x.into();
        let my: f32 = ev.position.y.into();
        let act_w = self.activity_bar_effective_width(zoom);
        let status_h = (STATUS_BAR_HEIGHT * zoom).max(20.0);

        match target {
            DragTarget::Left => {
                let desired = mx - act_w;
                if desired < SNAP_COLLAPSE_LEFT_PX * zoom {
                    self.dragging = None;
                    self.ctx.set_dragging_sash(false);
                    self.sash_hover_visible = None;
                    self.ctx.set_panel_open(PanelId::Left, false);
                    if self.drag_panel_had_focus {
                        self.drag_panel_had_focus = false;
                        self.restore_primary_focus(window, cx);
                    }
                    cx.notify();
                    return;
                }
                let clamped = clamp_left_sidebar_width_zoomed(desired, win_w, zoom);
                if let Ok(mut layout) = self.ctx.layout.write() {
                    layout.active_memory_mut().left_width = clamped;
                }
                cx.notify();
            }
            DragTarget::Right => {
                let desired = win_w - mx;
                if desired < SNAP_COLLAPSE_RIGHT_PX * zoom {
                    self.dragging = None;
                    self.ctx.set_dragging_sash(false);
                    self.sash_hover_visible = None;
                    self.ctx.set_panel_open(PanelId::Right, false);
                    if self.drag_panel_had_focus {
                        self.drag_panel_had_focus = false;
                        self.restore_primary_focus(window, cx);
                    }
                    cx.notify();
                    return;
                }
                let clamped = clamp_right_panel_manual_width_zoomed(desired, win_w, zoom);
                if let Ok(mut layout) = self.ctx.layout.write() {
                    let mem = layout.active_memory_mut();
                    mem.right_width = clamped;
                    mem.right_user_resized = true;
                }
                cx.notify();
            }
            DragTarget::Bottom => {
                let desired = (win_h - status_h - my).max(BOTTOM_DRAG_MIN_TRACK_PX * zoom);
                let max_h = clamp_bottom_panel_height_zoomed(win_h, win_h, zoom);
                let clamped = desired.min(max_h);
                if let Ok(mut layout) = self.ctx.layout.write() {
                    layout.active_memory_mut().bottom_height = clamped;
                }
                cx.notify();
            }
            DragTarget::LeftPullOut { start_x } => {
                if mx - start_x >= EDGE_PULLOUT_THRESHOLD_PX {
                    self.dragging = Some(DragTarget::Left);
                    self.sash_hover_visible = Some(PanelId::Left);
                    self.ctx.set_panel_open(PanelId::Left, true);
                    cx.notify();
                }
            }
            DragTarget::RightPullOut { start_x } => {
                if start_x - mx >= EDGE_PULLOUT_THRESHOLD_PX {
                    self.dragging = Some(DragTarget::Right);
                    self.sash_hover_visible = Some(PanelId::Right);
                    self.ctx.set_panel_open(PanelId::Right, true);
                    cx.notify();
                }
            }
            DragTarget::BottomPullOut { start_y } => {
                if start_y - my >= BOTTOM_PULLOUT_START_PX {
                    let desired = (win_h - status_h - my).max(BOTTOM_DRAG_MIN_TRACK_PX * zoom);
                    if let Ok(mut layout) = self.ctx.layout.write() {
                        let mem = layout.active_memory_mut();
                        mem.bottom_open = true;
                        mem.bottom_height = desired;
                    }
                    self.dragging = Some(DragTarget::Bottom);
                    self.sash_hover_visible = Some(PanelId::Bottom);
                    cx.notify();
                }
            }
        }
    }

    pub(super) fn handle_sash_mouse_up(
        &mut self,
        _ev: &MouseUpEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.finish_sash_drag(window, cx);
    }

    pub(super) fn finish_sash_drag(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.dragging.take() else { return };
        self.ctx.set_dragging_sash(false);
        self.hovered_sash = None;
        self.sash_hover_visible = None;
        self.sash_hover_seq = self.sash_hover_seq.wrapping_add(1);

        if matches!(target, DragTarget::Bottom) {
            let zoom = self.ctx.zoom_level();
            let win_h: f32 = window.bounds().size.height.into();
            let cur_h = self.ctx.layout_state().active_memory().bottom_height;
            if cur_h < BOTTOM_RELEASE_CLOSE_PX * zoom {
                self.ctx.set_panel_open(PanelId::Bottom, false);
                if self.drag_panel_had_focus {
                    self.restore_primary_focus(window, cx);
                }
            } else {
                let min_open = BOTTOM_RELEASE_MIN_OPEN_PX * zoom;
                let clamped = clamp_bottom_panel_height_zoomed(cur_h.max(min_open), win_h, zoom);
                self.ctx.set_panel_height(PanelId::Bottom, clamped);
            }
        } else {
            self.ctx.persist_layout();
            self.ctx.notify_ui(UiRefreshEvent::LayoutChanged);
        }

        self.drag_panel_had_focus = false;
        cx.notify();
    }

    pub(super) fn render_bottom_sash_overlay(
        &self,
        bottom_open: bool,
        eff_bottom_h: f32,
        palette: ThemePalette,
        zoom: f32,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let hit_px = (SASH_HIT_PX * zoom).max(4.0);
        let accent = palette.border_focus();
        let active_tint = rgba_color(palette.tokens.border_focus.with_alpha(0.18));

        if bottom_open {
            let active = matches!(self.dragging, Some(DragTarget::Bottom))
                || self.sash_hover_visible == Some(PanelId::Bottom);
            div()
                .id("sash-bottom-hit")
                .debug_selector(|| "sash-bottom-hit".to_owned())
                .absolute()
                .left_0()
                .right_0()
                .bottom(px((eff_bottom_h - hit_px * 0.5).max(0.0)))
                .h(px(hit_px))
                .cursor(CursorStyle::ResizeRow)
                .flex()
                .items_center()
                .on_hover(cx.listener(|this, hov: &bool, _, cx| {
                    this.set_sash_hover(PanelId::Bottom, *hov, cx);
                }))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                        cx.stop_propagation();
                        if ev.click_count >= 2 {
                            this.dragging = None;
                            this.ctx.set_dragging_sash(false);
                            this.reset_sash_default(PanelId::Bottom, window, cx);
                        } else {
                            this.drag_panel_had_focus = this
                                .terminal_grid
                                .read(cx)
                                .focus_handle()
                                .contains_focused(window, cx);
                            this.dragging = Some(DragTarget::Bottom);
                            this.ctx.set_dragging_sash(true);
                            this.sash_hover_visible = Some(PanelId::Bottom);
                            cx.notify();
                        }
                    }),
                )
                .when(active, |el| el.child(div().w_full().h(px(SASH_VISUAL_PX)).bg(accent)))
                .into_any_element()
        } else {
            let pulling = matches!(self.dragging, Some(DragTarget::BottomPullOut { .. }));
            let hovered = self.hovered_sash == Some(PanelId::Bottom);
            div()
                .id("sash-bottom-pullout")
                .debug_selector(|| "sash-bottom-pullout".to_owned())
                .absolute()
                .bottom_0()
                .left_0()
                .right_0()
                .h(px(hit_px.max(6.0)))
                .cursor(CursorStyle::ResizeRow)
                .flex()
                .items_end()
                .bg(if pulling { active_tint } else { gpui::rgba(0x0000_0000) })
                .on_hover(cx.listener(|this, hov: &bool, _, cx| {
                    let next = if *hov { Some(PanelId::Bottom) } else if this.hovered_sash == Some(PanelId::Bottom) { None } else { this.hovered_sash };
                    if this.hovered_sash != next {
                        this.hovered_sash = next;
                        cx.notify();
                    }
                }))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                        cx.stop_propagation();
                        if ev.click_count >= 2 {
                            this.dragging = None;
                            this.ctx.set_dragging_sash(false);
                            this.on_toggle_bottom(&ToggleBottomPanel, window, cx);
                        } else {
                            this.dragging = Some(DragTarget::BottomPullOut { start_y: f32::from(ev.position.y) });
                            this.ctx.set_dragging_sash(true);
                            cx.notify();
                        }
                    }),
                )
                .when(pulling || hovered, |el| el.child(div().w_full().h(px(SASH_VISUAL_PX)).bg(accent)))
                .into_any_element()
        }
    }

    pub(super) fn render_vertical_sash_overlays(
        &self,
        left: (bool, f32),
        right: (bool, f32),
        palette: ThemePalette,
        zoom: f32,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let (left_open, eff_left_w) = left;
        let (right_open, eff_right_w) = right;
        let mut out = Vec::with_capacity(2);
        let hit_px = (SASH_HIT_PX * zoom).max(4.0);
        let accent = palette.border_focus();
        let act_w = self.activity_bar_effective_width(zoom);

        if left_open {
            let active = matches!(self.dragging, Some(DragTarget::Left))
                || self.sash_hover_visible == Some(PanelId::Left);
            out.push(
                div()
                    .id("sash-left-hit")
                    .debug_selector(|| "sash-left-hit".to_owned())
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .left(px((act_w + eff_left_w - hit_px * 0.5).max(0.0)))
                    .w(px(hit_px))
                    .cursor(CursorStyle::ResizeColumn)
                    .flex()
                    .justify_center()
                    .on_hover(cx.listener(|this, hov: &bool, _, cx| {
                        this.set_sash_hover(PanelId::Left, *hov, cx);
                    }))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                            cx.stop_propagation();
                            if ev.click_count >= 2 {
                                this.dragging = None;
                                this.ctx.set_dragging_sash(false);
                                this.reset_sash_default(PanelId::Left, window, cx);
                            } else {
                                this.drag_panel_had_focus = this
                                    .sidebar
                                    .read(cx)
                                    .focus_handle()
                                    .contains_focused(window, cx);
                                this.dragging = Some(DragTarget::Left);
                                this.ctx.set_dragging_sash(true);
                                this.sash_hover_visible = Some(PanelId::Left);
                                cx.notify();
                            }
                        }),
                    )
                    .when(active, |el| el.child(div().h_full().w(px(SASH_VISUAL_PX)).bg(accent)))
                    .into_any_element(),
            );
        } else {
            out.push(
                div()
                    .id("sash-left-pullout")
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .left(px(act_w))
                    .w(px(hit_px))
                    .cursor(CursorStyle::ResizeColumn)
                    .hover(move |s| s.border_l_1().border_color(accent))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                            cx.stop_propagation();
                            if ev.click_count >= 2 {
                                this.on_toggle_left(&ToggleLeftPanel, window, cx);
                            } else {
                                this.dragging = Some(DragTarget::LeftPullOut { start_x: f32::from(ev.position.x) });
                                this.ctx.set_dragging_sash(true);
                                cx.notify();
                            }
                        }),
                    )
                    .into_any_element(),
            );
        }

        if right_open {
            let active = matches!(self.dragging, Some(DragTarget::Right))
                || self.sash_hover_visible == Some(PanelId::Right);
            out.push(
                div()
                    .id("sash-right-hit")
                    .debug_selector(|| "sash-right-hit".to_owned())
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .right(px((eff_right_w - hit_px * 0.5).max(0.0)))
                    .w(px(hit_px))
                    .cursor(CursorStyle::ResizeColumn)
                    .flex()
                    .justify_center()
                    .on_hover(cx.listener(|this, hov: &bool, _, cx| {
                        this.set_sash_hover(PanelId::Right, *hov, cx);
                    }))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                            cx.stop_propagation();
                            if ev.click_count >= 2 {
                                this.dragging = None;
                                this.ctx.set_dragging_sash(false);
                                this.reset_sash_default(PanelId::Right, window, cx);
                            } else {
                                this.drag_panel_had_focus = this
                                    .active_right_sidebar_focus_handle(cx)
                                    .contains_focused(window, cx);
                                this.dragging = Some(DragTarget::Right);
                                this.ctx.set_dragging_sash(true);
                                this.sash_hover_visible = Some(PanelId::Right);
                                cx.notify();
                            }
                        }),
                    )
                    .when(active, |el| el.child(div().h_full().w(px(SASH_VISUAL_PX)).bg(accent)))
                    .into_any_element(),
            );
        } else {
            out.push(
                div()
                    .id("sash-right-pullout")
                    .absolute()
                    .top_0()
                    .bottom_0()
                    .right_0()
                    .w(px(hit_px))
                    .cursor(CursorStyle::ResizeColumn)
                    .hover(move |s| s.border_r_1().border_color(accent))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                            cx.stop_propagation();
                            if ev.click_count >= 2 {
                                this.on_toggle_right(&ToggleRightPanel, window, cx);
                            } else {
                                this.dragging = Some(DragTarget::RightPullOut { start_x: f32::from(ev.position.x) });
                                this.ctx.set_dragging_sash(true);
                                cx.notify();
                            }
                        }),
                    )
                    .into_any_element(),
            );
        }

        out
    }
}
