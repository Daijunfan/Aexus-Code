//! Unified declarative VS Code Modern context menu primitive for all `aexus-ui` views.
//!
//! Styling strictly matches official VS Code Dark Modern & Light Modern (`dark_modern.json` /
//! `light_modern.json`):
//! - `menu.background`: Dark `#1F1F1F`, Light `#FFFFFF`.
//! - `menu.border`: Dark `#454545`, Light `#CECECE`.
//! - `menu.selectionBackground`: Dark `#0078D4`, Light `#005FB8` paired with `#FFFFFF` label & icon
//!   and `rgba(255, 255, 255, 0.88)` (`0xFFFF_FFE0`) shortcut text (zero dim gray text on blue!).
//! - Retina physical pixel grid alignment in [`ClampedMenuBox`].

use std::cell::RefCell;
use std::rc::{Rc, Weak};
use std::sync::Arc;

use aexus_design::{ColorRgba, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, App, AvailableSpace, Bounds, BoxShadow, Element, ElementId, EntityId, FocusHandle,
    FontWeight, GlobalElementId, InspectorElementId, KeyDownEvent, KeystrokeEvent, LayoutId,
    Modifiers, MouseButton, MouseDownEvent, Pixels, ScrollHandle, SharedString, Size, Style,
    Subscription, Window, div, hsla, point, px, relative, rgb, rgba, size,
};

use super::tree_row::{ensure_wcag_contrast, snap_pixels};
use crate::assets::{codicon, color_svg_icon, icon};
use crate::state::{OverlayOcclusionGlobal, OverlayOcclusionTracker};
use crate::theme::{ICON_ROW_PX, hsla_color, rgba_color, sp, sp_px, ui_font, zoom_from_window};

/// Shared click/dismiss callback type for context menu items.
pub type MenuClickHandler = Rc<dyn Fn(&MouseDownEvent, &mut Window, &mut App) + 'static>;

#[derive(Default)]
struct ContextMenuNavInner {
    active_index: Option<usize>,
    was_open: bool,
    last_id: Option<&'static str>,
    last_anchor: (i32, i32),
    on_dismiss: Option<MenuClickHandler>,
    restore_focus: Option<FocusHandle>,
    occlusion: Option<Arc<OverlayOcclusionTracker>>,
    _keystroke_sub: Option<Subscription>,
}

impl Drop for ContextMenuNavInner {
    fn drop(&mut self) {
        if self.was_open {
            self.was_open = false;
            if let Some(ref tracker) = self.occlusion {
                tracker.dec_menu();
            }
        }
    }
}

/// Persistent focus & keyboard-selection controller for a view's active context menu.
#[derive(Clone)]
pub struct ContextMenuNav {
    pub focus_handle: FocusHandle,
    inner: Rc<RefCell<ContextMenuNavInner>>,
    scroll: ScrollHandle,
}

