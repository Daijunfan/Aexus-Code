//! Native VS Code Modern confirmation dialog modal primitive.
//!
//! Styled directly to official VS Code Dark Modern & Light Modern:
//! - Centered `420px` wide dialog over an occluded `rgba(0, 0, 0, 0.45)` backdrop.
//! - Official `menu.background` (`#1F1F1F` Dark / `#FFFFFF` Light), `1px menu.border` (`#454545` / `#CECECE`), `6px` radius.
//! - Warning / Info / Danger `16px` header icon + `14px` SemiBold title, optional rich preview
//!   line, body copy, optional muted hint, crisp `16px` `2px`-radius checkbox, and right-aligned
//!   official VS Code Secondary / Primary / Danger action buttons with high-visibility keyboard focus rings.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use aexus_design::{ColorRgba, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, App, BoxShadow, EntityId, FocusHandle, FontWeight, KeyDownEvent, MouseButton,
    SharedString, Window, canvas, div, hsla, point, px, rgb, rgba,
};

use super::tree_row::ensure_wcag_contrast;
use crate::assets::{codicon, icon};
use crate::state::{OverlayOcclusionGlobal, OverlayOcclusionTracker, UiBoundsRegistry};
use crate::theme::{ICON_BADGE_PX, ICON_TOOLBAR_PX, hsla_color, mono_font, rgba_color, sp, ui_font};

fn modal_bounds_probe(selector: impl Into<String>, registry: &UiBoundsRegistry) -> AnyElement {
    let selector = selector.into();
    let registry = registry.clone();
    canvas(
        move |bounds, _window, _cx| registry.record_bounds(selector.clone(), bounds),
        |_, _, _, _| {},
    )
    .absolute()
    .inset_0()
    .into_any_element()
}

/// Callback signature for modal buttons, checkboxes, and dismiss actions.
pub type ModalClickHandler = Rc<dyn Fn(&mut Window, &mut App) + 'static>;

/// Semantic tone controlling the header icon and accent color.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum ModalTone {
    Warning,
    Info,
    Danger,
}

/// Visual prominence variant for modal footer action buttons.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum ModalButtonKind {
    Primary,
    Secondary,
    Danger,
}

/// Declarative action button in a confirmation modal footer.
pub struct ModalButton {
    pub id: SharedString,
    pub label: SharedString,
    pub kind: ModalButtonKind,
    pub disabled: bool,
    pub on_click: ModalClickHandler,
}

impl ModalButton {
    pub fn primary(
        id: impl Into<SharedString>,
        label: impl Into<SharedString>,
        on_click: impl Fn(&mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            kind: ModalButtonKind::Primary,
            disabled: false,
            on_click: Rc::new(on_click),
        }
    }

    pub fn secondary(
        id: impl Into<SharedString>,
        label: impl Into<SharedString>,
        on_click: impl Fn(&mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            kind: ModalButtonKind::Secondary,
            disabled: false,
            on_click: Rc::new(on_click),
        }
    }

    pub fn danger(
        id: impl Into<SharedString>,
        label: impl Into<SharedString>,
        on_click: impl Fn(&mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            kind: ModalButtonKind::Danger,
            disabled: false,
            on_click: Rc::new(on_click),
        }
    }
}

/// Optional confirmation checkbox (e.g. "Also delete local CLI session transcript file on disk").
pub struct ModalCheckbox {
    pub id: SharedString,
    pub label: SharedString,
    pub detail: Option<SharedString>,
    pub checked: bool,
    pub on_toggle: ModalClickHandler,
}

impl ModalCheckbox {
    pub fn new(
        id: impl Into<SharedString>,
        label: impl Into<SharedString>,
        detail: Option<impl Into<SharedString>>,
        checked: bool,
        on_toggle: impl Fn(&mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id: id.into(),
            label: label.into(),
            detail: detail.map(Into::into),
            checked,
            on_toggle: Rc::new(on_toggle),
        }
    }
}

#[derive(Default)]
struct ModalNavInner {
    active_button: Option<usize>,
    was_open: bool,
    last_id: Option<&'static str>,
    occlusion: Option<Arc<OverlayOcclusionTracker>>,
}

