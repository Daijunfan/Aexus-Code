//! Extensible Center Viewport Surface Renderer (`SurfacePort` / `SurfaceSnapshot`).
//!
//! Renders declarative `SurfaceBlock`s with VS Code Dark/Light Modern `ThemePalette`,
//! strict `0/2/4/6px` radii (zero `999px` pills), solid opaque badge/card borders,
//! WCAG >= 4.8:1 contrast, clickable `tokens.accent` Markdown links, unified `chrome_tooltip`,
//! click-to-copy telemetry cells, and keyboard scrolling (`j`/`k`/`↑`/`↓`/`PageUp`/`PageDown`/`Home`/`End`).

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
use crate::components::tree_row::ensure_wcag_contrast;
use crate::components::{is_safe_external_url, open_url};
use crate::state::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{
    ICON_BADGE_PX, ICON_ROW_PX, ICON_TOOLBAR_PX, ThemePalette, hsla_color, mono_font, rgba_color,
    sp, ui_font,
};

const SURFACE_TOOLBAR_HEIGHT_PX: f32 = 32.0;
const KEYBOARD_SCROLL_STEP_PX: f32 = 64.0;
const KEYBOARD_PAGE_STEP_PX: f32 = 340.0;
const MIN_BADGE_FONT_PX: f32 = 11.0;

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
                self.last_action_status =
                    Some((format!("Action `{action_id}` failed: {err}"), false));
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
        let cmd = if cfg!(target_os = "macos") {
            m.platform
        } else {
            m.control
        };
        if cmd || m.control || m.alt {
            return;
        }
        match ev.keystroke.key.as_str() {
            "down" | "j" => {
                self.scroll_by_y(KEYBOARD_SCROLL_STEP_PX);
                cx.notify();
            }
            "up" | "k" => {
                self.scroll_by_y(-KEYBOARD_SCROLL_STEP_PX);
                cx.notify();
            }
            "pagedown" => {
                self.scroll_by_y(KEYBOARD_PAGE_STEP_PX);
                cx.notify();
            }
            "pageup" => {
                self.scroll_by_y(-KEYBOARD_PAGE_STEP_PX);
                cx.notify();
            }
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
            "r" => {
                self.ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
                cx.notify();
            }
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
        let muted_on_editor = ensure_wcag_contrast(t.text_muted, t.editor_bg, 4.55);
        match block {
            SurfaceBlock::Heading {
                level,
                text,
                subtitle,
            } => {
                let size_px = match level {
                    1 => TypeScale::TEXT_XL,
                    2 => TypeScale::TEXT_LG,
                    _ => TypeScale::TEXT_MD,
                };
                let mut col = div().flex().flex_col().gap(sp(3.0)).child(
                    div()
                        .text_size(sp(size_px))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(palette.text_strong())
                        .child(SharedString::from(text.clone())),
                );
                if let Some(sub) = subtitle {
                    col = col.child(
                        div()
                            .text_size(sp(TypeScale::TEXT_SM))
                            .text_color(rgba_color(muted_on_editor))
                            .child(SharedString::from(sub.clone())),
                    );
                }
                col.into_any_element()
            }
            SurfaceBlock::KeyValueGrid { title, items } => {
                let mut grid = div().flex().flex_wrap().gap(sp(Spacing::SM));
                for (kv_idx, item) in items.iter().enumerate() {
                    let val_col = item
                        .tone
                        .map(|tn| {
                            let (fg_raw, _, _) = tone_colors_raw(tn, &t);
                            rgba_color(ensure_wcag_contrast(fg_raw, t.editor_bg, 4.8))
                        })
                        .unwrap_or_else(|| palette.text_strong());
                    let (copy_key, copy_val) = (item.key.clone(), item.value.clone());
                    grid = grid.child(
                        div()
                            .id(SharedString::from(format!("surface-kv-{idx}-{kv_idx}")))
                            .cursor_pointer()
                            .min_w(sp(168.0))
                            .p(sp(Spacing::MD))
                            .rounded(px(Radii::SM))
                            .bg(palette.editor_bg())
                            .hover(move |s| s.bg(palette.list_hover_bg()))
                            .border_1()
                            .border_color(palette.border_subtle())
                            .flex()
                            .flex_col()
                            .gap(sp(3.0))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |this, _, _, cx| {
                                    cx.write_to_clipboard(ClipboardItem::new_string(
                                        copy_val.clone(),
                                    ));
                                    this.last_action_status =
                                        Some((format!("Copied `{copy_key}` to clipboard"), true));
                                    cx.notify();
                                }),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .gap(sp(6.0))
                                    .child(
                                        div()
                                            .text_size(sp(TypeScale::TEXT_XS.max(MIN_BADGE_FONT_PX)))
                                            .text_color(rgba_color(muted_on_editor))
                                            .child(SharedString::from(item.key.clone())),
                                    )
                                    .child(codicon(
                                        icon::COPY,
                                        ICON_BADGE_PX,
                                        hsla_color(muted_on_editor),
                                    )),
                            )
                            .child(
                                div()
                                    .font(mono_font())
                                    .text_size(sp(TypeScale::TEXT_SM))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(val_col)
                                    .child(SharedString::from(item.value.clone())),
                            ),
                    );
                }
                surface_card(palette, title.as_deref())
                    .child(grid)
                    .into_any_element()
            }
            SurfaceBlock::List {
                title,
                items,
                ordered,
            } => {
                let mut card = surface_card(palette, title.as_deref());
                for (row_idx, item) in items.iter().enumerate() {
                    let prefix = if *ordered {
                        format!("{}. ", row_idx + 1)
                    } else {
                        String::new()
                    };
                    let mut row = div()
                        .id(SharedString::from(format!("surface-list-{idx}-{row_idx}")))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(sp(Spacing::MD))
                        .px(sp(Spacing::MD))
                        .py(sp(Spacing::SM))
                        .rounded(px(Radii::SM))
                        .bg(palette.editor_bg())
                        .border_1()
                        .border_color(palette.border_subtle());
                    if item.action_id.is_some() {
                        row = row.hover(move |s| s.bg(palette.list_hover_bg()));
                    }
                    let mut left = div().min_w_0().flex_1().flex().flex_col().gap(sp(2.0)).child(
                        div()
                            .flex()
                            .items_center()
                            .gap(sp(6.0))
                            .when(!*ordered, |el| {
                                el.child(codicon(
                                    icon::CHEVRON_RIGHT,
                                    ICON_BADGE_PX,
                                    hsla_color(muted_on_editor),
                                ))
                            })
                            .child(
                                div()
                                    .text_size(sp(TypeScale::TEXT_SM))
                                    .text_color(palette.text_primary())
                                    .child(SharedString::from(format!("{prefix}{}", item.primary))),
                            ),
                    );
                    if let Some(sec) = &item.secondary {
                        left = left.child(
                            div()
                                .pl(if *ordered { sp(0.0) } else { sp(18.0) })
                                .text_size(sp(TypeScale::TEXT_XS.max(MIN_BADGE_FONT_PX)))
                                .text_color(rgba_color(muted_on_editor))
                                .child(SharedString::from(sec.clone())),
                        );
                    }
                    row = row.child(left);
                    if let Some(badge) = &item.badge {
                        row = row.child(render_badge(badge, &t));
                    }
                    if let Some(action) = &item.action_id {
                        let (sid, act, item_id) =
                            (surface_id.clone(), action.clone(), item.id.clone());
                        row = row.cursor_pointer().on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, _, cx| {
                                this.dispatch_surface_action(
                                    sid.clone(),
                                    act.clone(),
                                    serde_json::json!({ "item_id": item_id }),
                                    cx,
                                );
                            }),
                        );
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
                for (line_idx, line) in markdown.lines().enumerate() {
                    lines = if line.trim().is_empty() {
                        lines.child(div().h(sp(4.0)))
                    } else {
                        lines.child(render_markdown_line(idx, line_idx, line, &t))
                    };
                }
                surface_card(palette, title.as_deref())
                    .child(lines)
                    .into_any_element()
            }
            SurfaceBlock::ActionButton {
                action_id,
                label,
                description,
                tone,
                enabled,
                payload,
            } => {
                let (fg_raw, bg_raw, border) = tone_colors_raw(*tone, &t);
                let (fg, bg) = (rgba_color(fg_raw), rgba_color(bg_raw));
                let desc_fg = rgba_color(ensure_wcag_contrast(t.text_muted, bg_raw, 4.55));
                let (sid, act, pl) = (surface_id.clone(), action_id.clone(), payload.clone());
                let mut left = div()
                    .flex()
                    .items_center()
                    .gap(sp(8.0))
                    .child(codicon(icon::SPARK, ICON_ROW_PX, fg))
                    .child(SharedString::from(label.clone()));
                if let Some(desc) = description {
                    left = left.child(
                        div()
                            .text_size(sp(TypeScale::TEXT_XS.max(MIN_BADGE_FONT_PX)))
                            .font_weight(FontWeight::NORMAL)
                            .text_color(desc_fg)
                            .child(SharedString::from(desc.clone())),
                    );
                }
                let mut btn = div()
                    .id(SharedString::from(format!("surface-act-{idx}-{action_id}")))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(sp(Spacing::MD))
                    .px(sp(12.0))
                    .py(sp(7.0))
                    .rounded(px(Radii::SM))
                    .bg(bg)
                    .border_1()
                    .border_color(rgba_color(border))
                    .text_size(sp(TypeScale::TEXT_SM))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(fg)
                    .when(!*enabled, |el| el.opacity(0.45))
                    .child(left);
                if *enabled {
                    let hover_bg = rgba_color(tone_hover_bg(*tone, &t));
                    btn = btn
                        .cursor_pointer()
                        .hover(move |s| s.bg(hover_bg))
                        .active(|s| s.opacity(0.88))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _, _, cx| {
                                this.dispatch_surface_action(
                                    sid.clone(),
                                    act.clone(),
                                    pl.clone(),
                                    cx,
                                );
                            }),
                        );
                }
                btn.into_any_element()
            }
            SurfaceBlock::EmptyPlaceholder {
                title,
                message,
                hint,
                ..
            } => {
                let sec_fg = rgba_color(ensure_wcag_contrast(t.text_secondary, t.surface_1, 4.8));
                let hint_fg = rgba_color(ensure_wcag_contrast(t.text_muted, t.surface_1, 4.55));
                let mut card = surface_card(palette, None)
                    .child(
                        div()
                            .text_size(sp(TypeScale::TEXT_MD))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(palette.text_strong())
                            .child(SharedString::from(title.clone())),
                    )
                    .child(
                        div()
                            .text_size(sp(TypeScale::TEXT_SM))
                            .text_color(sec_fg)
                            .child(SharedString::from(message.clone())),
                    );
                if let Some(h) = hint {
                    card = card.child(
                        div()
                            .font(mono_font())
                            .text_size(sp(TypeScale::TEXT_XS.max(MIN_BADGE_FONT_PX)))
                            .text_color(hint_fg)
                            .child(SharedString::from(h.clone())),
                    );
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
        let is_dark = theme.appearance.is_dark();
        let (surfaces_list, active_snapshot) = self
            .ctx
            .surface_host
            .lock()
            .ok()
            .map(|h| (h.list(), h.active_snapshot()))
            .unwrap_or_default();

        let toolbar_muted = ensure_wcag_contrast(theme.text_muted, theme.surface_1, 4.55);
        let tab_badge_bg = if is_dark {
            ColorRgba::from_rgb(0x616161)
        } else {
            ColorRgba::from_rgb(0xCCCCCC)
        };
        let tab_badge_fg = if is_dark {
            ColorRgba::from_rgb(0xF8F8F8)
        } else {
            ColorRgba::from_rgb(0x2B2B2B)
        };

        let mut tab_strip = div().h_full().flex().items_center().gap(px(2.0)).child(
            div()
                .px(sp(6.0))
                .flex()
                .items_center()
                .gap(sp(5.0))
                .text_size(sp(MIN_BADGE_FONT_PX))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgba_color(toolbar_muted))
                .child(codicon(icon::SPARK, ICON_ROW_PX, hsla_color(toolbar_muted)))
                .child("SURFACES"),
        );

        for desc in &surfaces_list {
            let (sid, sid_unmount, mounted) = (desc.id.clone(), desc.id.clone(), desc.mounted);
            tab_strip = tab_strip.child(
                div()
                    .id(SharedString::from(format!("surface-tab-{}", desc.id.as_str())))
                    .cursor_pointer()
                    .h_full()
                    .px(sp(10.0))
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .border_b_2()
                    .border_color(if mounted {
                        palette.tab_active_border_top()
                    } else {
                        palette.window_bg()
                    })
                    .bg(if mounted {
                        palette.editor_bg()
                    } else {
                        palette.window_bg()
                    })
                    .hover(move |s| s.bg(palette.list_hover_bg()).text_color(palette.text_strong()))
                    .text_size(sp(TypeScale::TEXT_SM))
                    .font_weight(if mounted {
                        FontWeight::MEDIUM
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(if mounted {
                        palette.text_strong()
                    } else {
                        rgba_color(toolbar_muted)
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, window, cx| {
                            window.focus(&this.focus_handle);
                            if let Ok(mut host) = this.ctx.surface_host.lock() {
                                let _ = host.mount(&sid);
                            }
                            this.ctx.set_center_view(CenterViewKind::Surface {
                                surface_id: sid.clone(),
                            });
                            this.ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
                            cx.notify();
                        }),
                    )
                    .child(SharedString::from(desc.title.clone()))
                    .when_some(desc.badge.clone(), |el, b| {
                        el.child(
                            div()
                                .px(sp(5.0))
                                .py(px(1.0))
                                .rounded(px(Radii::XS))
                                .bg(rgba_color(tab_badge_bg))
                                .font(mono_font())
                                .text_size(sp(MIN_BADGE_FONT_PX))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(rgba_color(tab_badge_fg))
                                .child(SharedString::from(b)),
                        )
                    })
                    .when(mounted, |el| {
                        el.child(
                            div()
                                .id(SharedString::from(format!(
                                    "surface-tab-unmount-{}",
                                    desc.id.as_str()
                                )))
                                .cursor_pointer()
                                .size(sp(20.0))
                                .rounded(px(Radii::SM))
                                .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                                .flex()
                                .items_center()
                                .justify_center()
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        if let Ok(mut host) = this.ctx.surface_host.lock() {
                                            let _ = host.unmount(&sid_unmount);
                                        }
                                        this.ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
                                        cx.notify();
                                    }),
                                )
                                .child(codicon(
                                    icon::CLOSE,
                                    ICON_BADGE_PX,
                                    hsla_color(toolbar_muted),
                                )),
                        )
                    }),
            );
        }

        let toolbar_btn_fg = ensure_wcag_contrast(theme.text_secondary, theme.surface_1, 4.8);
        let toolbar = div()
            .id("surface-toolbar")
            .w_full()
            .h(sp(SURFACE_TOOLBAR_HEIGHT_PX))
            .px(sp(8.0))
            .bg(palette.window_bg())
            .border_b_1()
            .border_color(palette.border_subtle())
            .flex()
            .items_center()
            .justify_between()
            .child(tab_strip)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .child(
                        div()
                            .id("surface-refresh-btn")
                            .cursor_pointer()
                            .h(sp(22.0))
                            .px(sp(7.0))
                            .rounded(px(Radii::SM))
                            .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                            .tooltip(chrome_tooltip(
                                "Refresh Surface",
                                Some("R".to_owned()),
                                theme,
                            ))
                            .flex()
                            .items_center()
                            .gap(sp(4.0))
                            .text_size(sp(MIN_BADGE_FONT_PX))
                            .text_color(rgba_color(toolbar_btn_fg))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    this.ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
                                    cx.notify();
                                }),
                            )
                            .child(codicon(
                                icon::REFRESH,
                                ICON_ROW_PX,
                                hsla_color(toolbar_btn_fg),
                            ))
                            .child("Refresh"),
                    )
                    .when(active_snapshot.is_some(), |el| {
                        el.child(
                            div()
                                .id("surface-back-editor-btn")
                                .cursor_pointer()
                                .h(sp(22.0))
                                .px(sp(7.0))
                                .rounded(px(Radii::SM))
                                .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                                .tooltip(chrome_tooltip(
                                    "Return to Code Editor",
                                    Some("Esc".to_owned()),
                                    theme,
                                ))
                                .flex()
                                .items_center()
                                .gap(sp(4.0))
                                .text_size(sp(MIN_BADGE_FONT_PX))
                                .text_color(rgba_color(toolbar_btn_fg))
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(|this, _, _, cx| {
                                        this.ctx.set_center_view(CenterViewKind::Editor);
                                        cx.notify();
                                    }),
                                )
                                .child(codicon(
                                    icon::ARROW_LEFT,
                                    ICON_ROW_PX,
                                    hsla_color(toolbar_btn_fg),
                                ))
                                .child("Editor"),
                        )
                    }),
            );

        let mut body = div()
            .id("surface-view-scroll")
            .flex_1()
            .overflow_y_scroll()
            .track_scroll(&self.scroll_handle)
            .p(sp(Spacing::XL))
            .flex()
            .flex_col()
            .gap(sp(Spacing::LG))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, window, _| window.focus(&this.focus_handle)),
            );

        if let Some((status, ok)) = &self.last_action_status {
            let (err_fg, _, err_border) = tone_colors_raw(BadgeTone::Danger, &theme);
            let ok_icon_fg = ensure_wcag_contrast(theme.status_idle, theme.surface_1, 4.55);
            body = body.child(
                div()
                    .px(sp(10.0))
                    .py(sp(6.0))
                    .rounded(px(Radii::SM))
                    .bg(palette.window_bg())
                    .border_1()
                    .border_color(if *ok {
                        palette.border_subtle()
                    } else {
                        rgba_color(err_border)
                    })
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(sp(6.0))
                            .text_size(sp(TypeScale::TEXT_SM))
                            .text_color(if *ok {
                                palette.text_primary()
                            } else {
                                rgba_color(err_fg)
                            })
                            .child(codicon(
                                if *ok { icon::CHECK } else { icon::CLOSE },
                                ICON_BADGE_PX,
                                hsla_color(if *ok { ok_icon_fg } else { err_fg }),
                            ))
                            .child(SharedString::from(status.clone())),
                    )
                    .child(
                        div()
                            .id("surface-dismiss-status")
                            .cursor_pointer()
                            .size(sp(20.0))
                            .rounded(px(Radii::SM))
                            .hover(move |s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                            .flex()
                            .items_center()
                            .justify_center()
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _, _, cx| {
                                    this.last_action_status = None;
                                    cx.notify();
                                }),
                            )
                            .child(codicon(
                                icon::CLOSE,
                                ICON_BADGE_PX,
                                hsla_color(toolbar_muted),
                            )),
                    ),
            );
        }

        match active_snapshot {
            Some(snap) => {
                let sid = snap.descriptor.id.clone();
                let mut col = div()
                    .w_full()
                    .max_w(sp(960.0))
                    .flex()
                    .flex_col()
                    .gap(sp(Spacing::LG));
                for (idx, block) in snap.blocks.iter().enumerate() {
                    col = col.child(self.render_block(idx, &sid, block, palette, cx));
                }
                body = body.child(col);
            }
            None => {
                body = body.child(
                    surface_card(palette, None)
                        .max_w(sp(640.0))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(sp(8.0))
                                .child(codicon(
                                    icon::BROADCAST,
                                    ICON_TOOLBAR_PX,
                                    hsla_color(toolbar_muted),
                                ))
                                .child(
                                    div()
                                        .text_size(sp(TypeScale::TEXT_MD))
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(palette.text_strong())
                                        .child("No Surface Mounted"),
                                ),
                        )
                        .child(
                            div()
                                .text_size(sp(TypeScale::TEXT_SM))
                                .text_color(rgba_color(toolbar_muted))
                                .child("Select a surface tab above or mount one via CLI."),
                        ),
                );
            }
        }

        div()
            .id("surface-view-root")
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .font(ui_font())
            .size_full()
            .flex()
            .flex_col()
            .bg(palette.editor_bg())
            .text_color(palette.text_primary())
            .child(toolbar)
            .child(body)
    }
}

