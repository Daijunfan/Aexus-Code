//! Extensible Center Viewport Surface Renderer (`SurfacePort` / `SurfaceSnapshot`).
//!
//! Renders declarative `SurfaceBlock`s with VS Code Dark/Light Modern `ThemePalette`,
//! strict `0/2/4/6px` radii (zero `999px` pills), unified `chrome_tooltip`, click-to-copy
//! telemetry cells, and keyboard scrolling (`j`/`k`/`↑`/`↓`/`PageUp`/`PageDown`/`Home`/`End`).

use std::sync::Arc;

use aexus_contract::{CenterViewKind, SurfaceId};
use aexus_design::{ColorRgba, Radii, Spacing, ThemeTokens, TypeScale};
use aexus_surface::{BadgeItem, BadgeTone, SurfaceBlock};
use gpui::prelude::*;
use gpui::{
    AnyElement, ClipboardItem, Context, FocusHandle, Focusable, FontWeight, KeyDownEvent,
    MouseButton, ScrollHandle, SharedString, Window, div, point, px,
};

use crate::assets::{chrome_tooltip, codicon, icon};
use crate::state::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{
    ICON_BADGE_PX, ICON_ROW_PX, ICON_TOOLBAR_PX, ThemePalette, hsla_color, mono_font, rgba_color,
    sp, ui_font,
};

const SURFACE_TOOLBAR_HEIGHT_PX: f32 = 32.0;
const KEYBOARD_SCROLL_STEP_PX: f32 = 64.0;
const KEYBOARD_PAGE_STEP_PX: f32 = 340.0;

/// Center-area declarative surface renderer for extensible `SurfacePort` snapshots.
pub struct SurfaceView {
    ctx: Arc<WorkbenchContext>,
    focus_handle: FocusHandle,
    scroll_handle: ScrollHandle,
    last_action_status: Option<(String, bool)>,
}