pub(crate) fn step_enabled_modal_button(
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

impl Drop for ModalNavInner {
    fn drop(&mut self) {
        if self.was_open {
            self.was_open = false;
            if let Some(ref tracker) = self.occlusion {
                tracker.dec_menu();
            }
        }
    }
}

/// Persistent focus controller for a view's confirmation modal so `Esc`/`Enter` work immediately
/// upon opening, restore owner focus upon dismissal, and automatically occlude native `WKWebView`s
/// while open.
#[derive(Clone)]
pub struct ModalNav {
    pub focus_handle: FocusHandle,
    entity_id: EntityId,
    inner: Rc<RefCell<ModalNavInner>>,
}

impl ModalNav {
    pub fn new<V: 'static>(cx: &mut gpui::Context<V>) -> Self {
        let occlusion = cx
            .try_global::<OverlayOcclusionGlobal>()
            .map(|g| Arc::clone(&g.0));
        let mut inner = ModalNavInner::default();
        inner.occlusion = occlusion;
        Self {
            focus_handle: cx.focus_handle(),
            entity_id: cx.entity_id(),
            inner: Rc::new(RefCell::new(inner)),
        }
    }

    /// Explicitly attaches an [`OverlayOcclusionTracker`] (useful when constructed outside a workbench).
    pub fn with_occlusion(self, tracker: Arc<OverlayOcclusionTracker>) -> Self {
        let mut inner = self.inner.borrow_mut();
        if inner.was_open && inner.occlusion.is_none() {
            tracker.inc_menu();
        }
        inner.occlusion = Some(tracker);
        drop(inner);
        self
    }

    pub fn mark_closed(&self) {
        let occ = {
            let mut inner = self.inner.borrow_mut();
            let was_open = inner.was_open;
            inner.active_button = None;
            inner.was_open = false;
            inner.last_id = None;
            was_open.then(|| inner.occlusion.clone()).flatten()
        };
        if let Some(tracker) = occ {
            tracker.dec_menu();
        }
    }

    fn sync_open(
        &self,
        id: &'static str,
        default_active: Option<usize>,
        window: &mut Window,
    ) -> Option<usize> {
        let mut inner = self.inner.borrow_mut();
        if !inner.was_open || inner.last_id != Some(id) {
            let became_open = !inner.was_open;
            let occ = became_open.then(|| inner.occlusion.clone()).flatten();
            inner.was_open = true;
            inner.last_id = Some(id);
            inner.active_button = default_active;
            drop(inner);
            if let Some(tracker) = occ {
                tracker.inc_menu();
            }
            window.focus(&self.focus_handle);
            return default_active;
        }
        inner.active_button
    }
}

/// Declarative confirmation dialog specification.
pub struct ConfirmModalSpec {
    pub id: &'static str,
    pub width_px: f32,
    pub tone: ModalTone,
    pub title: SharedString,
    pub preview_row: Option<AnyElement>,
    pub body: SharedString,
    pub hint: Option<SharedString>,
    pub checkbox: Option<ModalCheckbox>,
    pub buttons: Vec<ModalButton>,
    pub restore_focus: Option<FocusHandle>,
    pub bounds_registry: Option<UiBoundsRegistry>,
    pub on_cancel: ModalClickHandler,
    pub on_enter: Option<ModalClickHandler>,
}

impl ConfirmModalSpec {
    pub fn new(
        id: &'static str,
        tone: ModalTone,
        title: impl Into<SharedString>,
        body: impl Into<SharedString>,
        on_cancel: impl Fn(&mut Window, &mut App) + 'static,
    ) -> Self {
        Self {
            id,
            width_px: 420.0,
            tone,
            title: title.into(),
            preview_row: None,
            body: body.into(),
            hint: None,
            checkbox: None,
            buttons: Vec::new(),
            restore_focus: None,
            bounds_registry: None,
            on_cancel: Rc::new(on_cancel),
            on_enter: None,
        }
    }

