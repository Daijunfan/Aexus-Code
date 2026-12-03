//! Virtual row renderer for diff hunks, single-`StyledText` code lines, editable excerpts,
//! separators, and anchored review notes.

use aexus_contract::{HunkId, ResourceId};
use aexus_design::{Radii, ThemeTokens};
use aexus_review::{DiffLineKind, FileChangeKind, InlineDiffSpan};
use gpui::prelude::*;
use gpui::{AnyElement, Context, MouseButton, MouseDownEvent, SharedString, div, px};

use super::MultibufferView;
use super::context_menu::{DiffContextMenu, DiffContextMenuTarget};
use super::virtual_list::{
    CODE_ROW_HEIGHT_PX, EditTarget, HUNK_HEADER_HEIGHT_PX, NOTICE_ROW_HEIGHT_PX,
    NoteComposerTarget, VirtualRow, render_syntax_and_intraline_code,
};
use crate::assets::{codicon, icon};
use crate::theme::{ICON_BADGE_PX, hsla_color, mono_font, rgba_color, sp};

impl MultibufferView {
    pub(crate) fn render_virtual_row(
        &self,
        v_idx: usize,
        row: &VirtualRow,
        theme: &ThemeTokens,
        is_dark: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        match row {
            VirtualRow::DiffFileHeader(summary) => {
                self.render_file_header_row("diff", summary, theme, is_dark, cx)
            }
            VirtualRow::DiffBinaryOrEmpty {
                is_binary,
                change_kind,
            } => {
                let msg = if *is_binary {
                    "Binary file modified — byte payload omitted from inline diff."
                } else {
                    match change_kind {
                        FileChangeKind::Renamed => "File renamed with zero content changes.",
                        FileChangeKind::Added | FileChangeKind::Untracked => "Empty file created.",
                        FileChangeKind::Deleted => "Empty file removed.",
                        FileChangeKind::Modified => "No line-level changes.",
                    }
                };
                div()
                    .flex_shrink_0()
                    .w_full()
                    .h(sp(NOTICE_ROW_HEIGHT_PX))
                    .overflow_hidden()
                    .px(sp(16.0))
                    .bg(rgba_color(theme.editor_bg))
                    .border_b_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .flex()
                    .items_center()
                    .text_size(sp(11.5))
                    .text_color(rgba_color(theme.text_muted))
                    .child(msg)
                    .into_any_element()
            }
            VirtualRow::DiffHunkHeader {
                file_idx,
                hunk_idx,
                global_hunk_ordinal,
                resource,
                hunk_id,
                header,
                reviewed,
                can_expand_up,
                can_expand_down,
                note_line,
            } => self.render_hunk_header(
                v_idx,
                *file_idx,
                *hunk_idx,
                *global_hunk_ordinal,
                resource,
                hunk_id,
                header,
                *reviewed,
                *can_expand_up,
                *can_expand_down,
                *note_line,
                theme,
                cx,
            ),
            VirtualRow::DiffCodeLine {
                file_idx,
                hunk_idx,
                line_idx,
                resource,
                hunk_id,
                kind,
                old_line,
                new_line,
                text,
                spans,
            } => self.render_diff_code_line(
                *file_idx, *hunk_idx, *line_idx, resource, hunk_id, *kind, *old_line, *new_line,
                text, spans, theme, cx,
            ),
            VirtualRow::ExcerptFileHeader {
                document_id,
                resource,
                rel_path,
                dirty,
                revision,
                excerpt_count,
                collapsed,
            } => self.render_excerpt_header_row(
                "ex",
                v_idx,
                document_id,
                resource,
                rel_path,
                *dirty,
                *revision,
                *excerpt_count,
                *collapsed,
                theme,
                is_dark,
                cx,
            ),
            VirtualRow::ExcerptSeparator {
                row_idx,
                skipped_lines,
            } => self.render_excerpt_separator(*row_idx, *skipped_lines, theme, cx),
            VirtualRow::ExcerptCodeLine {
                row_idx,
                resource,
                doc_line,
                text,
            } => self.render_excerpt_code_line(*row_idx, resource, *doc_line, text, theme, cx),
            VirtualRow::AnchoredNote { note } => {
                self.render_anchored_note_row(v_idx, note, theme, cx)
            }
            VirtualRow::InlineNoteComposer {
                rel_path,
                line_1based,
            } => self.render_inline_note_composer(rel_path, *line_1based, theme, cx),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn render_hunk_header(
        &self,
        v_idx: usize,
        fi: usize,
        hi: usize,
        ord: usize,
        resource: &ResourceId,
        hunk_id: &HunkId,
        header: &str,
        reviewed: bool,
        can_expand_up: bool,
        can_expand_down: bool,
        note_line: usize,
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_active_hunk = self.active_hunk_cursor == ord;
        let (hunk_id_toggle, hunk_res_toggle) = (hunk_id.clone(), resource.clone());
        let (note_res, note_hid) = (resource.clone(), Some(hunk_id.clone()));

        let expand_btn = |id: String, label: &'static str, up: bool, cx: &mut Context<Self>| {
            div()
                .id(SharedString::from(id))
                .cursor_pointer()
                .h(sp(18.0))
                .px(sp(5.0))
                .rounded(px(Radii::SM))
                .whitespace_nowrap()
                .bg(rgba_color(theme.sidebar_bg.with_alpha(0.75)))
                .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                .flex()
                .items_center()
                .text_size(sp(10.5))
                .text_color(rgba_color(theme.text_secondary))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, _ev, _w, cx| {
                        cx.stop_propagation();
                        this.context_menu = None;
                        if up {
                            this.expand_diff_hunk(fi, hi, 10, 0, cx);
                        } else {
                            this.expand_diff_hunk(fi, hi, 0, 10, cx);
                        }
                    }),
                )
                .child(label)
        };

