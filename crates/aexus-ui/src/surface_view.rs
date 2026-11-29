//! Extensible Center Viewport Surface Renderer (`SurfacePort` / `SurfaceSnapshot`).
//!
//! Renders any mounted `SurfacePort`'s declarative `SurfaceBlock`s cleanly with zero
//! orchestration coupling.

use aexus_contract::SurfaceId;
use aexus_design::{Radii, Spacing, ThemeTokens, TypeScale};
use aexus_surface::{BadgeItem, BadgeTone, SurfaceBlock};
use gpui::prelude::*;
use gpui::{Context, FocusHandle, Focusable, MouseButton, SharedString, Window, div, px};

use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{rgba_color, ui_font};

pub struct SurfaceView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    last_action_status: Option<String>,
}

impl Focusable for SurfaceView {
    fn focus_handle(&self, _cx: &gpui::App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl SurfaceView {
    pub fn new(ctx: WorkbenchContext, cx: &mut Context<Self>) -> Self {
        Self {
            ctx,
            focus_handle: cx.focus_handle(),
            last_action_status: None,
        }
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
            .surfaces
            .lock()
            .ok()
            .map(|mut host| host.dispatch_action(&surface_id, &action_id, payload));
        match res {
            Some(Ok(val)) => {
                self.last_action_status = Some(format!("Action `{action_id}` ok: {val}"));
            }
            Some(Err(err)) => {
                self.last_action_status = Some(format!("Action `{action_id}` error: {err}"));
            }
            None => {}
        }
        self.ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
        cx.notify();
    }
}

fn tone_colors(tone: BadgeTone, theme: &ThemeTokens) -> (gpui::Rgba, gpui::Rgba) {
    match tone {
        BadgeTone::Neutral => (rgba_color(theme.text_primary), rgba_color(theme.surface_2)),
        BadgeTone::Info => (rgba_color(theme.info), rgba_color(theme.surface_2)),
        BadgeTone::Accent => (rgba_color(theme.accent), rgba_color(theme.selection_bg)),
        BadgeTone::Success => (rgba_color(theme.success), rgba_color(theme.surface_2)),
        BadgeTone::Warning => (rgba_color(theme.warn), rgba_color(theme.surface_2)),
        BadgeTone::Danger => (rgba_color(theme.danger), rgba_color(theme.surface_2)),
    }
}

fn render_badge(badge: &BadgeItem, theme: &ThemeTokens) -> impl IntoElement {
    let (fg, bg) = tone_colors(badge.tone, theme);
    div()
        .px(px(8.0))
        .py(px(2.0))
        .rounded(px(Radii::PILL))
        .bg(bg)
        .border_1()
        .border_color(rgba_color(theme.border_hairline))
        .text_size(px(TypeScale::TEXT_2XS))
        .text_color(fg)
        .child(SharedString::from(badge.label.clone()))
}

impl Render for SurfaceView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let (surfaces_list, active_snapshot) = {
            if let Ok(host) = self.ctx.surfaces.lock() {
                (host.list(), host.active_snapshot())
            } else {
                (Vec::new(), None)
            }
        };

        // Top surface switcher strip
        let mut switcher = div()
            .flex()
            .items_center()
            .gap(px(Spacing::SM))
            .px(px(Spacing::LG))
            .py(px(Spacing::MD))
            .bg(rgba_color(theme.surface_1))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .child(
                div()
                    .text_size(px(TypeScale::TEXT_XS))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(rgba_color(theme.text_muted))
                    .child("SURFACES"),
            );

        for desc in &surfaces_list {
            let sid = desc.id.clone();
            let mounted = desc.mounted;
            let title = desc.title.clone();
            switcher = switcher.child(
                div()
                    .id(SharedString::from(format!("surface-tab-{}", desc.id.as_str())))
                    .cursor_pointer()
                    .px(px(10.0))
                    .py(px(4.0))
                    .rounded(px(Radii::MD))
                    .bg(if mounted {
                        rgba_color(theme.surface_2)
                    } else {
                        rgba_color(theme.surface_sunken)
                    })
                    .border_1()
                    .border_color(if mounted {
                        rgba_color(theme.accent)
                    } else {
                        rgba_color(theme.border_hairline)
                    })
                    .text_size(px(TypeScale::TEXT_XS))
                    .text_color(if mounted {
                        rgba_color(theme.text_strong)
                    } else {
                        rgba_color(theme.text_muted)
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _window, cx| {
                            if let Ok(mut host) = this.ctx.surfaces.lock() {
                                let _ = host.mount(&sid);
                            }
                            this.ctx.set_center_view(
                                aexus_contract::CenterViewKind::Surface {
                                    surface_id: sid.clone(),
                                },
                            );
                            this.ctx.notify_ui(UiRefreshEvent::SurfaceChanged);
                            cx.notify();
                        }),
                    )
                    .child(SharedString::from(title)),
            );
        }

        let mut body = div()
            .id("surface-view-scroll")
            .flex_1()
            .overflow_y_scroll()
            .p(px(Spacing::XL))
            .flex()
            .flex_col()
            .gap(px(Spacing::LG));

        if let Some(status) = &self.last_action_status {
            body = body.child(
                div()
                    .px(px(10.0))
                    .py(px(6.0))
                    .rounded(px(Radii::MD))
                    .bg(rgba_color(theme.surface_1))
                    .border_1()
                    .border_color(rgba_color(theme.border_hairline))
                    .text_size(px(TypeScale::TEXT_XS))
                    .text_color(rgba_color(theme.text_secondary))
                    .child(SharedString::from(status.clone())),
            );
        }

        match active_snapshot {
            Some(snap) => {
                let surface_id = snap.descriptor.id.clone();
                for (idx, block) in snap.blocks.iter().enumerate() {
                    body = body.child(self.render_block(
                        idx,
                        &surface_id,
                        block,
                        &theme,
                        cx,
                    ));
                }
            }
            None => {
                body = body.child(
                    div()
                        .p(px(Spacing::XL))
                        .rounded(px(Radii::LG))
                        .bg(rgba_color(theme.surface_1))
                        .border_1()
                        .border_color(rgba_color(theme.border_hairline))
                        .flex()
                        .flex_col()
                        .gap(px(Spacing::SM))
                        .child(
                            div()
                                .text_size(px(TypeScale::TEXT_LG))
                                .font_weight(gpui::FontWeight::SEMIBOLD)
                                .text_color(rgba_color(theme.text_strong))
                                .child("No Surface Mounted"),
                        )
                        .child(
                            div()
                                .text_size(px(TypeScale::TEXT_SM))
                                .text_color(rgba_color(theme.text_muted))
                                .child("Select a surface tab above or mount one via `aexus-code surface mount <id>`."),
                        ),
                );
            }
        }

        div()
            .id("surface-view-root")
            .track_focus(&self.focus_handle)
            .font(ui_font())
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(theme.studio_canvas_bg))
            .text_color(rgba_color(theme.text_primary))
            .child(switcher)
            .child(body)
    }
}

