//! Native VS Code Modern confirmation dialog modal primitive.
//!
//! Styled directly to `ux_spec.md` §5.3:
//! - Centered `420px` wide dialog over an occluded `rgba(0, 0, 0, 0.45)` backdrop.
//! - `theme.menu_bg`, `1px theme.menu_border`, `6px` radius, crisp elevation shadow.
//! - Warning / Info / Danger `16px` header icon + `14px` SemiBold title, optional rich preview
//!   line, body copy, optional muted hint, optional `2px`-radius checkbox with monospace detail,
//!   and right-aligned `4px` Secondary / Cancel / Primary / Danger action buttons.
//! - Full keyboard control: `Esc` cancels & restores focus; `Enter` invokes primary/enter action.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use aexus_design::{ColorRgba, ThemeTokens};
use gpui::prelude::*;
use gpui::{
    AnyElement, App, BoxShadow, FocusHandle, FontWeight, KeyDownEvent, MouseButton, SharedString,
    Window, canvas, div, hsla, point, px, rgb,
};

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
    was_open: bool,
    last_id: Option<&'static str>,
    occlusion: Option<Arc<OverlayOcclusionTracker>>,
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
            inner.was_open = false;
            inner.last_id = None;
            was_open.then(|| inner.occlusion.clone()).flatten()
        };
        if let Some(tracker) = occ {
            tracker.dec_menu();
        }
    }

    fn sync_open(&self, id: &'static str, window: &mut Window) {
        let mut inner = self.inner.borrow_mut();
        if !inner.was_open || inner.last_id != Some(id) {
            let became_open = !inner.was_open;
            let occ = became_open.then(|| inner.occlusion.clone()).flatten();
            inner.was_open = true;
            inner.last_id = Some(id);
            drop(inner);
            if let Some(tracker) = occ {
                tracker.inc_menu();
            }
            window.focus(&self.focus_handle);
        }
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
            body: "This will stop the session process if running, close its tab, and permanently remove it from Aexus Code. It will not reappear on rescan.".into(),
            hint: Some(
                "Want to declutter without losing history? Use 'Hide from Project' instead — you can restore it anytime.".into(),
            ),
            checkbox,
            buttons: vec![
                ModalButton::secondary("modal-hide-instead-btn", "Hide Instead", on_hide_instead),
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
            // Deliberately keep Enter unset on destructive delete so accidental Enter cannot destroy data.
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

    nav.sync_open(id, window);

    let is_dark = theme.appearance.is_dark();
    let backdrop_col = rgba_color(ColorRgba::from_rgba(0, 0, 0, 115)); // rgba(0, 0, 0, 0.45)
    let (tone_icon, tone_color) = match tone {
        ModalTone::Warning => (icon::WARNING, theme.status_waiting),
        ModalTone::Info => (icon::INFO, theme.border_focus),
        ModalTone::Danger => (icon::ERROR, theme.status_error),
    };
    let sec_hover_bg = if is_dark {
        rgba_color(ColorRgba::from_rgb(0x2B2B2B))
    } else {
        rgba_color(ColorRgba::from_rgb(0xE8E8E8))
    };
    let danger_hover_bg = if is_dark {
        rgba_color(ColorRgba::from_rgb(0xD93838))
    } else {
        rgba_color(ColorRgba::from_rgb(0xB92529))
    };

    let dialog_selector = format!("{id}-dialog");
    let mut dialog = div()
        .id(SharedString::from(dialog_selector.clone()))
        .debug_selector(move || format!("{id}-dialog"))
        .relative()
        .w(sp(width_px))
        .max_w_full()
        .p(sp(18.0))
        .rounded(px(6.0))
        .bg(rgba_color(theme.menu_bg))
        .border_1()
        .border_color(rgba_color(theme.menu_border))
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
                .w_full()
                .px(sp(10.0))
                .py(sp(6.0))
                .rounded(px(4.0))
                .bg(rgba_color(theme.surface_2))
                .border_1()
                .border_color(rgba_color(theme.border_subtle))
                .child(preview),
        );
    }

    dialog = dialog.child(
        div()
            .text_size(sp(12.5))
            .line_height(sp(18.0))
            .text_color(rgba_color(theme.text_primary))
            .child(body),
    );

    if let Some(hint_text) = hint {
        dialog = dialog.child(
            div()
                .text_size(sp(12.0))
                .line_height(sp(17.0))
                .text_color(rgba_color(theme.text_muted))
                .child(hint_text),
        );
    }

    if let Some(cb) = checkbox {
        let cb_selector = cb.id.to_string();
        let cb_bounds_key = cb_selector.clone();
        let checked = cb.checked;
        let on_toggle = cb.on_toggle;
        let mut cb_row = div()
            .id(cb.id)
            .debug_selector(move || cb_selector.clone())
            .relative()
            .pt(sp(2.0))
            .flex()
            .items_start()
            .gap(sp(8.0))
            .cursor_pointer()
            .when_some(bounds_registry.as_ref(), |el, reg| {
                el.child(modal_bounds_probe(cb_bounds_key.clone(), reg))
            })
            .on_mouse_down(MouseButton::Left, move |_ev, window, cx| {
                cx.stop_propagation();
                (on_toggle)(window, cx);
            })
            .child(
                div()
                    .mt(sp(1.5))
                    .size(sp(15.0))
                    .rounded(px(2.0))
                    .flex_shrink_0()
                    .bg(if checked {
                        rgba_color(theme.button_bg)
                    } else {
                        rgba_color(theme.input_bg)
                    })
                    .border_1()
                    .border_color(if checked {
                        rgba_color(theme.button_bg)
                    } else {
                        rgba_color(theme.input_border)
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
                .text_size(sp(12.0))
                .text_color(rgba_color(theme.text_primary))
                .child(cb.label),
        );
        if let Some(detail) = cb.detail {
            cb_labels = cb_labels.child(
                div()
                    .min_w_0()
                    .font(mono_font())
                    .text_size(sp(11.0))
                    .text_color(rgba_color(theme.text_muted))
                    .overflow_hidden()
                    .whitespace_nowrap()
                    .child(detail),
            );
        }
        cb_row = cb_row.child(cb_labels);
        dialog = dialog.child(cb_row);
    }

    let mut footer = div()
        .pt(sp(6.0))
        .flex()
        .items_center()
        .justify_end()
        .gap(sp(8.0));

    for btn in buttons {
        let btn_selector = btn.id.to_string();
        let btn_bounds_key = btn_selector.clone();
        let (bg, hover_bg, fg, border) = match btn.kind {
            ModalButtonKind::Primary => (
                rgba_color(theme.button_bg),
                rgba_color(theme.button_hover_bg),
                rgb(0xFFFFFF),
                None,
            ),
            ModalButtonKind::Danger => (
                rgba_color(theme.button_danger_bg),
                danger_hover_bg,
                rgb(0xFFFFFF),
                None,
            ),
            ModalButtonKind::Secondary => (
                rgba_color(theme.button_sec_bg),
                sec_hover_bg,
                rgba_color(theme.text_primary),
                Some(rgba_color(theme.menu_border)),
            ),
        };
        let nav_btn = nav.clone();
        let restore_btn = restore_focus.clone();
        let on_click = btn.on_click;
        let disabled = btn.disabled;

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
            .when(disabled, |d| d.opacity(0.5))
            .when(!disabled, |d| {
                d.cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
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
                "enter" => {
                    cx.stop_propagation();
                    if let Some(ref enter_cb) = on_enter {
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
