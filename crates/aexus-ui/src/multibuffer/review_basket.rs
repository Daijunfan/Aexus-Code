//! Review Basket drawer, inline `NativeTextInput` review note composer, and Send-to-Agent workflow.

use aexus_contract::{ContextChip, ContextChipKind, ReviewNote, ReviewNoteId};
use aexus_design::ThemeTokens;
use gpui::prelude::*;
use gpui::{
    AnyElement, ClipboardItem, Context, FontWeight, MouseButton, SharedString, Window, div, px, rgb,
};
use uuid::Uuid;

use super::virtual_list::{NoteComposerTarget, RowGrid};
use super::{MultibufferView, PendingFocusInput};
use crate::assets::{codicon, icon};
use crate::components::tree_row::ensure_wcag_contrast;
use crate::theme::{ICON_BADGE_PX, hsla_color, mono_font, rgba_color, sp};

impl MultibufferView {
    pub(crate) fn open_note_composer_target(
        &mut self,
        target: NoteComposerTarget,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        self.editing_row = None;
        self.note_composer = Some(target);
        self.note_input.update(cx, |inp, cx| inp.clear(cx));
        if let Some(win) = window {
            self.note_input.read(cx).focus(win);
            self.pending_focus_input = None;
        } else {
            self.pending_focus_input = Some(PendingFocusInput::Note);
        }
        self.bump_generation();
        cx.notify();
    }

    /// Opens an inline review note composer anchored on the currently focused hunk (or first file).
    pub fn open_note_for_active_hunk(&mut self, cx: &mut Context<Self>) {
        self.ensure_virtual_rows_fresh();
        let target = if let Some(anchor) = self
            .hunk_anchors
            .get(self.active_hunk_cursor)
            .or_else(|| self.hunk_anchors.first())
            .cloned()
        {
            Some(NoteComposerTarget {
                resource: anchor.resource,
                hunk_id: Some(anchor.hunk_id),
                line_1based: anchor.new_start.max(1),
            })
        } else {
            self.diffs.first().map(|first_diff| NoteComposerTarget {
                resource: first_diff.resource.clone(),
                hunk_id: first_diff.hunks.first().map(|h| h.hunk_id.clone()),
                line_1based: first_diff
                    .hunks
                    .first()
                    .map(|h| h.new_start.max(1))
                    .unwrap_or(1),
            })
        };
        if let Some(t) = target {
            self.open_note_composer_target(t, None, cx);
        }
    }

    pub(crate) fn commit_note(&mut self, cx: &mut Context<Self>) {
        let Some(comp) = self.note_composer.take() else {
            return;
        };
        let body = self.note_input.read(cx).text().trim().to_owned();
        self.note_input.update(cx, |inp, cx| inp.clear(cx));
        self.pending_focus_input = None;
        if body.is_empty() {
            self.bump_generation();
            cx.notify();
            return;
        }
        let rel = self.relative_display_path(&comp.resource.path);
        if let Ok(mut basket) = self.ctx.review_basket.write() {
            let note = basket.add_note(comp.resource, comp.hunk_id, comp.line_1based, body);
            let _ = self.ctx.store.upsert_review_note_async(&note);
        }
        self.status_banner = Some(format!(
            "Added review note @ {rel}:{} (⇧⌥⌘Enter to send basket).",
            comp.line_1based
        ));
        self.bump_generation();
        cx.notify();
    }

    pub(crate) fn cancel_note_composer(&mut self, cx: &mut Context<Self>) {
        if self.note_composer.take().is_some() {
            self.note_input.update(cx, |inp, cx| inp.clear(cx));
            self.pending_focus_input = None;
            self.bump_generation();
            cx.notify();
        }
    }

    pub(crate) fn remove_note_by_id(&mut self, id: ReviewNoteId, cx: &mut Context<Self>) {
        if let Ok(mut basket) = self.ctx.review_basket.write() {
            let _ = basket.remove_note(&id);
        }
        let _ = self.ctx.store.delete_review_note_async(&id);
        self.bump_generation();
        cx.notify();
    }

