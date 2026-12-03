//! Docked VS Code Find-in-Terminal overlay powered by [`NativeTextInput`] and
//! the VT actor's scrollback/grid search.

use std::sync::Arc;

use aexus_contract::TerminalId;
use aexus_terminal::vt_actor::TerminalSearchMatch;
use gpui::prelude::*;
use gpui::{
    AnyElement, BoxShadow, Context, Entity, MouseButton, Subscription, Window, div, hsla, point,
    px,
};

use crate::assets::{chrome_tooltip_live, codicon, icon};
use crate::components::{
    NativeTextInput, TextInputEvent, TextInputOptions, step_find_match,
};
use crate::state::WorkbenchContext;
use crate::theme::{ICON_TOOLBAR_PX, hsla_color, rgba_color, sp};

use super::TerminalGridView;

/// Persistent Find-in-Terminal state owned by [`TerminalGridView`].
pub(super) struct TerminalFindState {
    pub(super) open: bool,
    pub(super) input: Entity<NativeTextInput>,
    pub(super) matches: Vec<TerminalSearchMatch>,
    pub(super) active_idx: Option<usize>,
    pub(super) highlighted_terminal: Option<TerminalId>,
    pub(super) shift_enter_pending: bool,
    _sub: Subscription,
}

impl TerminalFindState {
    pub(super) fn new(
        ctx: Arc<WorkbenchContext>,
        window: &mut Window,
        cx: &mut Context<TerminalGridView>,
    ) -> Self {
        let theme = ctx.theme();
        let theme_ctx = Arc::clone(&ctx);
        let options = TextInputOptions::new("term-find-input")
            .debug_selector("term-find-input")
            .placeholder("Find")
            .height_px(24.0)
            .radius_px(4.0)
            .show_clear_button(true);

        let input = cx.new(|input_cx| {
            NativeTextInput::new(options, theme, input_cx)
                .with_theme_provider(Arc::new(move || theme_ctx.theme()))
        });

        let sub = cx.subscribe_in(
            &input,
            window,
            |this, _input, event: &TextInputEvent, window, cx| match event {
                TextInputEvent::Changed(_) => {
                    if this.find.open {
                        this.find.active_idx = None;
                        this.find_recompute_matches(true, cx);
                        cx.notify();
                    }
                }
                TextInputEvent::Submitted(_) => {
                    let forward = !std::mem::take(&mut this.find.shift_enter_pending);
                    this.find_navigate_match(forward, cx);
                }
                TextInputEvent::Cancelled => {
                    this.close_find_bar(window, cx);
                }
                TextInputEvent::Focused | TextInputEvent::Blurred => {}
            },
        );

        Self {
            open: false,
            input,
            matches: Vec::new(),
            active_idx: None,
            highlighted_terminal: None,
            shift_enter_pending: false,
            _sub: sub,
        }
    }

    pub(super) fn query(&self, cx: &Context<TerminalGridView>) -> String {
        self.input.read(cx).text().to_owned()
    }
}