impl ContextMenuNav {
    pub fn new<V: 'static>(cx: &mut gpui::Context<V>) -> Self {
        let focus_handle = cx.focus_handle();
        let occlusion = cx
            .try_global::<OverlayOcclusionGlobal>()
            .map(|g| Arc::clone(&g.0));
        let mut inner_val = ContextMenuNavInner::default();
        inner_val.occlusion = occlusion;
        let inner = Rc::new(RefCell::new(inner_val));
        let weak: Weak<RefCell<ContextMenuNavInner>> = Rc::downgrade(&inner);
        let fh_for_intercept = focus_handle.clone();
        let sub = cx.intercept_keystrokes(move |ev: &KeystrokeEvent, window, cx| {
            let mods = ev.keystroke.modifiers;
            if !(mods.platform || mods.control) {
                return;
            }
            let Some(cell) = weak.upgrade() else { return };
            let (dismiss_cb, restore_fh, occ) = {
                let mut g = cell.borrow_mut();
                if !g.was_open || !fh_for_intercept.is_focused(window) {
                    return;
                }
                g.was_open = false;
                g.active_index = None;
                g.last_id = None;
                (g.on_dismiss.take(), g.restore_focus.take(), g.occlusion.clone())
            };
            if let Some(tracker) = occ {
                tracker.dec_menu();
            }
            if let Some(dismiss) = dismiss_cb {
                (dismiss)(&synthetic_mouse_down(), window, cx);
            }
            restore_if_still_focused(&fh_for_intercept, restore_fh.as_ref(), window);
        });
        inner.borrow_mut()._keystroke_sub = Some(sub);
        Self { focus_handle, inner, scroll: ScrollHandle::new() }
    }

    /// Explicitly attaches an [`OverlayOcclusionTracker`] (useful when constructed outside a workbench).
    pub fn with_occlusion(self, tracker: Arc<OverlayOcclusionTracker>) -> Self {
        let mut g = self.inner.borrow_mut();
        if g.was_open && g.occlusion.is_none() {
            tracker.inc_menu();
        }
        g.occlusion = Some(tracker);
        drop(g);
        self
    }

    pub fn mark_closed(&self) {
        let occ = {
            let mut g = self.inner.borrow_mut();
            let was_open = g.was_open;
            if g.was_open || g.active_index.is_some() || g.on_dismiss.is_some() {
                g.was_open = false;
                g.active_index = None;
                g.last_id = None;
                g.on_dismiss = None;
                g.restore_focus = None;
            }
            was_open.then(|| g.occlusion.clone()).flatten()
        };
        if let Some(tracker) = occ {
            tracker.dec_menu();
        }
    }

    fn sync_open(
        &self,
        id: &'static str,
        anchor: (i32, i32),
        on_dismiss: MenuClickHandler,
        restore_focus: Option<FocusHandle>,
        window: &mut Window,
    ) -> Option<usize> {
        let mut g = self.inner.borrow_mut();
        g.on_dismiss = Some(on_dismiss);
        g.restore_focus = restore_focus;
        if !g.was_open || g.last_id != Some(id) || g.last_anchor != anchor {
            let became_open = !g.was_open;
            let occ = became_open.then(|| g.occlusion.clone()).flatten();
            g.was_open = true;
            g.active_index = None;
            g.last_id = Some(id);
            g.last_anchor = anchor;
            drop(g);
            self.scroll.set_offset(point(px(0.0), px(0.0)));
            if let Some(tracker) = occ {
                tracker.inc_menu();
            }
            window.focus(&self.focus_handle);
            return None;
        }
        g.active_index
    }

    #[cfg(test)]
    pub fn active_index(&self) -> Option<usize> {
        self.inner.borrow().active_index
    }
}

fn restore_if_still_focused(
    menu_fh: &FocusHandle,
    restore_fh: Option<&FocusHandle>,
    window: &mut Window,
) {
    if menu_fh.is_focused(window)
        && let Some(fh) = restore_fh
    {
        window.focus(fh);
    }
}

/// Advances keyboard focus across enabled action indices, wrapping cleanly at ends.
pub fn step_enabled_menu_index(
    current: Option<usize>,
    enabled: &[usize],
    delta: isize,
) -> Option<usize> {
    if enabled.is_empty() {
        return None;
    }
    let len = enabled.len() as isize;
    match current.and_then(|idx| enabled.iter().position(|&e| e == idx)) {
        None if delta >= 0 => enabled.first().copied(),
        None => enabled.last().copied(),
        Some(pos) => enabled
            .get((pos as isize + delta).rem_euclid(len) as usize)
            .copied(),
    }
}

fn synthetic_mouse_down() -> MouseDownEvent {
    MouseDownEvent {
        button: MouseButton::Left, position: point(px(0.0), px(0.0)),
        modifiers: Modifiers::none(), click_count: 1, first_mouse: false,
    }
}

/// Auto-sizes and viewport-clamps any menu/popover surface at `(x, y)` relative to its backdrop,
/// snapping its final origin to the Retina physical pixel grid.
pub struct ClampedMenuBox {
    pub x: f32,
    pub y: f32,
    pub child: AnyElement,
    within_backdrop: bool,
}