fn surface_card(palette: ThemePalette, title: Option<&str>) -> gpui::Div {
    let t = palette.tokens;
    let title_fg = rgba_color(ensure_wcag_contrast(t.text_muted, t.surface_1, 4.55));
    let mut card = div()
        .p(sp(Spacing::LG))
        .rounded(px(Radii::MD))
        .bg(palette.window_bg())
        .border_1()
        .border_color(palette.border_subtle())
        .flex()
        .flex_col()
        .gap(sp(Spacing::SM));
    if let Some(title_str) = title {
        card = card.child(
            div()
                .text_size(sp(TypeScale::TEXT_XS.max(MIN_BADGE_FONT_PX)))
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(title_fg)
                .child(SharedString::from(title_str.to_uppercase())),
        );
    }
    card
}

/// Returns solid, pre-composited `(fg, bg, border)` `ColorRgba` triples for `tone`
/// with zero muddy translucent alpha borders and WCAG >= 5.0:1 text contrast.
fn tone_colors_raw(tone: BadgeTone, theme: &ThemeTokens) -> (ColorRgba, ColorRgba, ColorRgba) {
    let is_dark = theme.appearance.is_dark();
    if is_dark {
        match tone {
            BadgeTone::Neutral => {
                let bg = ColorRgba::from_rgb(0x2B2B2B);
                let border = ColorRgba::from_rgb(0x454545);
                let fg = ensure_wcag_contrast(theme.text_primary, bg, 5.5);
                (fg, bg, border)
            }
            BadgeTone::Info => {
                let bg = ColorRgba::from_rgb(0x162C40);
                let border = ColorRgba::from_rgb(0x2B5278);
                let fg = ensure_wcag_contrast(theme.accent, bg, 5.0);
                (fg, bg, border)
            }
            BadgeTone::Accent => {
                let bg = ColorRgba::from_rgb(0x172B42);
                let border = ColorRgba::from_rgb(0x2E5B88);
                let fg = ensure_wcag_contrast(theme.accent, bg, 5.0);
                (fg, bg, border)
            }
            BadgeTone::Success => {
                let bg = ColorRgba::from_rgb(0x162D20);
                let border = ColorRgba::from_rgb(0x29593D);
                let fg = ensure_wcag_contrast(theme.status_idle, bg, 5.0);
                (fg, bg, border)
            }
            BadgeTone::Warning => {
                let bg = ColorRgba::from_rgb(0x302514);
                let border = ColorRgba::from_rgb(0x664E24);
                let fg = ensure_wcag_contrast(theme.status_waiting, bg, 5.0);
                (fg, bg, border)
            }
            BadgeTone::Danger => {
                let bg = ColorRgba::from_rgb(0x33191B);
                let border = ColorRgba::from_rgb(0x6E2F34);
                let fg = ensure_wcag_contrast(theme.status_error, bg, 5.0);
                (fg, bg, border)
            }
        }
    } else {
        match tone {
            BadgeTone::Neutral => {
                let bg = ColorRgba::from_rgb(0xECECEC);
                let border = ColorRgba::from_rgb(0xCECECE);
                let fg = ensure_wcag_contrast(theme.text_primary, bg, 5.5);
                (fg, bg, border)
            }
            BadgeTone::Info => {
                let bg = ColorRgba::from_rgb(0xE8F2FC);
                let border = ColorRgba::from_rgb(0x9AC4EC);
                let fg = ensure_wcag_contrast(theme.accent, bg, 5.0);
                (fg, bg, border)
            }
            BadgeTone::Accent => {
                let bg = ColorRgba::from_rgb(0xE6F1FC);
                let border = ColorRgba::from_rgb(0x8EBEEB);
                let fg = ensure_wcag_contrast(theme.accent, bg, 5.0);
                (fg, bg, border)
            }
            BadgeTone::Success => {
                let bg = ColorRgba::from_rgb(0xE6F6EC);
                let border = ColorRgba::from_rgb(0x93D3AA);
                let fg = ensure_wcag_contrast(ColorRgba::from_rgb(0x1A7F37), bg, 5.0);
                (fg, bg, border)
            }
            BadgeTone::Warning => {
                let bg = ColorRgba::from_rgb(0xFEF6E0);
                let border = ColorRgba::from_rgb(0xDFBE73);
                let fg = ensure_wcag_contrast(ColorRgba::from_rgb(0x8A5700), bg, 5.0);
                (fg, bg, border)
            }
            BadgeTone::Danger => {
                let bg = ColorRgba::from_rgb(0xFDECEC);
                let border = ColorRgba::from_rgb(0xE6A1A1);
                let fg = ensure_wcag_contrast(ColorRgba::from_rgb(0xB91C1C), bg, 5.0);
                (fg, bg, border)
            }
        }
    }
}