    pub fn bounds_registry(mut self, registry: UiBoundsRegistry) -> Self {
        self.bounds_registry = Some(registry);
        self
    }

    pub fn width(mut self, width_px: f32) -> Self {
        self.width_px = width_px;
        self
    }

    pub fn preview_row(mut self, el: AnyElement) -> Self {
        self.preview_row = Some(el);
        self
    }

    pub fn hint(mut self, hint: impl Into<SharedString>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    pub fn checkbox(mut self, checkbox: ModalCheckbox) -> Self {
        self.checkbox = Some(checkbox);
        self
    }

    pub fn button(mut self, button: ModalButton) -> Self {
        self.buttons.push(button);
        self
    }

    pub fn buttons(mut self, buttons: Vec<ModalButton>) -> Self {
        self.buttons = buttons;
        self
    }

    pub fn restore_focus(mut self, fh: Option<FocusHandle>) -> Self {
        self.restore_focus = fh;
        self
    }

    pub fn on_enter(mut self, on_enter: impl Fn(&mut Window, &mut App) + 'static) -> Self {
        self.on_enter = Some(Rc::new(on_enter));
        self
    }

    /// Preset matching `ux_spec.md` §5.3 **ADE Permanent Delete Session** confirmation modal
    /// with `[Hide Instead]`, `[Cancel]`, and `[Delete Permanently]`.
    #[allow(clippy::too_many_arguments)]
    pub fn delete_session(
        preview_row: AnyElement,
        checkbox: Option<ModalCheckbox>,
        restore_focus: Option<FocusHandle>,
        on_hide_instead: impl Fn(&mut Window, &mut App) + 'static,
        on_cancel: impl Fn(&mut Window, &mut App) + 'static,
        on_delete_permanently: impl Fn(&mut Window, &mut App) + 'static,
    ) -> Self {
        let cancel_rc: ModalClickHandler = Rc::new(on_cancel);
        let cancel_btn_cb = Rc::clone(&cancel_rc);
        Self {
            id: "ade-delete-session-modal",
            width_px: 420.0,
            tone: ModalTone::Warning,
            title: "Delete Session Permanently?".into(),
            preview_row: Some(preview_row),
            body: "This will stop the session process if running, close its tab, and permanently delete it (including its transcript file when checked). It cannot be re-imported.".into(),
            hint: Some(
                "Only want to remove it from Aexus Code without losing history? Use 'Remove from App' — you can restore or re-import it anytime.".into(),
            ),
            checkbox,
            buttons: vec![
                ModalButton::secondary("modal-hide-instead-btn", "Remove from App", on_hide_instead),
                ModalButton {
                    id: "modal-cancel-btn".into(),
                    label: "Cancel".into(),
                    kind: ModalButtonKind::Secondary,
                    disabled: false,
                    on_click: cancel_btn_cb,
                },
                ModalButton::danger(
                    "modal-delete-permanently-btn",
                    "Delete Permanently",
                    on_delete_permanently,
                ),
            ],
            restore_focus,
            bounds_registry: None,
            on_cancel: cancel_rc,
            on_enter: None,
        }
    }
}

/// Renders a native VS Code confirmation dialog over a dimmed `rgba(0, 0, 0, 0.45)` backdrop.
pub fn render_confirm_modal(
    spec: ConfirmModalSpec,
    theme: &ThemeTokens,
    nav: &ModalNav,
    window: &mut Window,
) -> AnyElement {
    let ConfirmModalSpec {
        id,
        width_px,
        tone,
        title,
        preview_row,
        body,
        hint,
        checkbox,
        buttons,
        restore_focus,
        bounds_registry,
        on_cancel,
        on_enter,
    } = spec;

    let default_active_btn = buttons
        .iter()
        .position(|b| !b.disabled && b.kind == ModalButtonKind::Primary);
    let active_btn_idx = nav.sync_open(id, default_active_btn, window);
    let entity_id = nav.entity_id;

    let is_dark = theme.appearance.is_dark();
    let dialog_bg_rgba = if is_dark {
        ColorRgba::from_rgb(0x1F1F1F)
    } else {
        ColorRgba::from_rgb(0xFFFFFF)
    };
    let dialog_border_rgba = if is_dark {
        ColorRgba::from_rgb(0x454545)
    } else {
        ColorRgba::from_rgb(0xCECECE)
    };
    let preview_bg_rgba = if is_dark {
        ColorRgba::from_rgb(0x2B2B2B)
    } else {
        ColorRgba::from_rgb(0xF8F8F8)
    };
    let backdrop_col = rgba_color(ColorRgba::from_rgba(0, 0, 0, 115)); // rgba(0, 0, 0, 0.45)

    let (tone_icon, raw_tone_col) = match tone {
        ModalTone::Warning => (icon::WARNING, theme.status_waiting),
        ModalTone::Info => (icon::INFO, theme.accent),
        ModalTone::Danger => (icon::ERROR, theme.status_error),
    };
    let tone_color = ensure_wcag_contrast(raw_tone_col, dialog_bg_rgba, 4.6);

    // Official VS Code button.secondaryBackground / button.secondaryHoverBackground:
    // Dark Modern: #313131 -> hover #3C3C3C, fg #CCCCCC
    // Light Modern: #E5E5E5 -> hover #CCCCCC, fg #3B3B3B
    let sec_base_rgba = if theme.button_sec_bg.a() == 0 {
        if is_dark {
            ColorRgba::from_rgb(0x313131)
        } else {
            ColorRgba::from_rgb(0xE5E5E5)
        }
    } else {
        theme.button_sec_bg
    };
    let sec_hover_bg = if is_dark {
        rgba_color(ColorRgba::from_rgb(0x3C3C3C))
    } else {
        rgba_color(ColorRgba::from_rgb(0xCCCCCC))
    };
    let sec_press_bg = rgba_color(theme.toolbar_active_bg);
    let sec_fg_rgba = ensure_wcag_contrast(theme.text_primary, sec_base_rgba, 4.6);

    let primary_press_bg = rgba_color(theme.button_bg.with_alpha(0.84));
    let danger_hover_bg = if is_dark {
        rgba_color(ColorRgba::from_rgb(0xD93838))
    } else {
        rgba_color(ColorRgba::from_rgb(0xB92529))
    };
    let danger_press_bg = if is_dark {
        rgba_color(ColorRgba::from_rgb(0xB82C2C))
    } else {
        rgba_color(ColorRgba::from_rgb(0x9E1C20))
    };
    let max_dialog_h = (window.viewport_size().height - px(32.0)).max(px(160.0));

    let body_fg = ensure_wcag_contrast(theme.text_primary, dialog_bg_rgba, 7.0);
    let hint_fg = ensure_wcag_contrast(theme.text_muted, dialog_bg_rgba, 4.55);

    let dialog_selector = format!("{id}-dialog");
    let mut dialog = div()
        .id(SharedString::from(dialog_selector.clone()))
        .debug_selector(move || format!("{id}-dialog"))
        .relative()
        .w(sp(width_px))
        .max_w_full()
        .max_h(max_dialog_h)
        .overflow_y_scroll()
        .p(sp(18.0))
        .rounded(px(6.0))
        .bg(rgba_color(dialog_bg_rgba))
        .border_1()
        .border_color(rgba_color(dialog_border_rgba))
        .shadow(vec![BoxShadow {
            color: hsla(0.0, 0.0, 0.0, if is_dark { 0.48 } else { 0.22 }),
            offset: point(px(0.0), px(4.0)),
            blur_radius: px(16.0),
            spread_radius: px(0.0),
        }])
        .font(ui_font())
        .flex()
        .flex_col()
        .gap(sp(10.0))
        .on_mouse_down(MouseButton::Left, |_ev, _w, cx| cx.stop_propagation())
        .when_some(bounds_registry.as_ref(), |el, reg| {
            el.child(modal_bounds_probe(dialog_selector.clone(), reg))
        })
        .child(
            div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(sp(8.0))
                .child(codicon(tone_icon, ICON_TOOLBAR_PX, hsla_color(tone_color)))
                .child(
                    div()
                        .min_w_0()
                        .flex_1()
                        .text_size(sp(14.0))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgba_color(theme.text_strong))
                        .child(title),
                ),
        );