impl ClampedMenuBox {
    pub fn new(x: f32, y: f32, child: AnyElement) -> Self {
        Self { x, y, child, within_backdrop: false }
    }
}

impl IntoElement for ClampedMenuBox {
    type Element = Self;
    fn into_element(self) -> Self::Element { self }
}

impl Element for ClampedMenuBox {
    type RequestLayoutState = ();
    type PrepaintState = ();
    fn id(&self) -> Option<ElementId> { None }
    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> { None }
    fn request_layout(
        &mut self, _id: Option<&GlobalElementId>, _insp: Option<&InspectorElementId>,
        window: &mut Window, cx: &mut App,
    ) -> (LayoutId, ()) {
        let mut style = Style::default();
        style.size.width = relative(1.0).into();
        style.size.height = relative(1.0).into();
        (window.request_layout(style, [], cx), ())
    }
    fn prepaint(
        &mut self, _id: Option<&GlobalElementId>, _insp: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>, _req: &mut (), window: &mut Window, cx: &mut App,
    ) {
        let scale = window.scale_factor().max(1.0);
        let sz = self.child.layout_as_root(size(AvailableSpace::MaxContent, AvailableSpace::MaxContent), window, cx);
        let pad = 6.0_f32;
        let (mw, mh) = (f32::from(sz.width), f32::from(sz.height));
        let vp = window.viewport_size();
        let (vw, vh) = (f32::from(vp.width), f32::from(vp.height));
        let (ox, oy) = (f32::from(bounds.origin.x), f32::from(bounds.origin.y));
        let (min_x, min_y, max_x, max_y) = if self.within_backdrop {
            let w = f32::from(bounds.size.width);
            let h = f32::from(bounds.size.height);
            (pad, pad, (w - mw - pad).max(pad), (h - mh - pad).max(pad))
        } else {
            let min_x = pad - ox;
            let min_y = pad - oy;
            (min_x, min_y, (vw - ox - mw - pad).max(min_x), (vh - oy - mh - pad).max(min_y))
        };
        let target_x = snap_pixels(bounds.origin.x + px(self.x.clamp(min_x, max_x)), scale);
        let target_y = snap_pixels(bounds.origin.y + px(self.y.clamp(min_y, max_y)), scale);
        self.child.prepaint_at(point(target_x, target_y), window, cx);
    }
    fn paint(
        &mut self, _id: Option<&GlobalElementId>, _insp: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>, _req: &mut (), _pre: &mut (), window: &mut Window, cx: &mut App,
    ) {
        self.child.paint(window, cx);
    }
}

/// Declarative menu item variants for [`ContextMenuSpec`].
pub enum ContextMenuItem {
    Action {
        id: SharedString, label: SharedString, icon: Option<&'static str>,
        shortcut: Option<SharedString>, disabled: bool, on_click: MenuClickHandler,
    },
    Danger {
        id: SharedString, label: SharedString, icon: Option<&'static str>,
        shortcut: Option<SharedString>, disabled: bool, on_click: MenuClickHandler,
    },
    Toggle {
        id: SharedString, label: SharedString, checked: bool,
        detail: Option<SharedString>, on_click: MenuClickHandler,
    },
    BrandAction {
        id: SharedString, label: SharedString, image: &'static str,
        highlighted_image: &'static str, on_click: MenuClickHandler,
    },
    Header { label: SharedString },
    Separator,
}

/// Declarative context menu specification rendered via [`render_context_menu`].
pub struct ContextMenuSpec {
    pub id: &'static str, pub anchor_x: f32, pub anchor_y: f32,
    pub min_width: f32, pub max_width: Option<f32>, pub items: Vec<ContextMenuItem>,
    pub restore_focus: Option<FocusHandle>, pub on_dismiss: MenuClickHandler,
    pane_size: Option<Size<Pixels>>,
}