fn tone_hover_bg(tone: BadgeTone, theme: &ThemeTokens) -> ColorRgba {
    if theme.appearance.is_dark() {
        match tone {
            BadgeTone::Neutral => ColorRgba::from_rgb(0x343434),
            BadgeTone::Info => ColorRgba::from_rgb(0x1D3954),
            BadgeTone::Accent => ColorRgba::from_rgb(0x1E3957),
            BadgeTone::Success => ColorRgba::from_rgb(0x1D3B2A),
            BadgeTone::Warning => ColorRgba::from_rgb(0x3D2F19),
            BadgeTone::Danger => ColorRgba::from_rgb(0x422023),
        }
    } else {
        match tone {
            BadgeTone::Neutral => ColorRgba::from_rgb(0xE0E0E0),
            BadgeTone::Info => ColorRgba::from_rgb(0xD8EAFB),
            BadgeTone::Accent => ColorRgba::from_rgb(0xD5E9FB),
            BadgeTone::Success => ColorRgba::from_rgb(0xD5F0DF),
            BadgeTone::Warning => ColorRgba::from_rgb(0xFCECC4),
            BadgeTone::Danger => ColorRgba::from_rgb(0xFADADA),
        }
    }
}

fn tone_colors(tone: BadgeTone, theme: &ThemeTokens) -> (gpui::Rgba, gpui::Rgba, ColorRgba) {
    let (fg, bg, border) = tone_colors_raw(tone, theme);
    (rgba_color(fg), rgba_color(bg), border)
}