    pub(crate) fn clear_all_notes(&mut self, cx: &mut Context<Self>) {
        let ids: Vec<ReviewNoteId> = self
            .ctx
            .review_basket
            .read()
            .map(|b| b.list_notes().iter().map(|n| n.id.clone()).collect())
            .unwrap_or_default();
        if let Ok(mut basket) = self.ctx.review_basket.write() {
            basket.clear_notes();
        }
        for id in ids {
            let _ = self.ctx.store.delete_review_note_async(&id);
        }
        self.status_banner = Some("Cleared all review notes from basket.".to_owned());
        self.bump_generation();
        cx.notify();
    }

    /// Toggles the collapsible Review Basket drawer panel.
    pub fn toggle_basket_drawer(&mut self, cx: &mut Context<Self>) {
        self.basket_drawer_open = !self.basket_drawer_open;
        cx.notify();
    }

    /// Copies the Review Basket as Markdown and clears delivered notes only after the
    /// active session accepts the context chip. Unsupported sessions can use manual paste.
    pub fn send_basket_to_ai(&mut self, cx: &mut Context<Self>) {
        let (md, note_count, file_count, reviewed_count, note_ids) = {
            let Ok(basket) = self.ctx.review_basket.read() else {
                return;
            };
            let (nc, fc) = basket.summary_counts();
            let ids: Vec<ReviewNoteId> = basket.list_notes().iter().map(|n| n.id.clone()).collect();
            (
                basket.export_markdown(Some(&self.diffs)),
                nc,
                fc,
                basket.reviewed_count(),
                ids,
            )
        };
        if note_count == 0 && reviewed_count == 0 {
            self.status_banner = Some(
                "Review Basket is empty — click `+` on any diff line or press ⇧⌥⌘C to add a note."
                    .to_owned(),
            );
            cx.notify();
            return;
        }

        cx.write_to_clipboard(ClipboardItem::new_string(md.clone()));
        let chip = ContextChip {
            id: format!("review-basket-{}", Uuid::new_v4()),
            label: if note_count > 0 {
                format!("Review Basket ({note_count} notes · {file_count}f)")
            } else {
                format!("Review Basket ({reviewed_count} reviewed)")
            },
            kind: ContextChipKind::DiffReviewBasket,
            payload: md,
        };
        if let Err(err) = self.ctx.try_attach_chip_to_active_session(chip) {
            self.status_banner = Some(format!(
                "Review Basket kept: {err}. Markdown copied — paste it into the intended Agent."
            ));
            cx.notify();
            return;
        }

        // Only delete notes included in the successfully attached snapshot.
        if let Ok(mut basket) = self.ctx.review_basket.write() {
            for id in &note_ids {
                let _ = basket.remove_note(id);
            }
        }
        for id in note_ids {
            let _ = self.ctx.store.delete_review_note_async(&id);
        }
        self.basket_drawer_open = false;
        self.bump_generation();
        self.status_banner = Some(format!(
            "Attached Review Basket ({note_count} notes, {reviewed_count} reviewed) to Agent & copied Markdown."
        ));
        cx.notify();
    }

    pub(crate) fn copy_basket_markdown(&mut self, cx: &mut Context<Self>) {
        let Ok(basket) = self.ctx.review_basket.read() else {
            return;
        };
        let md = basket.export_markdown(Some(&self.diffs));
        cx.write_to_clipboard(ClipboardItem::new_string(md));
        self.status_banner = Some("Copied Review Basket Markdown to clipboard.".to_owned());
        cx.notify();
    }