impl ContextMenuSpec {
    pub fn new(
        id: &'static str, anchor_x: f32, anchor_y: f32,
        on_dismiss: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id, anchor_x, anchor_y, min_width: 188.0, max_width: Some(280.0),
            items: Vec::new(), restore_focus: None, on_dismiss: Rc::new(on_dismiss),
            pane_size: None,
        }
    }
    pub fn min_width(mut self, w: f32) -> Self { self.min_width = w; self }
    pub fn max_width(mut self, w: Option<f32>) -> Self { self.max_width = w; self }
    pub fn restore_focus(mut self, fh: Option<FocusHandle>) -> Self { self.restore_focus = fh; self }
    /// Keeps the menu inside an editor pane that clips its children.
    pub fn constrain_to_pane(mut self, size: Size<Pixels>) -> Self {
        self.pane_size = Some(size);
        self
    }
    pub fn items(mut self, items: Vec<ContextMenuItem>) -> Self { self.items = items; self }
    pub fn item(mut self, item: ContextMenuItem) -> Self { self.items.push(item); self }
    pub fn header(mut self, label: impl Into<SharedString>) -> Self { self.items.push(menu_header(label)); self }
    pub fn separator(mut self) -> Self { self.items.push(menu_separator()); self }
    pub fn action(
        mut self,
        id: impl Into<SharedString>,
        label: impl Into<SharedString>,
        shortcut: Option<impl Into<SharedString>>,
        on_click: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.items.push(menu_action(id, label, shortcut, on_click));
        self
    }
    pub fn action_with_icon(
        mut self,
        id: impl Into<SharedString>,
        label: impl Into<SharedString>,
        icon_path: &'static str,
        shortcut: Option<impl Into<SharedString>>,
        on_click: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.items.push(ContextMenuItem::Action {
            id: id.into(),
            label: label.into(),
            icon: Some(icon_path),
            shortcut: shortcut.map(Into::into),
            disabled: false,
            on_click: Rc::new(on_click),
        });
        self
    }
    pub fn danger(
        mut self,
        id: impl Into<SharedString>,
        label: impl Into<SharedString>,
        shortcut: Option<impl Into<SharedString>>,
        on_click: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.items.push(menu_danger(id, label, shortcut, on_click));
        self
    }
    pub fn danger_with_icon(
        mut self,
        id: impl Into<SharedString>,
        label: impl Into<SharedString>,
        icon_path: &'static str,
        shortcut: Option<impl Into<SharedString>>,
        on_click: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
    ) -> Self {
        self.items.push(ContextMenuItem::Danger {
            id: id.into(),
            label: label.into(),
            icon: Some(icon_path),
            shortcut: shortcut.map(Into::into),
            disabled: false,
            on_click: Rc::new(on_click),
        });
        self
    }
}

pub fn menu_action(
    id: impl Into<SharedString>,
    label: impl Into<SharedString>,
    shortcut: Option<impl Into<SharedString>>,
    on_click: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
) -> ContextMenuItem {
    ContextMenuItem::Action {
        id: id.into(), label: label.into(), icon: None,
        shortcut: shortcut.map(Into::into), disabled: false, on_click: Rc::new(on_click),
    }
}

pub fn menu_action_disabled(
    id: impl Into<SharedString>,
    label: impl Into<SharedString>,
    shortcut: Option<impl Into<SharedString>>,
) -> ContextMenuItem {
    ContextMenuItem::Action {
        id: id.into(), label: label.into(), icon: None,
        shortcut: shortcut.map(Into::into), disabled: true,
        on_click: Rc::new(|_, _, cx| cx.stop_propagation()),
    }
}

pub fn menu_danger(
    id: impl Into<SharedString>,
    label: impl Into<SharedString>,
    shortcut: Option<impl Into<SharedString>>,
    on_click: impl Fn(&MouseDownEvent, &mut Window, &mut App) + 'static,
) -> ContextMenuItem {
    ContextMenuItem::Danger {
        id: id.into(), label: label.into(), icon: None,
        shortcut: shortcut.map(Into::into), disabled: false, on_click: Rc::new(on_click),
    }
}