fn render_badge(badge: &BadgeItem, theme: &ThemeTokens) -> impl IntoElement {
    let (fg, bg, border) = tone_colors(badge.tone, theme);
    div()
        .px(sp(6.0))
        .py(px(2.0))
        .rounded(px(Radii::XS))
        .bg(bg)
        .border_1()
        .border_color(rgba_color(border))
        .text_size(sp(TypeScale::TEXT_XS.max(MIN_BADGE_FONT_PX)))
        .font_weight(FontWeight::MEDIUM)
        .text_color(fg)
        .child(SharedString::from(badge.label.clone()))
}

#[derive(Debug, PartialEq, Eq)]
enum MdInlineToken<'a> {
    Plain(&'a str),
    Code(&'a str),
    Bold(&'a str),
    Link { label: &'a str, url: &'a str },
}

fn parse_markdown_link(src: &str) -> Option<(&str, &str, usize)> {
    let after_open = src.strip_prefix('[')?;
    let mut close_bracket = None;
    for (idx, ch) in after_open.char_indices() {
        if ch == '\n' || ch == '\r' || ch == '[' {
            return None;
        }
        if ch == ']' {
            close_bracket = Some(idx);
            break;
        }
    }
    let label_end = close_bracket?;
    let label = &after_open[..label_end];
    if label.is_empty() {
        return None;
    }
    let after_label = &after_open[label_end + 1..];
    let after_paren = after_label.strip_prefix('(')?;
    let mut paren_depth = 0usize;
    let mut url_end = None;
    for (idx, ch) in after_paren.char_indices() {
        if ch.is_whitespace() {
            return None;
        }
        match ch {
            '(' => paren_depth += 1,
            ')' => {
                if paren_depth == 0 {
                    url_end = Some(idx);
                    break;
                }
                paren_depth -= 1;
            }
            _ => {}
        }
    }
    let u_end = url_end?;
    let url = &after_paren[..u_end];
    if url.is_empty() {
        return None;
    }
    let consumed = 1 + label_end + 1 + 1 + u_end + 1;
    Some((label, url, consumed))
}

fn parse_bare_url(src: &str) -> Option<(&str, usize)> {
    let prefix_len = if src.starts_with("https://") {
        8
    } else if src.starts_with("http://") {
        7
    } else {
        return None;
    };
    let mut raw_end = src.len();
    for (idx, ch) in src.char_indices() {
        if ch.is_whitespace() || matches!(ch, '<' | '>' | '"' | '\'' | '`') {
            raw_end = idx;
            break;
        }
    }
    let mut trimmed = &src[..raw_end];
    while let Some(last) = trimmed.chars().next_back() {
        if matches!(last, '.' | ',' | ';' | ':' | '!' | '?') {
            trimmed = &trimmed[..trimmed.len() - last.len_utf8()];
            continue;
        }
        if last == ')' {
            let opens = trimmed.bytes().filter(|&b| b == b'(').count();
            let closes = trimmed.bytes().filter(|&b| b == b')').count();
            if closes > opens {
                trimmed = &trimmed[..trimmed.len() - 1];
                continue;
            }
        }
        if last == ']' {
            let opens = trimmed.bytes().filter(|&b| b == b'[').count();
            let closes = trimmed.bytes().filter(|&b| b == b']').count();
            if closes > opens {
                trimmed = &trimmed[..trimmed.len() - 1];
                continue;
            }
        }
        break;
    }
    if trimmed.len() <= prefix_len {
        return None;
    }
    Some((trimmed, trimmed.len()))
}

fn parse_markdown_inline_tokens(text: &str) -> Vec<MdInlineToken<'_>> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut plain_start = 0usize;
    let mut i = 0usize;

    while i < text.len() {
        let rest = &text[i..];

        if let Some(after_tick) = rest.strip_prefix('`')
            && let Some(end) = after_tick.find('`')
        {
            if i > plain_start {
                out.push(MdInlineToken::Plain(&text[plain_start..i]));
            }
            out.push(MdInlineToken::Code(&after_tick[..end]));
            i += 1 + end + 1;
            plain_start = i;
            continue;
        }

        if rest.starts_with('[')
            && let Some((label, url, consumed)) = parse_markdown_link(rest)
        {
            if i > plain_start {
                out.push(MdInlineToken::Plain(&text[plain_start..i]));
            }
            out.push(MdInlineToken::Link { label, url });
            i += consumed;
            plain_start = i;
            continue;
        }

        let valid_url_boundary = i == 0 || {
            let prev = bytes[i - 1];
            !prev.is_ascii_alphanumeric() && prev != b'/' && prev != b':'
        };
        if valid_url_boundary
            && (rest.starts_with("https://") || rest.starts_with("http://"))
            && let Some((url, consumed)) = parse_bare_url(rest)
        {
            if i > plain_start {
                out.push(MdInlineToken::Plain(&text[plain_start..i]));
            }
            out.push(MdInlineToken::Link { label: url, url });
            i += consumed;
            plain_start = i;
            continue;
        }

        if let Some(after_bold) = rest.strip_prefix("**")
            && let Some(end) = after_bold.find("**")
            && end > 0
        {
            if i > plain_start {
                out.push(MdInlineToken::Plain(&text[plain_start..i]));
            }
            out.push(MdInlineToken::Bold(&after_bold[..end]));
            i += 2 + end + 2;
            plain_start = i;
            continue;
        }

        let step = rest.chars().next().map(char::len_utf8).unwrap_or(1);
        i += step;
    }

    if plain_start < text.len() {
        out.push(MdInlineToken::Plain(&text[plain_start..]));
    }
    out
}

fn render_markdown_line(
    block_idx: usize,
    line_idx: usize,
    line: &str,
    theme: &ThemeTokens,
) -> AnyElement {
    let trimmed = line.trim_end();
    let bullet_fg = rgba_color(ensure_wcag_contrast(theme.text_muted, theme.surface_1, 4.55));

    if let Some(h3) = trimmed.strip_prefix("### ") {
        return div()
            .pt(sp(2.0))
            .text_size(sp(TypeScale::TEXT_MD))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgba_color(theme.text_strong))
            .child(SharedString::from(h3.to_owned()))
            .into_any_element();
    }
    if let Some(h2) = trimmed.strip_prefix("## ") {
        return div()
            .pt(sp(3.0))
            .text_size(sp(TypeScale::TEXT_LG))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgba_color(theme.text_strong))
            .child(SharedString::from(h2.to_owned()))
            .into_any_element();
    }
    if let Some(h1) = trimmed.strip_prefix("# ") {
        return div()
            .pt(sp(4.0))
            .text_size(sp(TypeScale::TEXT_XL))
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(rgba_color(theme.text_strong))
            .child(SharedString::from(h1.to_owned()))
            .into_any_element();
    }
    if let Some(rest) = trimmed
        .strip_prefix("- ")
        .or_else(|| trimmed.strip_prefix("* "))
    {
        return div()
            .flex()
            .items_start()
            .gap(sp(6.0))
            .child(
                div()
                    .text_size(sp(TypeScale::TEXT_SM))
                    .text_color(bullet_fg)
                    .child("•"),
            )
            .child(render_inline_spans(block_idx, line_idx, rest, theme))
            .into_any_element();
    }
    if let Some(quote) = trimmed.strip_prefix("> ") {
        let quote_bar = ensure_wcag_contrast(theme.accent, theme.surface_1, 4.55);
        return div()
            .pl(sp(8.0))
            .border_l_2()
            .border_color(rgba_color(quote_bar))
            .child(render_inline_spans(block_idx, line_idx, quote, theme))
            .into_any_element();
    }
    render_inline_spans(block_idx, line_idx, trimmed, theme)
}