impl Focusable for SurfaceView {
    fn focus_handle(&self, _cx: &gpui::App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl SurfaceView {
    pub fn new(ctx: Arc<WorkbenchContext>, _window: &mut Window, cx: &mut Context<Self>) -> Self {
        Self {
            ctx,
            focus_handle: cx.focus_handle(),
            scroll_handle: ScrollHandle::new(),
            last_action_status: None,
        }
    }

    pub fn focus_handle(&self) -> FocusHandle {
        self.focus_handle.clone()
    }

    fn dispatch_surface_action(
        &mut self,
        surface_id: SurfaceId,
        action_id: String,
        payload: serde_json::Value,
        cx: &mut Context<Self>,
    ) {
        let res = self
            .ctx
            .surface_host
            .lock()
            .ok()
            .map(|mut host| host.dispatch_action(&surface_id, &action_id, payload));
        match res {
            Some(Ok(val)) => {
                let msg = if val.is_null() {
                    format!("Executed `{action_id}`")
                } else {
                    format!("Executed `{action_id}` → {val}")
                };
                self.last_action_status = Some((msg, true));
            }
            Some(Err(err)) => {
                self.last_action_status = Some((format!("Action `{action_id}` failed: {err}"), false));
            }
            None => {}
        }
        self.ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
        cx.notify();
    }

    fn scroll_by_y(&self, delta_y: f32) {
        let cur = self.scroll_handle.offset();
        let max_y: f32 = self.scroll_handle.max_offset().height.into();
        let next_y = (f32::from(cur.y) - delta_y).clamp(-max_y.max(0.0), 0.0);
        self.scroll_handle.set_offset(point(cur.x, px(next_y)));
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, _w: &mut Window, cx: &mut Context<Self>) {
        let m = &ev.keystroke.modifiers;
        let cmd = if cfg!(target_os = "macos") { m.platform } else { m.control };
        if cmd || m.control || m.alt {
            return;
        }
        match ev.keystroke.key.as_str() {
            "down" | "j" => { self.scroll_by_y(KEYBOARD_SCROLL_STEP_PX); cx.notify(); }
            "up" | "k" => { self.scroll_by_y(-KEYBOARD_SCROLL_STEP_PX); cx.notify(); }
            "pagedown" => { self.scroll_by_y(KEYBOARD_PAGE_STEP_PX); cx.notify(); }
            "pageup" => { self.scroll_by_y(-KEYBOARD_PAGE_STEP_PX); cx.notify(); }
            "home" => {
                let cur = self.scroll_handle.offset();
                self.scroll_handle.set_offset(point(cur.x, px(0.0)));
                cx.notify();
            }
            "end" => {
                let cur = self.scroll_handle.offset();
                let max_y: f32 = self.scroll_handle.max_offset().height.into();
                self.scroll_handle.set_offset(point(cur.x, px(-max_y.max(0.0))));
                cx.notify();
            }
            "r" => { self.ctx.notify_ui(UiRefreshEvent::SurfaceChanged); cx.notify(); }
            "escape" => {
                if self.last_action_status.take().is_none() {
                    self.ctx.set_center_view(CenterViewKind::Editor);
                }
                cx.notify();
            }
            _ => {}
        }
    }

    fn render_block(
        &self,
        idx: usize,
        surface_id: &SurfaceId,
        block: &SurfaceBlock,
        palette: ThemePalette,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let t = palette.tokens;
        match block {
            SurfaceBlock::Heading { level, text, subtitle } => {
                let size_px = match level {
                    1 => TypeScale::TEXT_XL,
                    2 => TypeScale::TEXT_LG,
                    _ => TypeScale::TEXT_MD,
                };
                let mut col = div().flex().flex_col().gap(sp(3.0)).child(
                    div().text_size(sp(size_px)).font_weight(FontWeight::SEMIBOLD)
                        .text_color(palette.text_strong()).child(SharedString::from(text.clone())),
                );
                if let Some(sub) = subtitle {
                    col = col.child(div().text_size(sp(TypeScale::TEXT_SM)).text_color(palette.text_muted()).child(SharedString::from(sub.clone())));
                }
                col.into_any_element()
            }
            SurfaceBlock::KeyValueGrid { title, items } => {
                let mut grid = div().flex().flex_wrap().gap(sp(Spacing::SM));
                for (kv_idx, item) in items.iter().enumerate() {
                    let val_col = item.tone.map(|tn| tone_colors(tn, &t).0).unwrap_or_else(|| palette.text_strong());
                    let (copy_key, copy_val) = (item.key.clone(), item.value.clone());
                    grid = grid.child(
                        div()
                            .id(SharedString::from(format!("surface-kv-{idx}-{kv_idx}")))
                            .cursor_pointer().min_w(sp(168.0)).p(sp(Spacing::MD)).rounded(px(Radii::SM))
                            .bg(palette.editor_bg()).hover(move |s| s.bg(palette.list_hover_bg()))
                            .border_1().border_color(palette.border_subtle())
                            .flex().flex_col().gap(sp(3.0))
                            .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| {
                                cx.write_to_clipboard(ClipboardItem::new_string(copy_val.clone()));
                                this.last_action_status = Some((format!("Copied `{copy_key}` to clipboard"), true));
                                cx.notify();
                            }))
                            .child(
                                div().flex().items_center().justify_between().gap(sp(6.0))
                                    .child(div().text_size(sp(TypeScale::TEXT_2XS)).text_color(palette.text_muted()).child(SharedString::from(item.key.clone())))
                                    .child(codicon(icon::COPY, ICON_BADGE_PX, hsla_color(t.text_muted))),
                            )
                            .child(div().font(mono_font()).text_size(sp(TypeScale::TEXT_XS)).font_weight(FontWeight::MEDIUM).text_color(val_col).child(SharedString::from(item.value.clone()))),
                    );
                }
                surface_card(palette, title.as_deref()).child(grid).into_any_element()
            }
            SurfaceBlock::List { title, items, ordered } => {
                let mut card = surface_card(palette, title.as_deref());
                for (row_idx, item) in items.iter().enumerate() {
                    let prefix = if *ordered { format!("{}. ", row_idx + 1) } else { String::new() };
                    let mut row = div()
                        .id(SharedString::from(format!("surface-list-{idx}-{row_idx}")))
                        .flex().items_center().justify_between().gap(sp(Spacing::MD))
                        .px(sp(Spacing::MD)).py(sp(Spacing::SM)).rounded(px(Radii::SM))
                        .bg(palette.editor_bg()).border_1().border_color(palette.border_subtle());
                    if item.action_id.is_some() {
                        row = row.hover(move |s| s.bg(palette.list_hover_bg()));
                    }
                    let mut left = div().min_w_0().flex_1().flex().flex_col().gap(sp(2.0)).child(
                        div().flex().items_center().gap(sp(6.0))
                            .when(!*ordered, |el| el.child(codicon(icon::CHEVRON_RIGHT, ICON_BADGE_PX, hsla_color(t.text_muted))))
                            .child(div().text_size(sp(TypeScale::TEXT_SM)).text_color(palette.text_primary()).child(SharedString::from(format!("{prefix}{}", item.primary)))),
                    );
                    if let Some(sec) = &item.secondary {
                        left = left.child(
                            div().pl(if *ordered { sp(0.0) } else { sp(18.0) })
                                .text_size(sp(TypeScale::TEXT_XS)).text_color(palette.text_muted()).child(SharedString::from(sec.clone())),
                        );
                    }
                    row = row.child(left);
                    if let Some(badge) = &item.badge {
                        row = row.child(render_badge(badge, &t));
                    }
                    if let Some(action) = &item.action_id {
                        let (sid, act, item_id) = (surface_id.clone(), action.clone(), item.id.clone());
                        row = row.cursor_pointer().on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| {
                            this.dispatch_surface_action(sid.clone(), act.clone(), serde_json::json!({ "item_id": item_id }), cx);
                        }));
                    }
                    card = card.child(row);
                }
                card.into_any_element()
            }
            SurfaceBlock::BadgeStrip { badges } => {
                let mut strip = div().flex().flex_wrap().items_center().gap(sp(Spacing::SM));
                for badge in badges {
                    strip = strip.child(render_badge(badge, &t));
                }
                strip.into_any_element()
            }
            SurfaceBlock::MarkdownNote { title, markdown } => {
                let mut lines = div().flex().flex_col().gap(sp(4.0));
                for line in markdown.lines() {
                    lines = if line.trim().is_empty() {
                        lines.child(div().h(sp(4.0)))
                    } else {
                        lines.child(render_markdown_line(line, &t))
                    };
                }
                surface_card(palette, title.as_deref()).child(lines).into_any_element()
            }
            SurfaceBlock::ActionButton { action_id, label, description, tone, enabled, payload } => {
                let (fg, bg, border) = tone_colors(*tone, &t);
                let (sid, act, pl) = (surface_id.clone(), action_id.clone(), payload.clone());
                let mut left = div().flex().items_center().gap(sp(8.0))
                    .child(codicon(icon::SPARK, ICON_ROW_PX, fg))
                    .child(SharedString::from(label.clone()));
                if let Some(desc) = description {
                    left = left.child(div().text_size(sp(TypeScale::TEXT_XS)).font_weight(FontWeight::NORMAL).text_color(palette.text_muted()).child(SharedString::from(desc.clone())));
                }
                let mut btn = div()
                    .id(SharedString::from(format!("surface-act-{idx}-{action_id}")))
                    .flex().items_center().justify_between().gap(sp(Spacing::MD))
                    .px(sp(12.0)).py(sp(7.0)).rounded(px(Radii::SM)).bg(bg)
                    .border_1().border_color(rgba_color(border))
                    .text_size(sp(TypeScale::TEXT_SM)).font_weight(FontWeight::MEDIUM).text_color(fg)
                    .when(!*enabled, |el| el.opacity(0.45))
                    .child(left);
                if *enabled {
                    btn = btn.cursor_pointer().hover(move |s| s.bg(palette.list_hover_bg()))
                        .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| {
                            this.dispatch_surface_action(sid.clone(), act.clone(), pl.clone(), cx);
                        }));
                }
                btn.into_any_element()
            }
            SurfaceBlock::EmptyPlaceholder { title, message, hint, .. } => {
                let mut card = surface_card(palette, None)
                    .child(div().text_size(sp(TypeScale::TEXT_MD)).font_weight(FontWeight::SEMIBOLD).text_color(palette.text_strong()).child(SharedString::from(title.clone())))
                    .child(div().text_size(sp(TypeScale::TEXT_SM)).text_color(rgba_color(t.text_secondary)).child(SharedString::from(message.clone())));
                if let Some(h) = hint {
                    card = card.child(div().font(mono_font()).text_size(sp(TypeScale::TEXT_XS)).text_color(palette.text_muted()).child(SharedString::from(h.clone())));
                }
                card.into_any_element()
            }
        }
    }
}