    if let Some(preview) = preview_row {
        dialog = dialog.child(
            div()
                .flex_shrink_0()
                .w_full()
                .overflow_hidden()
                .px(sp(10.0))
                .py(sp(6.0))
                .rounded(px(4.0))
                .bg(rgba_color(preview_bg_rgba))
                .border_1()
                .border_color(rgba_color(theme.border_subtle))
                .child(preview),
        );
    }

    dialog = dialog.child(
        div()
            .text_size(sp(13.0))
            .line_height(sp(18.0))
            .text_color(rgba_color(body_fg))
            .child(body),
    );

    if let Some(hint_text) = hint {
        dialog = dialog.child(
            div()
                .text_size(sp(12.0))
                .line_height(sp(17.0))
                .text_color(rgba_color(hint_fg))
                .child(hint_text),
        );
    }

    if let Some(cb) = checkbox {
        let cb_selector = cb.id.to_string();
        let cb_bounds_key = cb_selector.clone();
        let checked = cb.checked;
        let on_toggle = cb.on_toggle;
        let cb_hover_bg = rgba_color(theme.list_hover_bg);
        let cb_press_bg = rgba_color(theme.toolbar_active_bg);
        let unchecked_bg = if is_dark {
            ColorRgba::from_rgb(0x313131)
        } else {
            ColorRgba::from_rgb(0xF8F8F8)
        };
        let unchecked_border = if is_dark {
            ColorRgba::from_rgb(0x3C3C3C)
        } else {
            ColorRgba::from_rgb(0xCECECE)
        };
        let mut cb_row = div()
            .id(cb.id)
            .debug_selector(move || cb_selector.clone())
            .relative()
            .flex_shrink_0()
            .px(sp(6.0))
            .py(sp(4.0))
            .rounded(px(4.0))
            .flex()
            .items_start()
            .gap(sp(8.0))
            .cursor_pointer()
            .hover(move |s| s.bg(cb_hover_bg))
            .active(move |s| s.bg(cb_press_bg))
            .when_some(bounds_registry.as_ref(), |el, reg| {
                el.child(modal_bounds_probe(cb_bounds_key.clone(), reg))
            })
            .on_mouse_down(MouseButton::Left, move |_ev, window, cx| {
                cx.stop_propagation();
                (on_toggle)(window, cx);
            })
            .child(
                div()
                    .mt(px(1.0))
                    .size(sp(16.0))
                    .rounded(px(3.0))
                    .flex_shrink_0()
                    .bg(if checked {
                        rgba_color(theme.button_bg)
                    } else {
                        rgba_color(unchecked_bg)
                    })
                    .border_1()
                    .border_color(if checked {
                        rgba_color(theme.button_bg)
                    } else {
                        rgba_color(unchecked_border)
                    })
                    .flex()
                    .items_center()
                    .justify_center()
                    .when(checked, |el| {
                        el.child(codicon(
                            icon::CHECK,
                            ICON_BADGE_PX,
                            hsla_color(ColorRgba::from_rgb(0xFFFFFF)),
                        ))
                    }),
            );

        let mut cb_labels = div().min_w_0().flex_1().flex().flex_col().gap(sp(2.0)).child(
            div()
                .min_w_0()
                .text_size(sp(12.0))
                .text_color(rgba_color(body_fg))
                .child(cb.label),
        );
        if let Some(detail) = cb.detail {
            cb_labels = cb_labels.child(
                div()
                    .min_w_0()
                    .font(mono_font())
                    .text_size(sp(11.0))
                    .text_color(rgba_color(hint_fg))
                    .truncate()
                    .child(detail),
            );
        }
        cb_row = cb_row.child(cb_labels);
        dialog = dialog.child(cb_row);
    }