fn render_inline_spans(
    block_idx: usize,
    line_idx: usize,
    text: &str,
    theme: &ThemeTokens,
) -> AnyElement {
    let tokens = parse_markdown_inline_tokens(text);
    if tokens.len() == 1
        && let MdInlineToken::Plain(only) = tokens[0]
    {
        return plain_md_span(only, theme).into_any_element();
    }

    let is_dark = theme.appearance.is_dark();
    let code_bg = if is_dark {
        ColorRgba::from_rgb(0x2B2B2B)
    } else {
        ColorRgba::from_rgb(0xEFEFEF)
    };
    let code_border = if is_dark {
        ColorRgba::from_rgb(0x454545)
    } else {
        ColorRgba::from_rgb(0xD4D4D4)
    };
    let code_fg = ensure_wcag_contrast(theme.text_strong, code_bg, 7.0);

    // Official VS Code `textLink.foreground` / `textLink.activeForeground` (`#4DAAFC`/`#6BCEFF` Dark, `#005FB8` Light)
    let link_rgb = ensure_wcag_contrast(theme.accent, theme.surface_1, 4.8)
        .ensure_min_contrast(theme.editor_bg, 4.8);
    let raw_link_hover = if is_dark {
        ColorRgba::from_rgb(0x6BCEFF)
    } else {
        ColorRgba::from_rgb(0x005FB8)
    };
    let link_hover_rgb = ensure_wcag_contrast(raw_link_hover, theme.surface_1, 5.0)
        .ensure_min_contrast(theme.editor_bg, 5.0);

    let mut row = div().flex().flex_wrap().items_center().gap(sp(2.0));
    for (tok_idx, tok) in tokens.into_iter().enumerate() {
        match tok {
            MdInlineToken::Plain(s) => {
                row = row.child(plain_md_span(s, theme));
            }
            MdInlineToken::Code(code) => {
                row = row.child(
                    div()
                        .px(sp(4.0))
                        .py(px(1.0))
                        .rounded(px(Radii::XS))
                        .bg(rgba_color(code_bg))
                        .border_1()
                        .border_color(rgba_color(code_border))
                        .font(mono_font())
                        .text_size(sp(TypeScale::TEXT_XS.max(12.0)))
                        .text_color(rgba_color(code_fg))
                        .child(SharedString::from(code.to_owned())),
                );
            }
            MdInlineToken::Bold(b) => {
                row = row.child(
                    div()
                        .text_size(sp(TypeScale::TEXT_SM))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgba_color(theme.text_strong))
                        .child(SharedString::from(b.to_owned())),
                );
            }
            MdInlineToken::Link { label, url } => {
                let safe = is_safe_external_url(url);
                let url_owned = url.to_owned();
                let url_tip = url.to_owned();
                let theme_copy = *theme;
                let mut link_el = div()
                    .id(SharedString::from(format!(
                        "surface-md-link-{block_idx}-{line_idx}-{tok_idx}"
                    )))
                    .text_size(sp(TypeScale::TEXT_SM))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(rgba_color(link_rgb))
                    .border_b_1()
                    .border_color(rgba_color(link_rgb))
                    .child(SharedString::from(label.to_owned()));
                if safe {
                    link_el = link_el
                        .cursor_pointer()
                        .tooltip(chrome_tooltip(url_tip, None, theme_copy))
                        .hover(move |s| {
                            s.text_color(rgba_color(link_hover_rgb))
                                .border_color(rgba_color(link_hover_rgb))
                        })
                        .on_mouse_down(MouseButton::Left, move |_, _, cx| {
                            cx.stop_propagation();
                            open_url(&url_owned);
                        });
                }
                row = row.child(link_el);
            }
        }
    }
    row.into_any_element()
}