impl Render for SurfaceView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let palette = ThemePalette::from_tokens(theme);
        let (surfaces_list, active_snapshot) = self
            .ctx
            .surface_host
            .lock()
            .ok()
            .map(|h| (h.list(), h.active_snapshot()))
            .unwrap_or_default();

        let mut tab_strip = div().h_full().flex().items_center().gap(px(2.0)).child(
            div().px(sp(6.0)).flex().items_center().gap(sp(5.0))
                .text_size(sp(11.0)).font_weight(FontWeight::SEMIBOLD).text_color(palette.text_muted())
                .child(codicon(icon::SPARK, ICON_ROW_PX, hsla_color(theme.text_muted)))
                .child("SURFACES"),
        );

        for desc in &surfaces_list {
            let (sid, sid_unmount, mounted) = (desc.id.clone(), desc.id.clone(), desc.mounted);
            tab_strip = tab_strip.child(
                div()
                    .id(SharedString::from(format!("surface-tab-{}", desc.id.as_str())))
                    .cursor_pointer().h_full().px(sp(10.0)).flex().items_center().gap(sp(6.0))
                    .border_b_2().border_color(if mounted { palette.tab_active_border_top() } else { palette.window_bg() })
                    .bg(if mounted { palette.editor_bg() } else { palette.window_bg() })
                    .hover(move |s| s.bg(palette.list_hover_bg()).text_color(palette.text_strong()))
                    .text_size(sp(TypeScale::TEXT_XS))
                    .font_weight(if mounted { FontWeight::MEDIUM } else { FontWeight::NORMAL })
                    .text_color(if mounted { palette.text_strong() } else { palette.text_muted() })
                    .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, window, cx| {
                        window.focus(&this.focus_handle);
                        if let Ok(mut host) = this.ctx.surface_host.lock() {
                            let _ = host.mount(&sid);
                        }
                        this.ctx.set_center_view(CenterViewKind::Surface { surface_id: sid.clone() });
                        this.ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
                        cx.notify();
                    }))
                    .child(SharedString::from(desc.title.clone()))
                    .when_some(desc.badge.clone(), |el, b| {
                        el.child(
                            div().px(sp(5.0)).py(px(1.0)).rounded(px(Radii::XS))
                                .bg(rgba_color(theme.surface_2)).font(mono_font())
                                .text_size(sp(10.0)).text_color(rgba_color(theme.text_secondary))
                                .child(SharedString::from(b)),
                        )
                    })
                    .when(mounted, |el| {
                        el.child(
                            div()
                                .id(SharedString::from(format!("surface-tab-unmount-{}", desc.id.as_str())))
                                .cursor_pointer().size(sp(20.0)).rounded(px(Radii::SM))
                                .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                                .flex().items_center().justify_center()
                                .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| {
                                    cx.stop_propagation();
                                    if let Ok(mut host) = this.ctx.surface_host.lock() {
                                        let _ = host.unmount(&sid_unmount);
                                    }
                                    this.ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
                                    cx.notify();
                                }))
                                .child(codicon(icon::CLOSE, ICON_BADGE_PX, hsla_color(theme.text_muted))),
                        )
                    }),
            );
        }

        let toolbar = div()
            .id("surface-toolbar")
            .w_full().h(sp(SURFACE_TOOLBAR_HEIGHT_PX)).px(sp(8.0))
            .bg(palette.window_bg()).border_b_1().border_color(palette.border_subtle())
            .flex().items_center().justify_between()
            .child(tab_strip)
            .child(
                div().flex().items_center().gap(sp(4.0))
                    .child(
                        div().id("surface-refresh-btn").cursor_pointer().h(sp(22.0)).px(sp(7.0))
                            .rounded(px(Radii::SM)).hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                            .tooltip(chrome_tooltip("Refresh Surface", Some("R".to_owned()), theme))
                            .flex().items_center().gap(sp(4.0)).text_size(sp(11.0))
                            .text_color(rgba_color(theme.text_secondary))
                            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                                this.ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
                                cx.notify();
                            }))
                            .child(codicon(icon::REFRESH, ICON_ROW_PX, hsla_color(theme.text_secondary)))
                            .child("Refresh"),
                    )
                    .when(active_snapshot.is_some(), |el| {
                        el.child(
                            div().id("surface-back-editor-btn").cursor_pointer().h(sp(22.0)).px(sp(7.0))
                                .rounded(px(Radii::SM)).hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                                .tooltip(chrome_tooltip("Return to Code Editor", Some("Esc".to_owned()), theme))
                                .flex().items_center().gap(sp(4.0)).text_size(sp(11.0))
                                .text_color(rgba_color(theme.text_secondary))
                                .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                                    this.ctx.set_center_view(CenterViewKind::Editor);
                                    cx.notify();
                                }))
                                .child(codicon(icon::ARROW_LEFT, ICON_ROW_PX, hsla_color(theme.text_secondary)))
                                .child("Editor"),
                        )
                    }),
            );

        let mut body = div()
            .id("surface-view-scroll").flex_1().overflow_y_scroll().track_scroll(&self.scroll_handle)
            .p(sp(Spacing::XL)).flex().flex_col().gap(sp(Spacing::LG))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, _| window.focus(&this.focus_handle)));

        if let Some((status, ok)) = &self.last_action_status {
            body = body.child(
                div().px(sp(10.0)).py(sp(6.0)).rounded(px(Radii::SM)).bg(palette.window_bg())
                    .border_1().border_color(if *ok { palette.border_subtle() } else { rgba_color(theme.status_error.with_alpha(0.5)) })
                    .flex().items_center().justify_between()
                    .child(
                        div().flex().items_center().gap(sp(6.0)).text_size(sp(TypeScale::TEXT_XS))
                            .text_color(if *ok { palette.text_primary() } else { palette.status_error() })
                            .child(codicon(if *ok { icon::CHECK } else { icon::CLOSE }, ICON_BADGE_PX, hsla_color(if *ok { theme.status_idle } else { theme.status_error })))
                            .child(SharedString::from(status.clone())),
                    )
                    .child(
                        div().id("surface-dismiss-status").cursor_pointer().size(sp(20.0)).rounded(px(Radii::SM))
                            .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                            .flex().items_center().justify_center()
                            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, _, cx| {
                                this.last_action_status = None;
                                cx.notify();
                            }))
                            .child(codicon(icon::CLOSE, ICON_BADGE_PX, hsla_color(theme.text_muted))),
                    ),
            );
        }

        match active_snapshot {
            Some(snap) => {
                let sid = snap.descriptor.id.clone();
                let mut col = div().w_full().max_w(sp(960.0)).flex().flex_col().gap(sp(Spacing::LG));
                for (idx, block) in snap.blocks.iter().enumerate() {
                    col = col.child(self.render_block(idx, &sid, block, palette, cx));
                }
                body = body.child(col);
            }
            None => {
                body = body.child(
                    surface_card(palette, None).max_w(sp(640.0))
                        .child(
                            div().flex().items_center().gap(sp(8.0))
                                .child(codicon(icon::BROADCAST, ICON_TOOLBAR_PX, hsla_color(theme.text_muted)))
                                .child(div().text_size(sp(TypeScale::TEXT_MD)).font_weight(FontWeight::SEMIBOLD).text_color(palette.text_strong()).child("No Surface Mounted")),
                        )
                        .child(div().text_size(sp(TypeScale::TEXT_SM)).text_color(palette.text_muted()).child("Select a surface tab above or mount one via CLI.")),
                );
            }
        }

        div()
            .id("surface-view-root")
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .font(ui_font()).size_full().flex().flex_col()
            .bg(palette.editor_bg()).text_color(palette.text_primary())
            .child(toolbar)
            .child(body)
    }
}

