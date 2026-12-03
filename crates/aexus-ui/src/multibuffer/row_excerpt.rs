//! Excerpt row, anchored review note, and separator renderers for `MultibufferView`.

use aexus_contract::{ResourceId, ReviewNote};
use aexus_design::{Radii, ThemeTokens};
use gpui::prelude::*;
use gpui::{AnyElement, Context, MouseButton, MouseDownEvent, SharedString, div, px};

use super::MultibufferView;
use super::context_menu::{DiffContextMenu, DiffContextMenuTarget};
use super::virtual_list::{
    ANCHORED_NOTE_HEIGHT_PX, CODE_ROW_HEIGHT_PX, EditTarget, NoteComposerTarget,
    SEPARATOR_ROW_HEIGHT_PX, render_syntax_and_intraline_code,
};
use crate::assets::{codicon, icon};
use crate::theme::{ICON_BADGE_PX, hsla_color, mono_font, rgba_color, sp};

impl MultibufferView {
    pub(crate) fn render_excerpt_separator(
        &self,
        r_idx: usize,
        skipped_lines: usize,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        div()
            .id(SharedString::from(format!("ex-sep-{r_idx}")))
            .cursor_pointer()
            .flex_shrink_0()
            .w_full()
            .h(sp(SEPARATOR_ROW_HEIGHT_PX))
            .overflow_hidden()
            .px(sp(12.0))
            .bg(rgba_color(theme.diff.hunk_header_bg))
            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .items_center()
            .gap(sp(6.0))
            .text_size(sp(11.0))
            .text_color(rgba_color(theme.diff.hunk_header_fg))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, window, cx| {
                    window.focus(&this.focus_handle);
                    this.context_menu = None;
                    if let Ok(mut mb) = this.ctx.multibuffer.write()
                        && let Some(session) = mb.as_mut()
                        && let Ok(revealed) = session.expand_separator(r_idx, 8)
                    {
                        this.status_banner = Some(format!("Expanded +{revealed} hidden line(s)."));
                    }
                    this.bump_generation();
                    cx.notify();
                }),
            )
            .child(codicon(
                icon::ELLIPSIS,
                ICON_BADGE_PX,
                hsla_color(theme.diff.hunk_header_fg),
            ))
            .child(SharedString::from(format!(
                "{skipped_lines} hidden line(s) — click to expand ±8 lines"
            )))
            .into_any_element()
    }

    pub(crate) fn render_anchored_note_row(
        &self,
        v_idx: usize,
        note: &ReviewNote,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let note_id = note.id.clone();
        div()
            .id(SharedString::from(format!("anchored-note-{v_idx}")))
            .flex_shrink_0()
            .w_full()
            .h(sp(ANCHORED_NOTE_HEIGHT_PX))
            .overflow_hidden()
            .pl(sp(24.0))
            .pr(sp(12.0))
            .bg(rgba_color(theme.sidebar_bg))
            .border_l_2()
            .border_b_1()
            .border_color(rgba_color(theme.border_focus))
            .flex()
            .items_center()
            .justify_between()
            .gap(sp(8.0))
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .flex()
                    .items_center()
                    .gap(sp(6.0))
                    .overflow_hidden()
                    .child(codicon(
                        icon::EDIT,
                        ICON_BADGE_PX,
                        hsla_color(theme.border_focus),
                    ))
                    .child(
                        div()
                            .flex_shrink_0()
                            .font(mono_font())
                            .text_size(sp(10.5))
                            .text_color(rgba_color(theme.border_focus))
                            .child(SharedString::from(format!("L{}", note.line))),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .text_size(sp(12.0))
                            .text_color(rgba_color(theme.text_primary))
                            .child(SharedString::from(note.body.clone())),
                    ),
            )
            .child(
                div()
                    .id(SharedString::from(format!("del-note-{v_idx}")))
                    .cursor_pointer()
                    .w(sp(18.0))
                    .h(sp(18.0))
                    .rounded(px(Radii::SM))
                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _w, cx| {
                            cx.stop_propagation();
                            this.remove_note_by_id(note_id.clone(), cx);
                        }),
                    )
                    .child(codicon(
                        icon::CLOSE,
                        ICON_BADGE_PX,
                        hsla_color(theme.text_muted),
                    )),
            )
            .into_any_element()
    }

    pub(crate) fn render_excerpt_code_line(
        &self,
        r_idx: usize,
        resource: &ResourceId,
        doc_line: usize,
        text: &str,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_editing =
            matches!(&self.editing_row, Some(EditTarget::MultibufferRow(idx)) if *idx == r_idx);
        let (initial_text, note_res, line_1based) =
            (text.to_owned(), resource.clone(), doc_line + 1);
        let (ctx_res, ctx_rel, ctx_text) = (
            resource.clone(),
            self.relative_display_path(&resource.path),
            text.to_owned(),
        );

        let content_el = if is_editing {
            div()
                .min_w_0()
                .flex_1()
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .child(self.row_edit_input.clone())
                .into_any_element()
        } else {
            let syntax_runs = self.cached_syntax_runs(&resource.path, text, theme);
            render_syntax_and_intraline_code(
                text,
                &syntax_runs,
                &[],
                hsla_color(theme.editor_bg),
                theme,
            )
        };

        div()
            .id(SharedString::from(format!("mb-row-{r_idx}")))
            .cursor_pointer()
            .flex_shrink_0()
            .w_full()
            .h(sp(CODE_ROW_HEIGHT_PX))
            .overflow_hidden()
            .pr(sp(10.0))
            .bg(rgba_color(if is_editing {
                theme.selection_bg.with_alpha(0.32)
            } else {
                theme.editor_bg
            }))
            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
            .flex()
            .items_center()
            .font(mono_font())
            .text_size(sp(12.5))
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, window, cx| {
                    this.context_menu = None;
                    if !matches!(&this.editing_row, Some(EditTarget::MultibufferRow(idx)) if *idx == r_idx)
                    {
                        this.start_row_edit(
                            EditTarget::MultibufferRow(r_idx),
                            initial_text.clone(),
                            Some(window),
                            cx,
                        );
                    }
                }),
            )
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    window.focus(&this.focus_handle);
                    this.context_menu = Some(DiffContextMenu {
                        position: ev.position,
                        target: DiffContextMenuTarget::Line {
                            resource: ctx_res.clone(),
                            rel_path: ctx_rel.clone(),
                            hunk_id: None,
                            line_1based,
                            text: ctx_text.clone(),
                            edit_target: Some(EditTarget::MultibufferRow(r_idx)),
                        },
                    });
                    cx.notify();
                }),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .w(px(3.0))
                    .h_full()
                    .bg(rgba_color(if is_editing {
                        theme.border_focus
                    } else {
                        theme.editor_bg
                    })),
            )
            .child(
                div()
                    .id(SharedString::from(format!("mb-row-plus-{r_idx}")))
                    .cursor_pointer()
                    .flex_shrink_0()
                    .w(sp(18.0))
                    .h(sp(16.0))
                    .ml(sp(2.0))
                    .rounded(px(Radii::XS))
                    .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                    .flex()
                    .items_center()
                    .justify_center()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, window, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.open_note_composer_target(
                                NoteComposerTarget {
                                    resource: note_res.clone(),
                                    hunk_id: None,
                                    line_1based,
                                },
                                Some(window),
                                cx,
                            );
                        }),
                    )
                    .child(codicon(
                        icon::ADD,
                        ICON_BADGE_PX,
                        hsla_color(theme.text_muted),
                    )),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .w(sp(48.0))
                    .pr(sp(10.0))
                    .mr(sp(10.0))
                    .border_r_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .flex()
                    .justify_end()
                    .text_size(sp(11.5))
                    .text_color(rgba_color(theme.line_number_fg))
                    .child(SharedString::from(line_1based.to_string())),
            )
            .child(content_el)
            .into_any_element()
    }
}