    let mut footer = div()
        .flex_shrink_0()
        .pt(sp(6.0))
        .flex()
        .flex_wrap()
        .items_center()
        .justify_end()
        .gap(sp(8.0));

    let focus_ring_col = rgba_color(theme.border_focus);
    let filled_focus_ring = rgba(0xFFFF_FFDB);
    let subtle_btn_border = if is_dark {
        rgba(0xFFFF_FF14)
    } else {
        rgba(0x0000_001A)
    };
    let mut enabled_buttons: Vec<(usize, ModalClickHandler)> = Vec::new();
    for (idx, btn) in buttons.into_iter().enumerate() {
        let btn_selector = btn.id.to_string();
        let btn_bounds_key = btn_selector.clone();
        let is_active = !btn.disabled && active_btn_idx == Some(idx);
        let (base_bg, hover_bg, press_bg, fg, border) = match btn.kind {
            ModalButtonKind::Primary => (
                rgba_color(theme.button_bg),
                rgba_color(theme.button_hover_bg),
                primary_press_bg,
                rgb(0xFFFFFF),
                Some(if is_active {
                    filled_focus_ring
                } else {
                    subtle_btn_border
                }),
            ),
            ModalButtonKind::Danger => (
                rgba_color(theme.button_danger_bg),
                danger_hover_bg,
                danger_press_bg,
                rgb(0xFFFFFF),
                Some(if is_active {
                    filled_focus_ring
                } else {
                    subtle_btn_border
                }),
            ),
            ModalButtonKind::Secondary => (
                rgba_color(sec_base_rgba),
                sec_hover_bg,
                sec_press_bg,
                rgba_color(sec_fg_rgba),
                Some(if is_active {
                    focus_ring_col
                } else {
                    rgba_color(dialog_border_rgba)
                }),
            ),
        };
        let bg = if is_active { hover_bg } else { base_bg };
        let (nav_btn, nav_hov) = (nav.clone(), nav.clone());
        let restore_btn = restore_focus.clone();
        let on_click = btn.on_click;
        let disabled = btn.disabled;
        if !disabled {
            enabled_buttons.push((idx, Rc::clone(&on_click)));
        }

        let mut el = div()
            .id(btn.id)
            .debug_selector(move || btn_selector.clone())
            .relative()
            .px(sp(12.0))
            .h(sp(28.0))
            .rounded(px(4.0))
            .bg(bg)
            .when_some(border, |d, b| d.border_1().border_color(b))
            .flex()
            .items_center()
            .justify_center()
            .whitespace_nowrap()
            .text_size(sp(12.0))
            .when(
                matches!(btn.kind, ModalButtonKind::Primary | ModalButtonKind::Danger),
                |d| d.font_weight(FontWeight::MEDIUM),
            )
            .text_color(fg)
            .when(disabled, |d| d.opacity(0.5).cursor_default())
            .when(!disabled, |d| {
                d.cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .active(move |s| s.bg(press_bg))
                    .on_hover(move |hovered: &bool, window, cx| {
                        let mut g = nav_hov.inner.borrow_mut();
                        let next = if *hovered {
                            Some(idx)
                        } else if g.active_button == Some(idx) {
                            None
                        } else {
                            g.active_button
                        };
                        if g.active_button != next {
                            g.active_button = next;
                            drop(g);
                            cx.notify(entity_id);
                            window.refresh();
                        }
                    })
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(move |_ev, window, cx| {
                        cx.stop_propagation();
                        nav_btn.mark_closed();
                        (on_click)(window, cx);
                        if nav_btn.focus_handle.is_focused(window)
                            && let Some(ref fh) = restore_btn
                        {
                            window.focus(fh);
                        }
                    })
            })
            .when_some(bounds_registry.as_ref(), |d, reg| {
                d.child(modal_bounds_probe(btn_bounds_key.clone(), reg))
            })
            .child(btn.label);
        if matches!(btn.kind, ModalButtonKind::Primary) {
            el = el.px(sp(14.0));
        }
        footer = footer.child(el);
    }