pub fn menu_header(label: impl Into<SharedString>) -> ContextMenuItem {
    ContextMenuItem::Header { label: label.into() }
}

pub fn menu_separator() -> ContextMenuItem {
    ContextMenuItem::Separator
}

/// Renders a full-pane dismissible backdrop with an auto-sized, viewport-clamped,
/// keyboard-navigable official VS Code Modern context menu.
pub fn render_context_menu(
    spec: ContextMenuSpec,
    theme: &ThemeTokens,
    nav: &ContextMenuNav,
    window: &mut Window,
    entity_id: EntityId,
) -> AnyElement {
    let ContextMenuSpec {
        id, anchor_x: x, anchor_y: y, min_width: min_w, max_width: max_w,
        items, restore_focus, on_dismiss, pane_size,
    } = spec;

    let is_dark = theme.appearance.is_dark();
    let active_index = nav.sync_open(
        id,
        (x.round() as i32, y.round() as i32),
        Rc::clone(&on_dismiss),
        restore_focus.clone(),
        window,
    );

    // Exact official VS Code Dark Modern / Light Modern menu tokens:
    // - menu.background: #1F1F1F (Dark) / #FFFFFF (Light)
    // - menu.border: #454545 (Dark) / #CECECE (Light)
    // - menu.selectionBackground: #0078D4 (Dark) / #005FB8 (Light)
    // - menu.selectionForeground: #FFFFFF (both Dark & Light)
    let menu_bg_rgba = if is_dark {
        ColorRgba::from_rgb(0x1F1F1F)
    } else {
        ColorRgba::from_rgb(0xFFFFFF)
    };
    let menu_border_rgba = if is_dark {
        ColorRgba::from_rgb(0x454545)
    } else {
        ColorRgba::from_rgb(0xCECECE)
    };
    let sep_rgba = if is_dark {
        ColorRgba::from_rgb(0x454545)
    } else {
        ColorRgba::from_rgb(0xE5E5E5)
    };
    let sel_bg = if is_dark {
        rgba(0x0078_D4FF)
    } else {
        rgba(0x005F_B8FF)
    };
    let sel_press_bg = if is_dark {
        rgba(0x026E_C1FF)
    } else {
        rgba(0x0258_A8FF)
    };
    // Shortcut foreground in active/hovered state: exact rgba(255, 255, 255, 0.88) -> 0xE0 alpha.
    let sel_shortcut_fg = rgba(0xFFFF_FFE0);

    let menu_bg = rgba_color(menu_bg_rgba);
    let menu_border = rgba_color(menu_border_rgba);
    let separator_col = rgba_color(sep_rgba);
    let danger_idle_rgba = ensure_wcag_contrast(theme.status_error, menu_bg_rgba, 4.6);
    let danger_fg = rgba_color(danger_idle_rgba);
    let label_rgba = ensure_wcag_contrast(theme.text_primary, menu_bg_rgba, 7.0);
    let label_fg = rgba_color(label_rgba);
    let shortcut_rgba = ensure_wcag_contrast(theme.text_muted, menu_bg_rgba, 4.55);
    let shortcut_fg = rgba_color(shortcut_rgba);
    let disabled_fg = rgba_color(theme.text_muted.with_alpha(0.48));

    let (d_l, d_r, d_o, d_k) = (Rc::clone(&on_dismiss), Rc::clone(&on_dismiss), Rc::clone(&on_dismiss), on_dismiss);
    let (n_l, n_r, n_o, n_k) = (nav.clone(), nav.clone(), nav.clone(), nav.clone());
    let (r_l, r_r, r_o, r_k) = (restore_focus.clone(), restore_focus.clone(), restore_focus.clone(), restore_focus);

    let available = pane_size.unwrap_or_else(|| window.viewport_size());
    let available_width = (available.width - px(12.0)).max(Pixels::ZERO);
    let available_height = (available.height - px(12.0)).max(Pixels::ZERO);
    let zoom = zoom_from_window(window);
    let max_menu_width = max_w.map_or(available_width, |max| sp_px(max, zoom).min(available_width));

    let mut enabled_actions: Vec<(usize, bool, MenuClickHandler)> = Vec::new();
    let mut menu = div()
        .id(SharedString::from(format!("{id}-surface")))
        .debug_selector(move || format!("{id}-surface"))
        .occlude()
        .min_w(sp_px(min_w, zoom).min(max_menu_width))
        .max_w(max_menu_width)
        .max_h(available_height)
        .overflow_y_scroll()
        .track_scroll(&nav.scroll)
        .p(px(4.0))
        .rounded(px(6.0))
        .bg(menu_bg)
        .border_1()
        .border_color(menu_border)
        .shadow(vec![BoxShadow {
            color: hsla(0.0, 0.0, 0.0, if is_dark { 0.42 } else { 0.16 }),
            offset: point(px(0.0), px(2.0)),
            blur_radius: px(8.0),
            spread_radius: px(0.0),
        }])
        .font(ui_font())
        .flex()
        .flex_col()
        .gap(px(1.0))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
        .on_mouse_down_out(move |ev, window, cx| {
            if !n_o.inner.borrow().was_open {
                return;
            }
            n_o.mark_closed();
            (d_o)(ev, window, cx);
            restore_if_still_focused(&n_o.focus_handle, r_o.as_ref(), window);
        });

    let any_icon = items.iter().any(|i| {
        matches!(
            i,
            ContextMenuItem::Action { icon: Some(_), .. }
                | ContextMenuItem::Danger { icon: Some(_), .. }
                | ContextMenuItem::Toggle { .. }
                | ContextMenuItem::BrandAction { .. }
        )
    });

    for (idx, item) in items.into_iter().enumerate() {
        match item {
            ContextMenuItem::Separator => {
                menu = menu.child(
                    div()
                        .flex_shrink_0()
                        .w_full()
                        .px(px(4.0))
                        .py(px(4.0))
                        .child(div().w_full().h(px(1.0)).bg(separator_col)),
                );
            }
            ContextMenuItem::Header { label } => {
                menu = menu.child(
                    div()
                        .flex_shrink_0()
                        .w_full()
                        .h(sp(20.0))
                        .px(sp(10.0))
                        .flex()
                        .items_center()
                        .text_size(sp(11.0))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(shortcut_fg)
                        .child(div().min_w_0().flex_1().truncate().child(label)),
                );
            }
            other => {
                let (item_id, label, icon_path, shortcut, danger, disabled, checked, brand, on_click) = match other {
                    ContextMenuItem::Action { id, label, icon, shortcut, disabled, on_click } => {
                        (id, label, icon, shortcut, false, disabled, None, None, on_click)
                    }
                    ContextMenuItem::Danger { id, label, icon, shortcut, disabled, on_click } => {
                        (id, label, icon, shortcut, true, disabled, None, None, on_click)
                    }
                    ContextMenuItem::Toggle { id, label, checked, detail, on_click } => {
                        (id, label, None, detail, false, false, Some(checked), None, on_click)
                    }
                    ContextMenuItem::BrandAction { id, label, image, highlighted_image, on_click } => {
                        (id, label, None, None, false, false, None, Some((image, highlighted_image)), on_click)
                    }
                    _ => unreachable!(),
                };
                let is_active = !disabled && active_index == Some(idx);
                let row_group = SharedString::from(format!("{id}-row-{idx}"));
                let item_selector = item_id.to_string();
                let mut row = div()
                    .id(item_id)
                    .debug_selector(move || item_selector.clone())
                    .relative()
                    .group(row_group.clone())
                    .flex_shrink_0()
                    .h(sp(24.0))
                    .px(sp(10.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(sp(8.0))
                    .text_size(sp(12.0))
                    .when(is_active, |el| {
                        el.bg(sel_bg).text_color(rgb(0xFFFFFF))
                    })
                    .when(!is_active, |el| {
                        el.text_color(if disabled {
                            disabled_fg
                        } else if danger {
                            danger_fg
                        } else {
                            label_fg
                        })
                    });

                if !disabled {
                    let close_on_select = checked.is_none();
                    enabled_actions.push((idx, close_on_select, Rc::clone(&on_click)));
                    let (nav_h, nav_c) = (nav.clone(), nav.clone());
                    let restore_c = r_l.clone();
                    row = row
                        .cursor_pointer()
                        .when(!is_active, |el| {
                            el.hover(move |s| s.bg(sel_bg).text_color(rgb(0xFFFFFF)))
                        })
                        .active(move |s| s.bg(sel_press_bg).text_color(rgb(0xFFFFFF)))
                        .on_hover(move |hovered: &bool, window, cx| {
                            let mut g = nav_h.inner.borrow_mut();
                            let next = if *hovered { Some(idx) } else if g.active_index == Some(idx) { None } else { g.active_index };
                            if g.active_index != next {
                                g.active_index = next;
                                drop(g);
                                cx.notify(entity_id);
                                window.refresh();
                            }
                        })
                        .on_mouse_down(MouseButton::Left, move |ev, window, cx| {
                            if close_on_select {
                                nav_c.mark_closed();
                            }
                            (on_click)(ev, window, cx);
                            if close_on_select {
                                restore_if_still_focused(&nav_c.focus_handle, restore_c.as_ref(), window);
                            }
                        });
                } else {
                    row = row.cursor_default();
                }

                if is_active {
                    row = row.child(div().debug_selector(move || format!("{id}-focused-row")).absolute().inset_0());
                }

                let icon_hsla = if disabled {
                    hsla_color(theme.text_muted.with_alpha(0.48))
                } else if is_active {
                    rgb(0xFFFFFF).into()
                } else if danger {
                    hsla_color(danger_idle_rgba)
                } else {
                    hsla_color(label_rgba)
                };

                let mut left = div().flex().items_center().gap(sp(7.0)).whitespace_nowrap();
                if let Some(checked) = checked {
                    left = left.child(
                        div()
                            .size(sp(ICON_ROW_PX))
                            .flex_shrink_0()
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(3.0))
                            .border_1()
                            .border_color(if is_active { rgba(0xFFFF_FFE0) } else { shortcut_fg })
                            .when(checked, |el| el.child(codicon(icon::CHECK, 11.0, icon_hsla))),
                    );
                } else if let Some((image, highlighted)) = brand {
                    left = left.child(color_svg_icon(if is_active { highlighted } else { image }, ICON_ROW_PX));
                } else if let Some(ic) = icon_path {
                    left = left.child(codicon(ic, ICON_ROW_PX, icon_hsla));
                } else if any_icon {
                    left = left.child(div().w(sp(ICON_ROW_PX)).h(sp(ICON_ROW_PX)).flex_shrink_0());
                }
                row = row.child(
                    left.min_w_0().flex_1()
                        .child(div().min_w_0().flex_1().truncate().child(label)),
                );

                if let Some(kbd) = shortcut
                    && !kbd.is_empty()
                {
                    let mut kbd_el = div()
                        .flex_shrink_0()
                        .max_w(px(f32::from(max_menu_width) * 0.45))
                        .text_size(sp(11.0))
                        .text_color(if disabled {
                            disabled_fg
                        } else if is_active {
                            sel_shortcut_fg
                        } else {
                            shortcut_fg
                        })
                        .truncate()
                        .child(kbd);
                    if !disabled && !is_active {
                        kbd_el = kbd_el.group_hover(row_group, move |s| s.text_color(sel_shortcut_fg));
                    }
                    row = row.child(kbd_el);
                }

                menu = menu.child(row);
            }
        }
    }

    let enabled_indices: Vec<usize> = enabled_actions.iter().map(|(i, _, _)| *i).collect();

    let mut positioner = ClampedMenuBox::new(x, y, menu.into_any_element());
    positioner.within_backdrop = pane_size.is_some();

    div()
        .id(id)
        .occlude()
        .track_focus(&nav.focus_handle)
        .absolute()
        .inset_0()
        .on_key_down(move |ev: &KeyDownEvent, window, cx| {
            let mods = ev.keystroke.modifiers;
            if mods.platform || mods.control {
                return;
            }
            cx.stop_propagation();
            match ev.keystroke.key.as_str() {
                key @ ("down" | "up" | "home" | "end") => {
                    let next = {
                        let mut g = n_k.inner.borrow_mut();
                        let next = match key {
                            "down" => step_enabled_menu_index(g.active_index, &enabled_indices, 1),
                            "up" => step_enabled_menu_index(g.active_index, &enabled_indices, -1),
                            "home" => enabled_indices.first().copied(),
                            _ => enabled_indices.last().copied(),
                        };
                        g.active_index = next;
                        next
                    };
                    if let Some(idx) = next {
                        n_k.scroll.scroll_to_item(idx);
                        cx.notify(entity_id);
                        window.refresh();
                    }
                }
                "enter" | "space" => {
                    let target = n_k.inner.borrow().active_index;
                    if let Some(idx) = target
                        && let Some((_, close, handler)) = enabled_actions.iter().find(|(i, _, _)| *i == idx)
                    {
                        if *close {
                            n_k.mark_closed();
                        }
                        (handler)(&synthetic_mouse_down(), window, cx);
                        if *close {
                            restore_if_still_focused(&n_k.focus_handle, r_k.as_ref(), window);
                        }
                    }
                }
                "escape" => {
                    n_k.mark_closed();
                    (d_k)(&synthetic_mouse_down(), window, cx);
                    restore_if_still_focused(&n_k.focus_handle, r_k.as_ref(), window);
                }
                _ => {}
            }
        })
        .on_mouse_down(MouseButton::Left, move |ev, window, cx| {
            cx.stop_propagation();
            if n_l.inner.borrow().was_open {
                n_l.mark_closed();
                (d_l)(ev, window, cx);
                restore_if_still_focused(&n_l.focus_handle, r_l.as_ref(), window);
            }
        })
        .on_mouse_down(MouseButton::Right, move |ev, window, cx| {
            cx.stop_propagation();
            if n_r.inner.borrow().was_open {
                n_r.mark_closed();
                (d_r)(ev, window, cx);
                restore_if_still_focused(&n_r.focus_handle, r_r.as_ref(), window);
            }
        })
        .child(positioner)
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn step_enabled_menu_index_skips_non_actions_and_wraps() {
        assert_eq!(step_enabled_menu_index(None, &[], 1), None);
        let enabled = [1, 3, 6];
        assert_eq!(step_enabled_menu_index(None, &enabled, 1), Some(1));
        assert_eq!(step_enabled_menu_index(None, &enabled, -1), Some(6));
        assert_eq!(step_enabled_menu_index(Some(1), &enabled, 1), Some(3));
        assert_eq!(step_enabled_menu_index(Some(6), &enabled, 1), Some(1));
        assert_eq!(step_enabled_menu_index(Some(1), &enabled, -1), Some(6));
    }

    #[test]
    fn context_menu_nav_inner_drop_decrements_occlusion_tracker() {
        let tracker = Arc::new(OverlayOcclusionTracker::new());
        {
            let mut inner = ContextMenuNavInner::default();
            inner.occlusion = Some(Arc::clone(&tracker));
            tracker.inc_menu();
            inner.was_open = true;
            assert!(tracker.is_occluded());
            assert_eq!(tracker.dynamic_menu_count(), 1);
        }
        assert!(!tracker.is_occluded());
        assert_eq!(tracker.dynamic_menu_count(), 0);
    }
}