impl TerminalGridView {
    pub(super) fn open_find_bar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.context_menu = None;
        self.grid_menu_open = false;
        self.find.open = true;
        self.find.shift_enter_pending = false;
        let input = self.find.input.clone();
        input.update(cx, |inp, inp_cx| {
            if !inp.text().is_empty() {
                inp.select_all(inp_cx);
            }
            inp.focus(window);
        });
        self.find_recompute_matches(true, cx);
        cx.notify();
    }

    pub(super) fn close_find_bar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.find.open {
            return;
        }
        self.find.open = false;
        self.find.shift_enter_pending = false;
        self.find.matches.clear();
        self.find.active_idx = None;
        self.clear_canvas_find_highlights(cx);
        self.focus_active_terminal(window, cx);
        cx.notify();
    }

    pub(super) fn clear_canvas_find_highlights(&mut self, cx: &mut Context<Self>) {
        if let Some(prev_tid) = self.find.highlighted_terminal.take()
            && let Some(slot) = self.canvases.get(&prev_tid)
        {
            slot.entity
                .update(cx, |canvas, c_cx| canvas.set_find_highlights(Vec::new(), None, c_cx));
        }
    }

    /// Invalidate Find results after a clear without immediately reusing
    /// pre-clear scrollback coordinates while the VT actor processes it.
    pub(super) fn invalidate_find_after_clear(
        &mut self,
        tid: &TerminalId,
        cx: &mut Context<Self>,
    ) {
        if self.find.highlighted_terminal.as_ref() == Some(tid)
            || self.focused_terminal_id().as_ref() == Some(tid)
        {
            self.clear_canvas_find_highlights(cx);
            self.find.matches.clear();
            self.find.active_idx = None;
            if self.find.open && self.focused_terminal_id().as_ref() == Some(tid) {
                self.find.highlighted_terminal = Some(tid.clone());
            }
            cx.notify();
        }
    }

    /// A pane switch need not mutate the registry generation. Reconcile the
    /// search owner independently so old matches never navigate another PTY.
    pub(super) fn sync_find_target(&mut self, cx: &mut Context<Self>) {
        if !self.find.open || self.find.query(cx).is_empty() {
            return;
        }
        let target = self.focused_terminal_id();
        if target != self.find.highlighted_terminal {
            self.find_recompute_matches(false, cx);
        }
    }

    pub(super) fn find_recompute_matches(
        &mut self,
        jump_to_match: bool,
        cx: &mut Context<Self>,
    ) {
        let query = self.find.query(cx);
        if query.is_empty() {
            self.find.matches.clear();
            self.find.active_idx = None;
            self.clear_canvas_find_highlights(cx);
            return;
        }

        let Some(tid) = self.focused_terminal_id() else {
            self.find.matches.clear();
            self.find.active_idx = None;
            self.clear_canvas_find_highlights(cx);
            return;
        };

        if self.find.highlighted_terminal.as_ref() != Some(&tid) {
            self.find.active_idx = None;
            self.clear_canvas_find_highlights(cx);
        }
        // Search real terminal cells (including wide-character columns and
        // scrollback offsets), not flattened text character indices.
        self.find.matches = self
            .ctx
            .terminal_registry
            .read()
            .ok()
            .and_then(|reg| reg.search_text(&tid, &query).ok())
            .unwrap_or_default();
        if self.find.matches.is_empty() {
            self.find.active_idx = None;
        } else {
            let next_idx = match self.find.active_idx {
                Some(idx) if idx < self.find.matches.len() => idx,
                _ => self.find.matches.len().saturating_sub(1),
            };
            self.find.active_idx = Some(next_idx);
            if jump_to_match {
                self.scroll_to_active_find_match(&tid);
            }
        }

        self.push_find_highlights_to_canvas(&tid, cx);
    }

    pub(super) fn find_navigate_match(&mut self, forward: bool, cx: &mut Context<Self>) {
        if !self.find.open || self.find.query(cx).is_empty() {
            return;
        }
        if self.focused_terminal_id() != self.find.highlighted_terminal
            || self.find.matches.is_empty()
        {
            self.find_recompute_matches(true, cx);
            cx.notify();
            return;
        }
        self.find.active_idx =
            step_find_match(self.find.active_idx, self.find.matches.len(), forward);
        if let Some(tid) = self.focused_terminal_id() {
            self.scroll_to_active_find_match(&tid);
            self.push_find_highlights_to_canvas(&tid, cx);
        }
        cx.notify();
    }

    fn push_find_highlights_to_canvas(&mut self, tid: &TerminalId, cx: &mut Context<Self>) {
        if self.find.highlighted_terminal.as_ref() != Some(tid) {
            self.clear_canvas_find_highlights(cx);
        }
        if let Some(slot) = self.canvases.get(tid) {
            let matches = self.find.matches.clone();
            let active = self.find.active_idx;
            slot.entity.update(cx, |canvas, c_cx| {
                canvas.set_find_highlights(matches, active, c_cx);
            });
            self.find.highlighted_terminal = Some(tid.clone());
        }
    }

    fn scroll_to_active_find_match(&self, tid: &TerminalId) {
        let Some(idx) = self.find.active_idx else {
            return;
        };
        let Some(m) = self.find.matches.get(idx) else {
            return;
        };
        if let Ok(reg) = self.ctx.terminal_registry.read()
            && let Ok(snap) = reg.snapshot(tid)
        {
            let target_row = (snap.rows as i32) / 2;
            let desired_offset = (target_row - m.grid_line).clamp(0, snap.history_size as i32);
            let delta = desired_offset - snap.display_offset as i32;
            if delta != 0 {
                let _ = reg.scroll_display(tid, delta);
            }
        }
    }

    pub(super) fn render_find_bar(&self, cx: &mut Context<Self>) -> AnyElement {
        let t = self.ctx.theme();
        let is_dark = t.appearance.is_dark();
        let suppress_tips = self.tooltips_suppressed();
        let hover_bg = rgba_color(t.toolbar_hover_bg);
        let active_bg = rgba_color(t.toolbar_active_bg);
        let query = self.find.query(cx);
        let no_results = !query.is_empty() && self.find.matches.is_empty();
        let counter_text = if query.is_empty() {
            String::new()
        } else if self.find.matches.is_empty() {
            "No results".to_owned()
        } else {
            let cur = self.find.active_idx.unwrap_or(0) + 1;
            format!("{cur} of {}", self.find.matches.len())
        };

        div()
            .id("term-find-bar")
            .debug_selector(|| "term-find-bar".to_owned())
            .absolute()
            .top_0()
            .right(sp(16.0))
            .h(sp(34.0))
            .px(sp(6.0))
            .rounded_bl(px(6.0))
            .rounded_br(px(6.0))
            .bg(rgba_color(t.menu_bg))
            .border_l_1()
            .border_r_1()
            .border_b_1()
            .border_color(rgba_color(if no_results {
                t.status_error
            } else {
                t.menu_border
            }))
            .shadow(vec![BoxShadow {
                color: hsla(0.0, 0.0, 0.0, if is_dark { 0.36 } else { 0.14 }),
                offset: point(px(0.0), px(2.0)),
                blur_radius: px(8.0),
                spread_radius: px(0.0),
            }])
            .flex()
            .items_center()
            .gap(sp(4.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
            .child(div().w(sp(184.0)).child(self.find.input.clone()))
            .child(
                div()
                    .min_w(sp(60.0))
                    .px(sp(4.0))
                    .text_size(sp(12.0))
                    .whitespace_nowrap()
                    .text_color(rgba_color(if no_results {
                        t.status_error.ensure_min_contrast(t.menu_bg, 4.5)
                    } else {
                        t.text_muted
                    }))
                    .child(counter_text),
            )
            .child(
                div()
                    .id("term-find-prev")
                    .debug_selector(|| "term-find-prev".to_owned())
                    .size(sp(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .active(move |s| s.bg(active_bg))
                    .when(!suppress_tips, |el| {
                        el.tooltip(chrome_tooltip_live(
                            "Previous Match",
                            Some("⇧↵".to_owned()),
                            Arc::clone(&self.ctx),
                        ))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _w, cx| {
                            cx.stop_propagation();
                            this.find_navigate_match(false, cx);
                        }),
                    )
                    .child(codicon(
                        icon::ARROW_UP,
                        ICON_TOOLBAR_PX,
                        hsla_color(t.text_primary),
                    )),
            )
            .child(
                div()
                    .id("term-find-next")
                    .debug_selector(|| "term-find-next".to_owned())
                    .size(sp(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .active(move |s| s.bg(active_bg))
                    .when(!suppress_tips, |el| {
                        el.tooltip(chrome_tooltip_live(
                            "Next Match",
                            Some("↵".to_owned()),
                            Arc::clone(&self.ctx),
                        ))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, _w, cx| {
                            cx.stop_propagation();
                            this.find_navigate_match(true, cx);
                        }),
                    )
                    .child(codicon(
                        icon::ARROW_DOWN,
                        ICON_TOOLBAR_PX,
                        hsla_color(t.text_primary),
                    )),
            )
            .child(
                div()
                    .id("term-find-close")
                    .debug_selector(|| "term-find-close".to_owned())
                    .size(sp(22.0))
                    .rounded(px(4.0))
                    .flex()
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .hover(move |s| s.bg(hover_bg))
                    .active(move |s| s.bg(active_bg))
                    .when(!suppress_tips, |el| {
                        el.tooltip(chrome_tooltip_live(
                            "Close",
                            Some("Esc".to_owned()),
                            Arc::clone(&self.ctx),
                        ))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            this.close_find_bar(window, cx);
                        }),
                    )
                    .child(codicon(
                        icon::CLOSE,
                        ICON_TOOLBAR_PX,
                        hsla_color(t.text_primary),
                    )),
            )
            .into_any_element()
    }
}