    dialog = dialog.child(footer);

    let enabled_indices: Vec<usize> = enabled_buttons.iter().map(|(i, _)| *i).collect();
    let nav_key = nav.clone();
    let restore_key = restore_focus.clone();
    let cancel_key = Rc::clone(&on_cancel);

    let nav_bg = nav.clone();
    let restore_bg = restore_focus;
    let cancel_bg = on_cancel;

    div()
        .id(id)
        .debug_selector(move || format!("{id}-backdrop"))
        .occlude()
        .track_focus(&nav.focus_handle)
        .absolute()
        .inset_0()
        .px(sp(16.0))
        .bg(backdrop_col)
        .flex()
        .items_center()
        .justify_center()
        .on_key_down(move |ev: &KeyDownEvent, window, cx| {
            let key = ev.keystroke.key.as_str();
            let mods = ev.keystroke.modifiers;
            if mods.platform || mods.control {
                return;
            }
            match key {
                "tab" | "left" | "right" | "up" | "down" => {
                    cx.stop_propagation();
                    let delta = if key == "left" || key == "up" || (key == "tab" && mods.shift) {
                        -1
                    } else {
                        1
                    };
                    let mut g = nav_key.inner.borrow_mut();
                    let next = step_enabled_modal_button(g.active_button, &enabled_indices, delta);
                    if g.active_button != next {
                        g.active_button = next;
                        drop(g);
                        cx.notify(entity_id);
                        window.refresh();
                    }
                }
                "escape" => {
                    cx.stop_propagation();
                    nav_key.mark_closed();
                    (cancel_key)(window, cx);
                    if nav_key.focus_handle.is_focused(window)
                        && let Some(ref fh) = restore_key
                    {
                        window.focus(fh);
                    }
                }
                "space" => {
                    cx.stop_propagation();
                    let active_idx = nav_key.inner.borrow().active_button;
                    if let Some(idx) = active_idx
                        && let Some((_, cb)) = enabled_buttons.iter().find(|(i, _)| *i == idx)
                    {
                        nav_key.mark_closed();
                        (cb)(window, cx);
                        if nav_key.focus_handle.is_focused(window)
                            && let Some(ref fh) = restore_key
                        {
                            window.focus(fh);
                        }
                    }
                }
                "enter" => {
                    cx.stop_propagation();
                    let active_idx = nav_key.inner.borrow().active_button;
                    if let Some(idx) = active_idx
                        && let Some((_, cb)) = enabled_buttons.iter().find(|(i, _)| *i == idx)
                    {
                        nav_key.mark_closed();
                        (cb)(window, cx);
                        if nav_key.focus_handle.is_focused(window)
                            && let Some(ref fh) = restore_key
                        {
                            window.focus(fh);
                        }
                    } else if let Some(ref enter_cb) = on_enter {
                        nav_key.mark_closed();
                        (enter_cb)(window, cx);
                        if nav_key.focus_handle.is_focused(window)
                            && let Some(ref fh) = restore_key
                        {
                            window.focus(fh);
                        }
                    }
                }
                _ => {
                    cx.stop_propagation();
                }
            }
        })
        .on_mouse_down(MouseButton::Left, move |_ev, window, cx| {
            cx.stop_propagation();
            nav_bg.mark_closed();
            (cancel_bg)(window, cx);
            if nav_bg.focus_handle.is_focused(window)
                && let Some(ref fh) = restore_bg
            {
                window.focus(fh);
            }
        })
        .child(dialog)
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn step_enabled_modal_button_cycles_cleanly() {
        assert_eq!(step_enabled_modal_button(None, &[], 1), None);
        let enabled = [0, 2];
        assert_eq!(step_enabled_modal_button(None, &enabled, 1), Some(0));
        assert_eq!(step_enabled_modal_button(None, &enabled, -1), Some(2));
        assert_eq!(step_enabled_modal_button(Some(0), &enabled, 1), Some(2));
        assert_eq!(step_enabled_modal_button(Some(2), &enabled, 1), Some(0));
        assert_eq!(step_enabled_modal_button(Some(0), &enabled, -1), Some(2));
    }

    #[test]
    fn modal_nav_inner_drop_decrements_occlusion_tracker() {
        let tracker = Arc::new(OverlayOcclusionTracker::new());
        {
            let mut inner = ModalNavInner::default();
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