    pub(crate) fn render_basket_drawer(
        &self,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let notes: Vec<ReviewNote> = self
            .ctx
            .review_basket
            .read()
            .map(|b| b.list_notes().to_vec())
            .unwrap_or_default();

        let drawer_muted = ensure_wcag_contrast(theme.text_muted, theme.sidebar_bg, 4.55);
        let drawer_sec = ensure_wcag_contrast(theme.text_secondary, theme.sidebar_bg, 4.8);
        let drawer_err = ensure_wcag_contrast(theme.status_error, theme.sidebar_bg, 4.65);
        let note_link_fg = ensure_wcag_contrast(theme.accent, theme.editor_bg, 4.8);
        let note_close_fg = ensure_wcag_contrast(theme.text_muted, theme.editor_bg, 4.55);

        let mut list = div()
            .id("review-basket-drawer")
            .w_full()
            .max_h(sp(184.0))
            .overflow_y_scroll()
            .px(sp(12.0))
            .py(sp(8.0))
            .bg(rgba_color(theme.sidebar_bg))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .flex_col()
            .gap(sp(5.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_size(sp(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_strong))
                            .child(SharedString::from(format!(
                                "DIFF REVIEW BASKET ({} note{})",
                                notes.len(),
                                if notes.len() == 1 { "" } else { "s" }
                            ))),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(sp(6.0))
                            .child(
                                div()
                                    .id("basket-copy-md")
                                    .cursor_pointer()
                                    .h(sp(22.0))
                                    .px(sp(7.0))
                                    .rounded(px(4.0))
                                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                                    .flex()
                                    .items_center()
                                    .gap(sp(4.0))
                                    .text_size(sp(11.0))
                                    .text_color(rgba_color(drawer_sec))
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|this, _ev, _w, cx| {
                                            this.copy_basket_markdown(cx);
                                        }),
                                    )
                                    .child(codicon(
                                        icon::COPY,
                                        ICON_BADGE_PX,
                                        hsla_color(drawer_sec),
                                    ))
                                    .child("Copy Markdown"),
                            )
                            .when(!notes.is_empty(), |el| {
                                el.child(
                                    div()
                                        .id("basket-clear-all")
                                        .cursor_pointer()
                                        .h(sp(22.0))
                                        .px(sp(7.0))
                                        .rounded(px(4.0))
                                        .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                                        .flex()
                                        .items_center()
                                        .gap(sp(4.0))
                                        .text_size(sp(11.0))
                                        .text_color(rgba_color(drawer_err))
                                        .on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(|this, _ev, _w, cx| {
                                                this.clear_all_notes(cx);
                                            }),
                                        )
                                        .child(codicon(
                                            icon::TRASH,
                                            ICON_BADGE_PX,
                                            hsla_color(drawer_err),
                                        ))
                                        .child("Clear"),
                                )
                            }),
                    ),
            );

        if notes.is_empty() {
            list = list.child(
                div()
                    .py(sp(4.0))
                    .text_size(sp(12.0))
                    .text_color(rgba_color(drawer_muted))
                    .child("No review notes yet. Click `+` in the line gutter or press ⇧⌥⌘C on any hunk."),
            );
        } else {
            for (idx, note) in notes.into_iter().enumerate() {
                let rel = self.relative_display_path(&note.resource.path);
                let jump_note = note.clone();
                let del_id = note.id.clone();
                list = list.child(
                    div()
                        .id(SharedString::from(format!("drawer-note-{idx}")))
                        .cursor_pointer()
                        .px(sp(8.0))
                        .py(sp(4.0))
                        .rounded(px(4.0))
                        .bg(rgba_color(theme.editor_bg))
                        .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                        .border_1()
                        .border_color(rgba_color(theme.border_subtle))
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(sp(8.0))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, _w, cx| {
                                this.jump_to_note(&jump_note, cx);
                            }),
                        )
                        .child(
                            div()
                                .min_w_0()
                                .flex_1()
                                .flex()
                                .items_center()
                                .gap(sp(8.0))
                                .overflow_hidden()
                                .child(
                                    div()
                                        .flex_shrink_0()
                                        .font(mono_font())
                                        .text_size(sp(11.0))
                                        .text_color(rgba_color(note_link_fg))
                                        .child(SharedString::from(format!("{rel}:{}", note.line))),
                                )
                                .child(
                                    div()
                                        .min_w_0()
                                        .flex_1()
                                        .overflow_hidden()
                                        .whitespace_nowrap()
                                        .text_size(sp(12.0))
                                        .text_color(rgba_color(theme.text_primary))
                                        .child(SharedString::from(note.body)),
                                ),
                        )
                        .child(
                            div()
                                .id(SharedString::from(format!("drawer-del-{idx}")))
                                .cursor_pointer()
                                .w(sp(20.0))
                                .h(sp(20.0))
                                .rounded(px(4.0))
                                .hover(|s| s.bg(rgba_color(theme.toolbar_hover_bg)))
                                .flex()
                                .items_center()
                                .justify_center()
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _ev, _w, cx| {
                                        cx.stop_propagation();
                                        this.remove_note_by_id(del_id.clone(), cx);
                                    }),
                                )
                                .child(codicon(
                                    icon::CLOSE,
                                    ICON_BADGE_PX,
                                    hsla_color(note_close_fg),
                                )),
                        ),
                );
            }
        }

        list.into_any_element()
    }

    pub(crate) fn render_inline_note_composer(
        &self,
        rel_path: &str,
        line_1based: usize,
        grid: RowGrid,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let comp_accent = ensure_wcag_contrast(theme.accent, theme.sidebar_bg, 4.8);
        let comp_muted = ensure_wcag_contrast(theme.text_muted, theme.sidebar_bg, 4.55);
        div()
            .id("inline-note-composer-row")
            .flex_shrink_0()
            .w_full()
            .h(grid.row_h)
            .overflow_hidden()
            .pl(grid.snap(24.0))
            .pr(grid.snap(12.0))
            .py(grid.snap(6.0))
            .bg(rgba_color(theme.sidebar_bg))
            .border_l_2()
            .border_b_1()
            .border_color(rgba_color(theme.border_focus))
            .flex()
            .flex_col()
            .justify_between()
            .gap(grid.snap(4.0))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(grid.snap(6.0))
                            .text_size(sp(11.0))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_primary))
                            .child(codicon(
                                icon::EDIT,
                                ICON_BADGE_PX,
                                hsla_color(comp_accent),
                            ))
                            .child(SharedString::from(format!(
                                "Review Note @ {rel_path}:{line_1based}"
                            ))),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(grid.snap(6.0))
                            .child(
                                div()
                                    .id("inline-note-save-btn")
                                    .cursor_pointer()
                                    .h(grid.snap(20.0))
                                    .px(grid.snap(8.0))
                                    .rounded(px(4.0))
                                    .bg(rgba_color(theme.button_bg))
                                    .hover(|s| s.bg(rgba_color(theme.button_hover_bg)))
                                    .flex()
                                    .items_center()
                                    .text_size(sp(11.0))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(rgb(0xFFFFFF))
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|this, _ev, _w, cx| {
                                            cx.stop_propagation();
                                            this.commit_note(cx);
                                        }),
                                    )
                                    .child("Save (↵)"),
                            )
                            .child(
                                div()
                                    .id("inline-note-cancel-btn")
                                    .cursor_pointer()
                                    .h(grid.snap(20.0))
                                    .px(grid.snap(6.0))
                                    .rounded(px(4.0))
                                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                                    .flex()
                                    .items_center()
                                    .text_size(sp(11.0))
                                    .text_color(rgba_color(comp_muted))
                                    .on_mouse_down(
                                        MouseButton::Left,
                                        cx.listener(|this, _ev, window, cx| {
                                            cx.stop_propagation();
                                            this.cancel_note_composer(cx);
                                            window.focus(&this.focus_handle);
                                        }),
                                    )
                                    .child("Cancel"),
                            ),
                    ),
            )
            .child(div().w_full().child(self.note_input.clone()))
            .into_any_element()
    }
}