fn surface_card(palette: ThemePalette, title: Option<&str>) -> gpui::Div {
    let mut card = div()
        .p(sp(Spacing::LG)).rounded(px(Radii::MD)).bg(palette.window_bg())
        .border_1().border_color(palette.border_subtle())
        .flex().flex_col().gap(sp(Spacing::SM));
    if let Some(t) = title {
        card = card.child(div().text_size(sp(TypeScale::TEXT_2XS)).font_weight(FontWeight::SEMIBOLD).text_color(palette.text_muted()).child(SharedString::from(t.to_uppercase())));
    }
    card
}

fn tone_colors(tone: BadgeTone, theme: &ThemeTokens) -> (gpui::Rgba, gpui::Rgba, ColorRgba) {
    match tone {
        BadgeTone::Neutral => (rgba_color(theme.text_primary), rgba_color(theme.surface_2), theme.border_subtle),
        BadgeTone::Info => (rgba_color(theme.info), rgba_color(theme.info.with_alpha(0.14)), theme.info.with_alpha(0.35)),
        BadgeTone::Accent => (rgba_color(theme.border_focus), rgba_color(theme.selection_bg), theme.border_focus.with_alpha(0.45)),
        BadgeTone::Success => (rgba_color(theme.status_idle), rgba_color(theme.status_idle.with_alpha(0.14)), theme.status_idle.with_alpha(0.35)),
        BadgeTone::Warning => (rgba_color(theme.status_waiting), rgba_color(theme.status_waiting.with_alpha(0.14)), theme.status_waiting.with_alpha(0.35)),
        BadgeTone::Danger => (rgba_color(theme.status_error), rgba_color(theme.status_error.with_alpha(0.14)), theme.status_error.with_alpha(0.35)),
    }
}