        let left = div()
            .h_full()
            .flex()
            .items_center()
            .gap(sp(6.0))
            .child(div().w(px(3.0)).h_full().bg(rgba_color(if is_active_hunk {
                theme.border_focus
            } else {
                theme.diff.hunk_header_bg
            })))
            .when(can_expand_up, |el| {
                el.child(expand_btn(format!("exp-up-{fi}-{hi}"), "↑ +10", true, cx))
            })
            .child(
                div()
                    .pl(sp(4.0))
                    .font(mono_font())
                    .text_size(sp(11.0))
                    .text_color(rgba_color(theme.diff.hunk_header_fg))
                    .child(SharedString::from(header.to_owned())),
            )
            .when(can_expand_down, |el| {
                el.child(expand_btn(format!("exp-dn-{fi}-{hi}"), "↓ +10", false, cx))
            });

        let right = div()
            .flex()
            .items_center()
            .gap(sp(6.0))
            .child(
                div()
                    .id(SharedString::from(format!("hunk-rev-{fi}-{hi}")))
                    .cursor_pointer()
                    .h(sp(20.0))
                    .px(sp(6.0))
                    .rounded(px(Radii::SM))
                    .whitespace_nowrap()
                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .text_size(sp(11.0))
                    .text_color(rgba_color(if reviewed {
                        theme.status_idle
                    } else {
                        theme.text_muted
                    }))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, _w, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            if let Ok(mut basket) = this.ctx.review_basket.write() {
                                let rev = basket.toggle_reviewed(hunk_id_toggle.clone());
                                let _ = this.ctx.store.set_review_hunk_async(
                                    &hunk_res_toggle,
                                    &hunk_id_toggle,
                                    rev,
                                );
                            }
                            this.bump_generation();
                            cx.notify();
                        }),
                    )
                    .child(if reviewed {
                        codicon(icon::CHECK, ICON_BADGE_PX, hsla_color(theme.status_idle))
                            .into_any_element()
                    } else {
                        div()
                            .w(sp(11.0))
                            .h(sp(11.0))
                            .rounded(px(Radii::XS))
                            .border_1()
                            .border_color(rgba_color(theme.text_muted))
                            .into_any_element()
                    })
                    .child(if reviewed { "Reviewed" } else { "Review" }),
            )
            .child(
                div()
                    .id(SharedString::from(format!("hunk-add-note-{fi}-{hi}")))
                    .cursor_pointer()
                    .h(sp(20.0))
                    .px(sp(6.0))
                    .rounded(px(Radii::SM))
                    .whitespace_nowrap()
                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                    .flex()
                    .items_center()
                    .gap(sp(4.0))
                    .text_size(sp(11.0))
                    .text_color(rgba_color(theme.text_secondary))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _ev, window, cx| {
                            cx.stop_propagation();
                            this.context_menu = None;
                            this.open_note_composer_target(
                                NoteComposerTarget {
                                    resource: note_res.clone(),
                                    hunk_id: note_hid.clone(),
                                    line_1based: note_line,
                                },
                                Some(window),
                                cx,
                            );
                        }),
                    )
                    .child(codicon(
                        icon::ADD,
                        ICON_BADGE_PX,
                        hsla_color(theme.text_secondary),
                    ))
                    .child("Note"),
            );

        div()
            .id(SharedString::from(format!("vhunk-{v_idx}")))
            .flex_shrink_0()
            .w_full()
            .h(sp(HUNK_HEADER_HEIGHT_PX))
            .overflow_hidden()
            .pr(sp(10.0))
            .bg(rgba_color(theme.diff.hunk_header_bg))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .items_center()
            .justify_between()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, window, cx| {
                    window.focus(&this.focus_handle);
                    this.context_menu = None;
                    this.active_hunk_cursor = ord;
                    cx.notify();
                }),
            )
            .child(left)
            .child(right)
            .into_any_element()
    }

    #[allow(clippy::too_many_arguments)]
    fn render_diff_code_line(
        &self,
        file_idx: usize,
        hunk_idx: usize,
        line_idx: usize,
        resource: &ResourceId,
        hunk_id: &HunkId,
        kind: DiffLineKind,
        old_line: Option<usize>,
        new_line: Option<usize>,
        text: &str,
        spans: &[InlineDiffSpan],
        theme: &ThemeTokens,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let editable_new_line = match kind {
            DiffLineKind::Added | DiffLineKind::Context => new_line,
            DiffLineKind::Removed => None,
        };
        let is_editing = editable_new_line.is_some_and(|ln| {
            matches!(
                &self.editing_row,
                Some(EditTarget::DirectFileLine { resource: r, line_1based })
                    if r == resource && *line_1based == ln
            )
        });
        let (row_bg, text_fg, gutter_bar, emph_bg, prefix) = match kind {
            DiffLineKind::Added => (
                rgba_color(theme.diff.added_bg),
                rgba_color(theme.diff.added_fg),
                rgba_color(theme.diff.added_gutter),
                hsla_color(theme.diff.inline_added_bg),
                "+",
            ),
            DiffLineKind::Removed => (
                rgba_color(theme.diff.deleted_bg),
                rgba_color(theme.diff.deleted_fg),
                rgba_color(theme.diff.deleted_gutter),
                hsla_color(theme.diff.inline_deleted_bg),
                "-",
            ),
            DiffLineKind::Context => (
                rgba_color(theme.editor_bg),
                rgba_color(theme.text_primary),
                rgba_color(theme.editor_bg),
                hsla_color(theme.editor_bg),
                " ",
            ),
        };
        let old_str = old_line.map(|n| n.to_string()).unwrap_or_default();
        let new_str = new_line.map(|n| n.to_string()).unwrap_or_default();
        let note_line_target = new_line.or(old_line).unwrap_or(1);
        let (note_res, note_hid) = (resource.clone(), Some(hunk_id.clone()));

        let code_content: AnyElement = if is_editing {
            div()
                .min_w_0()
                .flex_1()
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .child(self.row_edit_input.clone())
                .into_any_element()
        } else {
            let syntax_runs = self.cached_syntax_runs(&resource.path, text, theme);
            render_syntax_and_intraline_code(text, &syntax_runs, spans, emph_bg, theme)
        };

        let (edit_res, edit_initial) = (resource.clone(), text.to_owned());
        let (ctx_res, ctx_rel, ctx_hid, ctx_text) = (
            resource.clone(),
            self.relative_display_path(&resource.path),
            Some(hunk_id.clone()),
            text.to_owned(),
        );
        let ctx_edit_target = editable_new_line.map(|ln| EditTarget::DirectFileLine {
            resource: resource.clone(),
            line_1based: ln,
        });

        let mut line_div = div()
            .id(SharedString::from(format!(
                "dline-{file_idx}-{hunk_idx}-{line_idx}"
            )))
            .flex_shrink_0()
            .w_full()
            .h(sp(CODE_ROW_HEIGHT_PX))
            .overflow_hidden()
            .pr(sp(10.0))
            .bg(if is_editing {
                rgba_color(theme.selection_bg.with_alpha(0.32))
            } else {
                row_bg
            })
            .flex()
            .items_center()
            .font(mono_font())
            .text_size(sp(12.5))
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
                            hunk_id: ctx_hid.clone(),
                            line_1based: note_line_target,
                            text: ctx_text.clone(),
                            edit_target: ctx_edit_target.clone(),
                        },
                    });
                    cx.notify();
                }),
            )
            .child(div().flex_shrink_0().w(px(3.0)).h_full().bg(if is_editing {
                rgba_color(theme.border_focus)
            } else {
                gutter_bar
            }))
            .child(
                div()
                    .id(SharedString::from(format!(
                        "dline-plus-{file_idx}-{hunk_idx}-{line_idx}"
                    )))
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
                                    hunk_id: note_hid.clone(),
                                    line_1based: note_line_target,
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
                    .w(sp(38.0))
                    .pr(sp(6.0))
                    .flex()
                    .justify_end()
                    .text_size(sp(11.5))
                    .text_color(rgba_color(theme.line_number_fg))
                    .child(SharedString::from(old_str)),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .w(sp(38.0))
                    .pr(sp(8.0))
                    .border_r_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .flex()
                    .justify_end()
                    .text_size(sp(11.5))
                    .text_color(rgba_color(theme.line_number_fg))
                    .child(SharedString::from(new_str)),
            )
            .child(
                div()
                    .flex_shrink_0()
                    .w(sp(16.0))
                    .pl(sp(5.0))
                    .text_color(text_fg)
                    .child(prefix),
            )
            .child(code_content);

        if let Some(ln_1) = editable_new_line {
            line_div = line_div.on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, ev: &MouseDownEvent, window, cx| {
                    window.focus(&this.focus_handle);
                    this.context_menu = None;
                    if ev.click_count >= 2 {
                        this.start_row_edit(
                            EditTarget::DirectFileLine {
                                resource: edit_res.clone(),
                                line_1based: ln_1,
                            },
                            edit_initial.clone(),
                            Some(window),
                            cx,
                        );
                    }
                }),
            );
        }
        line_div.into_any_element()
    }
}