impl SurfaceView {
    fn render_block(
        &self,
        idx: usize,
        surface_id: &SurfaceId,
        block: &SurfaceBlock,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> gpui::AnyElement {
        match block {
            SurfaceBlock::Heading {
                level,
                text,
                subtitle,
            } => {
                let size = match level {
                    1 => TypeScale::TEXT_XL,
                    2 => TypeScale::TEXT_LG,
                    _ => TypeScale::TEXT_MD,
                };
                let mut container = div().flex().flex_col().gap(px(4.0)).child(
                    div()
                        .text_size(px(size))
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(rgba_color(theme.text_strong))
                        .child(SharedString::from(text.clone())),
                );
                if let Some(sub) = subtitle {
                    container = container.child(
                        div()
                            .text_size(px(TypeScale::TEXT_SM))
                            .text_color(rgba_color(theme.text_muted))
                            .child(SharedString::from(sub.clone())),
                    );
                }
                container.into_any_element()
            }
            SurfaceBlock::KeyValueGrid { title, items } => {
                let mut card = div()
                    .p(px(Spacing::LG))
                    .rounded(px(Radii::LG))
                    .bg(rgba_color(theme.surface_2))
                    .border_1()
                    .border_color(rgba_color(theme.border_hairline))
                    .flex()
                    .flex_col()
                    .gap(px(Spacing::SM));
                if let Some(t) = title {
                    card = card.child(
                        div()
                            .text_size(px(TypeScale::TEXT_XS))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_muted))
                            .child(SharedString::from(t.clone())),
                    );
                }
                let mut grid = div().flex().flex_wrap().gap(px(Spacing::MD));
                for item in items {
                    let val_color = item
                        .tone
                        .map(|t| tone_colors(t, theme).0)
                        .unwrap_or_else(|| rgba_color(theme.text_strong));
                    grid = grid.child(
                        div()
                            .min_w(px(160.0))
                            .p(px(Spacing::MD))
                            .rounded(px(Radii::MD))
                            .bg(rgba_color(theme.surface_1))
                            .border_1()
                            .border_color(rgba_color(theme.border_subtle))
                            .flex()
                            .flex_col()
                            .gap(px(2.0))
                            .child(
                                div()
                                    .text_size(px(TypeScale::TEXT_2XS))
                                    .text_color(rgba_color(theme.text_muted))
                                    .child(SharedString::from(item.key.clone())),
                            )
                            .child(
                                div()
                                    .text_size(px(TypeScale::TEXT_SM))
                                    .font_weight(gpui::FontWeight::MEDIUM)
                                    .text_color(val_color)
                                    .child(SharedString::from(item.value.clone())),
                            ),
                    );
                }
                card.child(grid).into_any_element()
            }
            SurfaceBlock::List {
                title,
                items,
                ordered,
            } => {
                let mut card = div()
                    .p(px(Spacing::LG))
                    .rounded(px(Radii::LG))
                    .bg(rgba_color(theme.surface_2))
                    .border_1()
                    .border_color(rgba_color(theme.border_hairline))
                    .flex()
                    .flex_col()
                    .gap(px(Spacing::SM));
                if let Some(t) = title {
                    card = card.child(
                        div()
                            .text_size(px(TypeScale::TEXT_XS))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_muted))
                            .child(SharedString::from(t.clone())),
                    );
                }
                for (row_idx, item) in items.iter().enumerate() {
                    let prefix = if *ordered {
                        format!("{}. ", row_idx + 1)
                    } else {
                        "• ".to_owned()
                    };
                    let mut row = div()
                        .id(SharedString::from(format!("surface-list-{idx}-{row_idx}")))
                        .flex()
                        .items_center()
                        .justify_between()
                        .px(px(Spacing::MD))
                        .py(px(Spacing::SM))
                        .rounded(px(Radii::SM))
                        .bg(rgba_color(theme.surface_1));
                    let mut left = div().flex().flex_col().gap(px(2.0)).child(
                        div()
                            .text_size(px(TypeScale::TEXT_SM))
                            .text_color(rgba_color(theme.text_primary))
                            .child(SharedString::from(format!("{prefix}{}", item.primary))),
                    );
                    if let Some(sec) = &item.secondary {
                        left = left.child(
                            div()
                                .text_size(px(TypeScale::TEXT_XS))
                                .text_color(rgba_color(theme.text_muted))
                                .child(SharedString::from(sec.clone())),
                        );
                    }
                    row = row.child(left);
                    if let Some(badge) = &item.badge {
                        row = row.child(render_badge(badge, theme));
                    }
                    if let Some(action) = &item.action_id {
                        let sid = surface_id.clone();
                        let act = action.clone();
                        let item_id = item.id.clone();
                        row = row.cursor_pointer().on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, _window, cx| {
                                let payload = serde_json::json!({ "item_id": item_id });
                                this.dispatch_surface_action(sid.clone(), act.clone(), payload, cx);
                            }),
                        );
                    }
                    card = card.child(row);
                }
                card.into_any_element()
            }
            SurfaceBlock::BadgeStrip { badges } => {
                let mut strip = div().flex().flex_wrap().gap(px(Spacing::SM));
                for badge in badges {
                    strip = strip.child(render_badge(badge, theme));
                }
                strip.into_any_element()
            }
            SurfaceBlock::MarkdownNote { title, markdown } => {
                let mut card = div()
                    .p(px(Spacing::LG))
                    .rounded(px(Radii::LG))
                    .bg(rgba_color(theme.surface_1))
                    .border_1()
                    .border_color(rgba_color(theme.border_hairline))
                    .flex()
                    .flex_col()
                    .gap(px(Spacing::XS));
                if let Some(t) = title {
                    card = card.child(
                        div()
                            .text_size(px(TypeScale::TEXT_XS))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_strong))
                            .child(SharedString::from(t.clone())),
                    );
                }
                card.child(
                    div()
                        .text_size(px(TypeScale::TEXT_SM))
                        .text_color(rgba_color(theme.text_secondary))
                        .child(SharedString::from(markdown.clone())),
                )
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
                let (fg, bg) = tone_colors(*tone, theme);
                let sid = surface_id.clone();
                let act = action_id.clone();
                let pl = payload.clone();
                let is_enabled = *enabled;
                let mut btn = div()
                    .id(SharedString::from(format!("surface-act-{idx}-{action_id}")))
                    .flex()
                    .items_center()
                    .gap(px(Spacing::MD))
                    .px(px(12.0))
                    .py(px(7.0))
                    .rounded(px(Radii::MD))
                    .bg(bg)
                    .border_1()
                    .border_color(rgba_color(theme.border_active))
                    .text_size(px(TypeScale::TEXT_SM))
                    .font_weight(gpui::FontWeight::MEDIUM)
                    .text_color(fg)
                    .child(SharedString::from(label.clone()));
                if let Some(desc) = description {
                    btn = btn.child(
                        div()
                            .text_size(px(TypeScale::TEXT_XS))
                            .text_color(rgba_color(theme.text_muted))
                            .child(SharedString::from(desc.clone())),
                    );
                }
                if is_enabled {
                    btn = btn.cursor_pointer().on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _window, cx| {
                            this.dispatch_surface_action(sid.clone(), act.clone(), pl.clone(), cx);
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
                let mut box_el = div()
                    .p(px(Spacing::XL))
                    .rounded(px(Radii::LG))
                    .bg(rgba_color(theme.surface_1))
                    .border_1()
                    .border_color(rgba_color(theme.border_hairline))
                    .flex()
                    .flex_col()
                    .gap(px(Spacing::SM))
                    .child(
                        div()
                            .text_size(px(TypeScale::TEXT_MD))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_strong))
                            .child(SharedString::from(title.clone())),
                    )
                    .child(
                        div()
                            .text_size(px(TypeScale::TEXT_SM))
                            .text_color(rgba_color(theme.text_secondary))
                            .child(SharedString::from(message.clone())),
                    );
                if let Some(h) = hint {
                    box_el = box_el.child(
                        div()
                            .text_size(px(TypeScale::TEXT_XS))
                            .text_color(rgba_color(theme.text_muted))
                            .child(SharedString::from(h.clone())),
                    );
                }
                box_el.into_any_element()
            }
        }
    }
}