fn render_badge(badge: &BadgeItem, theme: &ThemeTokens) -> impl IntoElement {
    let (fg, bg, border) = tone_colors(badge.tone, theme);
    div()
        .px(sp(6.0)).py(px(1.5)).rounded(px(Radii::XS)).bg(bg)
        .border_1().border_color(rgba_color(border))
        .text_size(sp(TypeScale::TEXT_2XS)).font_weight(FontWeight::MEDIUM).text_color(fg)
        .child(SharedString::from(badge.label.clone()))
}

fn render_markdown_line(line: &str, theme: &ThemeTokens) -> AnyElement {
    let trimmed = line.trim_end();
    if let Some(rest) = trimmed.strip_prefix("- ").or_else(|| trimmed.strip_prefix("* ")) {
        return div().flex().items_start().gap(sp(6.0))
            .child(div().text_size(sp(TypeScale::TEXT_SM)).text_color(rgba_color(theme.text_muted)).child("•"))
            .child(render_inline_spans(rest, theme))
            .into_any_element();
    }
    render_inline_spans(trimmed, theme)
}

fn render_inline_spans(text: &str, theme: &ThemeTokens) -> AnyElement {
    if !text.contains('`') && !text.contains("**") {
        return plain_md_span(text, theme).into_any_element();
    }
    let mut row = div().flex().flex_wrap().items_center().gap(sp(3.0));
    let mut rest = text;
    while !rest.is_empty() {
        let (nc, nb) = (rest.find('`'), rest.find("**"));
        let is_code = matches!((nc, nb), (Some(c), Some(b)) if c <= b) || matches!((nc, nb), (Some(_), None));
        if is_code {
            let c = nc.unwrap_or(0);
            if c > 0 { row = row.child(plain_md_span(&rest[..c], theme)); }
            let after = &rest[c + 1..];
            if let Some(end) = after.find('`') {
                row = row.child(
                    div().px(sp(4.0)).py(px(1.0)).rounded(px(Radii::XS)).bg(rgba_color(theme.surface_2))
                        .border_1().border_color(rgba_color(theme.border_subtle)).font(mono_font())
                        .text_size(sp(TypeScale::TEXT_XS)).text_color(rgba_color(theme.text_strong))
                        .child(SharedString::from(after[..end].to_owned())),
                );
                rest = &after[end + 1..];
            } else {
                row = row.child(plain_md_span(rest, theme));
                break;
            }
        } else if let Some(b) = nb {
            if b > 0 { row = row.child(plain_md_span(&rest[..b], theme)); }
            let after = &rest[b + 2..];
            if let Some(end) = after.find("**") {
                row = row.child(
                    div().text_size(sp(TypeScale::TEXT_SM)).font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgba_color(theme.text_strong)).child(SharedString::from(after[..end].to_owned())),
                );
                rest = &after[end + 2..];
            } else {
                row = row.child(plain_md_span(rest, theme));
                break;
            }
        } else {
            row = row.child(plain_md_span(rest, theme));
            break;
        }
    }
    row.into_any_element()
}

fn plain_md_span(s: &str, theme: &ThemeTokens) -> gpui::Div {
    div().text_size(sp(TypeScale::TEXT_SM)).text_color(rgba_color(theme.text_secondary)).child(SharedString::from(s.to_owned()))
}