fn plain_md_span(s: &str, theme: &ThemeTokens) -> gpui::Div {
    let body_fg = ensure_wcag_contrast(theme.text_secondary, theme.surface_1, 4.8);
    div()
        .text_size(sp(TypeScale::TEXT_SM))
        .text_color(rgba_color(body_fg))
        .child(SharedString::from(s.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn surface_badge_tones_meet_wcag_contrast_and_opaque_borders() {
        for theme in [ThemeTokens::dark(), ThemeTokens::light()] {
            for tone in [
                BadgeTone::Neutral,
                BadgeTone::Info,
                BadgeTone::Accent,
                BadgeTone::Success,
                BadgeTone::Warning,
                BadgeTone::Danger,
            ] {
                let (fg, bg, border) = tone_colors_raw(tone, &theme);
                assert_eq!(bg.a(), 255, "badge bg must be crisp opaque for {tone:?}");
                assert_eq!(
                    border.a(),
                    255,
                    "badge border must be crisp opaque for {tone:?}"
                );
                let ratio = fg.contrast_ratio(bg);
                assert!(
                    ratio >= 4.95,
                    "badge {tone:?} in {:?} failed contrast: {ratio:.2}:1",
                    theme.appearance
                );
            }
        }
    }

    #[test]
    fn surface_markdown_tokenizer_parses_links_bare_urls_code_and_bold() {
        let line =
            "Check **VS Code** docs at [Official Spec](https://code.visualstudio.com/api) or `aexus-code` / https://example.com/path(1).";
        let toks = parse_markdown_inline_tokens(line);
        assert_eq!(
            toks,
            vec![
                MdInlineToken::Plain("Check "),
                MdInlineToken::Bold("VS Code"),
                MdInlineToken::Plain(" docs at "),
                MdInlineToken::Link {
                    label: "Official Spec",
                    url: "https://code.visualstudio.com/api",
                },
                MdInlineToken::Plain(" or "),
                MdInlineToken::Code("aexus-code"),
                MdInlineToken::Plain(" / "),
                MdInlineToken::Link {
                    label: "https://example.com/path(1)",
                    url: "https://example.com/path(1)",
                },
                MdInlineToken::Plain("."),
            ]
        );
    }
}
