//! Center True Editable ±8-Line Multibuffer & Multi-Diff Review Basket View (Structural Fix #3).
//!
//! Features:
//! - Toolbar with Scope pills (`Working` / `Staged` / `All`), `Refresh Git Diff`, `Save All Modified`
//!   (surfacing per-file `SaveFileOutcome` including external-write conflict warnings), and
//!   `Send Review Basket to AI` (attaches structured Markdown as a removable context chip without auto-sending).
//! - Live editable `MultibufferSession` rows (`FileHeader`, `ExcerptLine` with inline editing directly
//!   updating the shared `DocumentStore`, and `Separator`).
//! - `FileDiff` hunks with green/red `DiffPalette` backgrounds, per-hunk `Reviewed` checkbox toggle,
//!   and inline Review Note composer.

use aexus_contract::{
    CenterViewKind, ContextChip, ContextChipKind, DiffScope, ExcerptSliceRequest, HunkId,
    ResourceId, SaveFileOutcome,
};
use aexus_design::{Radii, Spacing, TypeScale};
use aexus_review::{
    DiffLineKind, FileDiff, MultibufferRow, MultibufferSession, collect_git_diff,
};
use gpui::prelude::*;
use gpui::{
    Context, FocusHandle, Focusable, KeyDownEvent, MouseButton, SharedString, Window, div, px,
};
use uuid::Uuid;

use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{mono_font, rgba_color, ui_font};

pub struct MultibufferView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    scope: DiffScope,
    diffs: Vec<FileDiff>,
    save_outcomes: Vec<SaveFileOutcome>,
    status_banner: Option<String>,
    /// Currently inline-edited multibuffer row index + draft text.
    editing_row: Option<(usize, String)>,
    /// Inline review note composer state: target `(resource, hunk_id, line)` + draft note text.
    note_composer: Option<(ResourceId, Option<HunkId>, usize, String)>,
}

impl Focusable for MultibufferView {
    fn focus_handle(&self, _cx: &gpui::App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl MultibufferView {
    pub fn new(ctx: WorkbenchContext, cx: &mut Context<Self>) -> Self {
        let mut view = Self {
            ctx,
            focus_handle: cx.focus_handle(),
            scope: DiffScope::Working,
            diffs: Vec::new(),
            save_outcomes: Vec::new(),
            status_banner: None,
            editing_row: None,
            note_composer: None,
        };
        view.refresh_git_diff();
        view
    }

    pub fn refresh_git_diff(&mut self) {
        let Some(ws) = self.ctx.current_workspace() else {
            self.diffs.clear();
            self.status_banner = Some("No active local workspace for git diff.".to_owned());
            return;
        };
        if !ws.root.is_local() {
            self.diffs.clear();
            self.status_banner = Some("Remote git diff runs via SSH host probe.".to_owned());
            return;
        }
        match collect_git_diff(&ws.root.path, self.scope) {
            Ok(diffs) => {
                // Build ±8-line MultibufferSession from all diff hunks across files
                let mut requests = Vec::new();
                for fd in &diffs {
                    for hunk in &fd.hunks {
                        let start_0 = hunk.new_start.saturating_sub(1);
                        let end_0 = start_0.saturating_add(hunk.new_lines.saturating_sub(1));
                        requests.push(ExcerptSliceRequest::new(
                            fd.resource.clone(),
                            start_0,
                            end_0,
                        ));
                    }
                }
                if !requests.is_empty()
                    && let Ok(session) =
                        MultibufferSession::open((*self.ctx.docs).clone(), &requests)
                    && let Ok(mut mb) = self.ctx.multibuffer.write()
                {
                    *mb = Some(session);
                }
                let file_count = diffs.len();
                let hunk_count: usize = diffs.iter().map(|d| d.hunks.len()).sum();
                self.diffs = diffs;
                self.status_banner = Some(format!(
                    "Loaded {file_count} changed files · {hunk_count} hunks ({:?})",
                    self.scope
                ));
            }
            Err(err) => {
                self.diffs.clear();
                self.status_banner = Some(format!("Git diff unavailable: {err}"));
            }
        }
    }

    fn save_all_modified(&mut self, cx: &mut Context<Self>) {
        let mut outcomes = Vec::new();
        if let Ok(mut mb) = self.ctx.multibuffer.write()
            && let Some(session) = mb.as_mut()
        {
            outcomes = session.save_all();
        }
        if outcomes.is_empty() {
            outcomes = self.ctx.docs.save_all();
        }
        let ok_count = outcomes.iter().filter(|o| o.ok).count();
        let err_count = outcomes.iter().filter(|o| !o.ok).count();
        self.save_outcomes = outcomes;
        self.status_banner = Some(if err_count > 0 {
            format!("Saved {ok_count} file(s); {err_count} conflict/error(s) — check outcomes below!")
        } else {
            format!("Saved {ok_count} modified file(s).")
        });
        self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
        self.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
        cx.notify();
    }

    fn send_basket_to_ai(&mut self, cx: &mut Context<Self>) {
        let md = {
            let Ok(basket) = self.ctx.review_basket.read() else {
                return;
            };
            basket.export_markdown(Some(&self.diffs))
        };
        let note_count = self
            .ctx
            .review_basket
            .read()
            .map(|b| b.list_notes().len())
            .unwrap_or(0);
        let reviewed_count = self
            .ctx
            .review_basket
            .read()
            .map(|b| b.reviewed_count())
            .unwrap_or(0);
        let chip = ContextChip {
            id: format!("review-basket-{}", Uuid::new_v4()),
            label: format!("Review Basket ({note_count} notes, {reviewed_count} reviewed)"),
            kind: ContextChipKind::DiffReviewBasket,
            payload: md,
        };
        self.ctx.attach_chip_to_active_session(chip);
        self.status_banner =
            Some("Attached Review Basket Markdown chip to active AI session (not auto-sent).".to_owned());
        cx.notify();
    }

    fn commit_row_edit(&mut self, cx: &mut Context<Self>) {
        let Some((row_idx, draft)) = self.editing_row.take() else {
            return;
        };
        if let Ok(mut mb) = self.ctx.multibuffer.write()
            && let Some(session) = mb.as_mut()
        {
            if let Err(err) = session.replace_row_text(row_idx, &draft) {
                self.status_banner = Some(format!("Row edit error: {err}"));
            } else {
                self.status_banner = Some(format!("Updated multibuffer row #{row_idx}"));
            }
        }
        self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
        self.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
        cx.notify();
    }

    fn commit_note(&mut self, cx: &mut Context<Self>) {
        let Some((resource, hunk_id, line, body)) = self.note_composer.take() else {
            return;
        };
        if body.trim().is_empty() {
            cx.notify();
            return;
        }
        if let Ok(mut basket) = self.ctx.review_basket.write() {
            let note = basket.add_note(resource, hunk_id, line, body.trim());
            let _ = self.ctx.store.upsert_review_note(&note);
        }
        self.status_banner = Some("Added review note to basket.".to_owned());
        self.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
        cx.notify();
    }

    fn handle_key_down(
        &mut self,
        ev: &KeyDownEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let key = ev.keystroke.key.as_str();
        if self.editing_row.is_some() {
            match key {
                "enter" => self.commit_row_edit(cx),
                "escape" => {
                    self.editing_row = None;
                    cx.notify();
                }
                "backspace" => {
                    if let Some((_, ref mut draft)) = self.editing_row {
                        draft.pop();
                        cx.notify();
                    }
                }
                _ => {
                    if !ev.keystroke.modifiers.platform
                        && !ev.keystroke.modifiers.control
                        && let Some(ch) = &ev.keystroke.key_char
                        && !ch.chars().any(char::is_control)
                        && let Some((_, ref mut draft)) = self.editing_row
                    {
                        draft.push_str(ch);
                        cx.notify();
                    }
                }
            }
            return;
        }

        if self.note_composer.is_some() {
            match key {
                "enter" => self.commit_note(cx),
                "escape" => {
                    self.note_composer = None;
                    cx.notify();
                }
                "backspace" => {
                    if let Some((_, _, _, ref mut body)) = self.note_composer {
                        body.pop();
                        cx.notify();
                    }
                }
                _ => {
                    if !ev.keystroke.modifiers.platform
                        && !ev.keystroke.modifiers.control
                        && let Some(ch) = &ev.keystroke.key_char
                        && !ch.chars().any(char::is_control)
                        && let Some((_, _, _, ref mut body)) = self.note_composer
                    {
                        body.push_str(ch);
                        cx.notify();
                    }
                }
            }
        }
    }
}

impl Render for MultibufferView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let (reviewed_count, notes_snapshot) = self
            .ctx
            .review_basket
            .read()
            .map(|b| (b.reviewed_count(), b.list_notes().to_vec()))
            .unwrap_or((0, Vec::new()));

        let mb_rows: Vec<MultibufferRow> = self
            .ctx
            .multibuffer
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.rows().to_vec()))
            .unwrap_or_default();

        // Top Toolbar
        let toolbar = div()
            .w_full()
            .px(px(12.0))
            .py(px(7.0))
            .bg(rgba_color(theme.surface_1))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .items_center()
            .justify_between()
            .gap(px(8.0))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(
                        div()
                            .id("mb-back-editor")
                            .cursor_pointer()
                            .px(px(7.0))
                            .py(px(3.0))
                            .rounded(px(Radii::SM))
                            .bg(rgba_color(theme.surface_sunken))
                            .text_size(px(TypeScale::TEXT_XS))
                            .text_color(rgba_color(theme.text_secondary))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _window, cx| {
                                    this.ctx.set_center_view(CenterViewKind::Editor);
                                    cx.notify();
                                }),
                            )
                            .child("← Editor"),
                    )
                    .child(self.scope_pill("scope-working", "Working", DiffScope::Working, cx))
                    .child(self.scope_pill("scope-staged", "Staged", DiffScope::Staged, cx))
                    .child(self.scope_pill("scope-all", "All", DiffScope::All, cx))
                    .child(
                        div()
                            .id("mb-refresh-diff")
                            .cursor_pointer()
                            .px(px(8.0))
                            .py(px(3.0))
                            .rounded(px(Radii::SM))
                            .bg(rgba_color(theme.surface_2))
                            .border_1()
                            .border_color(rgba_color(theme.border_hairline))
                            .text_size(px(TypeScale::TEXT_XS))
                            .text_color(rgba_color(theme.text_primary))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _window, cx| {
                                    this.refresh_git_diff();
                                    cx.notify();
                                }),
                            )
                            .child("Refresh Git Diff"),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.0))
                    .child(
                        div()
                            .id("mb-save-all")
                            .cursor_pointer()
                            .px(px(9.0))
                            .py(px(3.0))
                            .rounded(px(Radii::SM))
                            .bg(rgba_color(theme.accent_primary_button))
                            .text_size(px(TypeScale::TEXT_XS))
                            .font_weight(gpui::FontWeight::MEDIUM)
                            .text_color(gpui::rgb(0xFFFFFF))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _window, cx| {
                                    this.save_all_modified(cx);
                                }),
                            )
                            .child("Save All Modified"),
                    )
                    .child(
                        div()
                            .id("mb-send-basket")
                            .cursor_pointer()
                            .px(px(9.0))
                            .py(px(3.0))
                            .rounded(px(Radii::SM))
                            .bg(rgba_color(theme.cloud_pill_bg))
                            .border_1()
                            .border_color(rgba_color(theme.cloud_pill_border))
                            .text_size(px(TypeScale::TEXT_XS))
                            .text_color(rgba_color(theme.cloud_pill_fg))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _window, cx| {
                                    this.send_basket_to_ai(cx);
                                }),
                            )
                            .child(SharedString::from(format!(
                                "Send Review Basket ({} notes · {} ✓)",
                                notes_snapshot.len(),
                                reviewed_count
                            ))),
                    ),
            );

        let mut scroll = div()
            .id("multibuffer-scroll")
            .flex_1()
            .overflow_y_scroll()
            .p(px(Spacing::LG))
            .flex()
            .flex_col()
            .gap(px(Spacing::LG));

        // Status banner & per-file SaveFileOutcome alerts
        if let Some(banner) = &self.status_banner {
            scroll = scroll.child(
                div()
                    .px(px(10.0))
                    .py(px(6.0))
                    .rounded(px(Radii::MD))
                    .bg(rgba_color(theme.surface_1))
                    .border_1()
                    .border_color(rgba_color(theme.border_hairline))
                    .text_size(px(TypeScale::TEXT_XS))
                    .text_color(rgba_color(theme.text_secondary))
                    .child(SharedString::from(banner.clone())),
            );
        }

        for (i, outcome) in self.save_outcomes.iter().enumerate() {
            if !outcome.ok {
                scroll = scroll.child(
                    div()
                        .id(SharedString::from(format!("save-err-{i}")))
                        .px(px(10.0))
                        .py(px(6.0))
                        .rounded(px(Radii::MD))
                        .bg(rgba_color(theme.diff.deleted_bg))
                        .border_1()
                        .border_color(rgba_color(theme.danger))
                        .text_size(px(TypeScale::TEXT_XS))
                        .text_color(rgba_color(theme.diff.deleted_fg))
                        .child(SharedString::from(format!(
                            "Conflict/Error saving {}: {}",
                            outcome.resource.path,
                            outcome.error.as_deref().unwrap_or("unknown error")
                        ))),
                );
            }
        }

        // Inline Review Note composer if open
        if let Some((ref res, _, line, ref body)) = self.note_composer {
            scroll = scroll.child(
                div()
                    .p(px(Spacing::MD))
                    .rounded(px(Radii::MD))
                    .bg(rgba_color(theme.surface_2))
                    .border_1()
                    .border_color(rgba_color(theme.accent))
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .text_size(px(TypeScale::TEXT_XS))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.accent))
                            .child(SharedString::from(format!(
                                "New Review Note @ {}:{} (Enter to save, Esc to cancel)",
                                res.path, line
                            ))),
                    )
                    .child(
                        div()
                            .px(px(8.0))
                            .py(px(5.0))
                            .rounded(px(Radii::SM))
                            .bg(rgba_color(theme.input_bg))
                            .border_1()
                            .border_color(rgba_color(theme.input_border))
                            .text_size(px(TypeScale::TEXT_SM))
                            .text_color(rgba_color(theme.text_strong))
                            .child(SharedString::from(if body.is_empty() {
                                "Type your review note...".to_owned()
                            } else {
                                body.clone()
                            })),
                    ),
            );
        }

        // Section 1: Editable ±8-Line Multibuffer Slices
        if !mb_rows.is_empty() {
            let mut mb_card = div()
                .rounded(px(Radii::LG))
                .bg(rgba_color(theme.surface_1))
                .border_1()
                .border_color(rgba_color(theme.border_hairline))
                .flex()
                .flex_col()
                .child(
                    div()
                        .px(px(10.0))
                        .py(px(6.0))
                        .border_b_1()
                        .border_color(rgba_color(theme.border_subtle))
                        .text_size(px(TypeScale::TEXT_XS))
                        .font_weight(gpui::FontWeight::SEMIBOLD)
                        .text_color(rgba_color(theme.text_strong))
                        .child("EDITABLE ±8-LINE MULTIBUFFER SLICES (click any line to edit inline)"),
                );

            for (row_idx, row) in mb_rows.iter().enumerate() {
                match row {
                    MultibufferRow::FileHeader {
                        resource,
                        dirty,
                        revision,
                        excerpt_count,
                        ..
                    } => {
                        mb_card = mb_card.child(
                            div()
                                .px(px(10.0))
                                .py(px(5.0))
                                .bg(rgba_color(theme.surface_2))
                                .border_b_1()
                                .border_color(rgba_color(theme.border_subtle))
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .text_size(px(TypeScale::TEXT_XS))
                                        .font_weight(gpui::FontWeight::SEMIBOLD)
                                        .text_color(rgba_color(theme.text_strong))
                                        .child(SharedString::from(format!(
                                            "{}{}",
                                            resource.path,
                                            if *dirty { " ●" } else { "" }
                                        ))),
                                )
                                .child(
                                    div()
                                        .text_size(px(TypeScale::TEXT_2XS))
                                        .text_color(rgba_color(theme.text_muted))
                                        .child(SharedString::from(format!(
                                            "{excerpt_count} slice(s) · rev {revision}"
                                        ))),
                                ),
                        );
                    }
                    MultibufferRow::ExcerptLine { doc_line, text, .. } => {
                        let is_editing = self
                            .editing_row
                            .as_ref()
                            .is_some_and(|(idx, _)| *idx == row_idx);
                        let display_text = if is_editing {
                            self.editing_row
                                .as_ref()
                                .map(|(_, d)| d.clone())
                                .unwrap_or_default()
                        } else {
                            text.clone()
                        };
                        let initial_text = text.clone();
                        mb_card = mb_card.child(
                            div()
                                .id(SharedString::from(format!("mb-row-{row_idx}")))
                                .cursor_pointer()
                                .px(px(8.0))
                                .py(px(2.0))
                                .bg(if is_editing {
                                    rgba_color(theme.selection_bg)
                                } else {
                                    rgba_color(theme.editor_bg)
                                })
                                .hover(|s| s.bg(rgba_color(theme.hover_bg)))
                                .flex()
                                .items_center()
                                .gap(px(10.0))
                                .on_mouse_down(
                                    MouseButton::Left,
                                    cx.listener(move |this, _ev, window, cx| {
                                        window.focus(&this.focus_handle);
                                        this.editing_row = Some((row_idx, initial_text.clone()));
                                        cx.notify();
                                    }),
                                )
                                .child(
                                    div()
                                        .w(px(40.0))
                                        .font(mono_font())
                                        .text_size(px(TypeScale::TEXT_XS))
                                        .text_color(rgba_color(theme.line_number))
                                        .child(SharedString::from(format!("{:>4}", doc_line + 1))),
                                )
                                .child(
                                    div()
                                        .flex_1()
                                        .font(mono_font())
                                        .text_size(px(TypeScale::TEXT_XS))
                                        .text_color(rgba_color(theme.text_primary))
                                        .child(SharedString::from(display_text)),
                                ),
                        );
                    }
                    MultibufferRow::Separator { skipped_lines, .. } => {
                        mb_card = mb_card.child(
                            div()
                                .px(px(10.0))
                                .py(px(3.0))
                                .bg(rgba_color(theme.surface_sunken))
                                .text_size(px(TypeScale::TEXT_2XS))
                                .text_color(rgba_color(theme.text_muted))
                                .child(SharedString::from(format!(
                                    "··· {skipped_lines} hidden line(s) ···"
                                ))),
                        );
                    }
                }
            }

            scroll = scroll.child(mb_card);
        }

        // Section 2: Multi-Diff Hunks with Reviewed Toggle & Note Button
        if self.diffs.is_empty() {
            scroll = scroll.child(
                div()
                    .p(px(Spacing::XL))
                    .rounded(px(Radii::LG))
                    .bg(rgba_color(theme.surface_1))
                    .border_1()
                    .border_color(rgba_color(theme.border_hairline))
                    .text_size(px(TypeScale::TEXT_SM))
                    .text_color(rgba_color(theme.text_muted))
                    .child("Working tree clean — no diff hunks to review."),
            );
        } else {
            for (file_idx, fd) in self.diffs.iter().enumerate() {
                let mut file_card = div()
                    .rounded(px(Radii::LG))
                    .bg(rgba_color(theme.surface_1))
                    .border_1()
                    .border_color(rgba_color(theme.border_hairline))
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .px(px(10.0))
                            .py(px(6.0))
                            .bg(rgba_color(theme.surface_2))
                            .border_b_1()
                            .border_color(rgba_color(theme.border_subtle))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(TypeScale::TEXT_XS))
                                    .font_weight(gpui::FontWeight::SEMIBOLD)
                                    .text_color(rgba_color(theme.text_strong))
                                    .child(SharedString::from(fd.resource.path.clone())),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.0))
                                    .text_size(px(TypeScale::TEXT_2XS))
                                    .child(
                                        div()
                                            .text_color(rgba_color(theme.diff.added_fg))
                                            .child(SharedString::from(format!("+{}", fd.additions))),
                                    )
                                    .child(
                                        div()
                                            .text_color(rgba_color(theme.diff.deleted_fg))
                                            .child(SharedString::from(format!("-{}", fd.deletions))),
                                    ),
                            ),
                    );

                for (hunk_idx, hunk) in fd.hunks.iter().enumerate() {
                    let is_reviewed = self
                        .ctx
                        .review_basket
                        .read()
                        .map(|b| b.is_reviewed(&hunk.hunk_id))
                        .unwrap_or(false);
                    let hunk_id_toggle = hunk.hunk_id.clone();
                    let hunk_res_toggle = fd.resource.clone();
                    let note_res = fd.resource.clone();
                    let note_hunk = Some(hunk.hunk_id.clone());
                    let note_line = hunk.new_start;

                    file_card = file_card.child(
                        div()
                            .px(px(10.0))
                            .py(px(4.0))
                            .bg(rgba_color(theme.diff.hunk_header_bg))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .font(mono_font())
                                    .text_size(px(TypeScale::TEXT_2XS))
                                    .text_color(rgba_color(theme.diff.hunk_header_fg))
                                    .child(SharedString::from(hunk.header.clone())),
                            )
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(6.0))
                                    .child(
                                        div()
                                            .id(SharedString::from(format!(
                                                "hunk-reviewed-{file_idx}-{hunk_idx}"
                                            )))
                                            .cursor_pointer()
                                            .px(px(7.0))
                                            .py(px(2.0))
                                            .rounded(px(Radii::SM))
                                            .bg(if is_reviewed {
                                                rgba_color(theme.diff.added_bg)
                                            } else {
                                                rgba_color(theme.surface_sunken)
                                            })
                                            .border_1()
                                            .border_color(if is_reviewed {
                                                rgba_color(theme.success)
                                            } else {
                                                rgba_color(theme.border_hairline)
                                            })
                                            .text_size(px(TypeScale::TEXT_2XS))
                                            .text_color(if is_reviewed {
                                                rgba_color(theme.success)
                                            } else {
                                                rgba_color(theme.text_muted)
                                            })
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(move |this, _ev, _window, cx| {
                                                    if let Ok(mut basket) =
                                                        this.ctx.review_basket.write()
                                                    {
                                                        let rev = basket
                                                            .toggle_reviewed(hunk_id_toggle.clone());
                                                        let _ = this.ctx.store.set_review_hunk(
                                                            &hunk_res_toggle,
                                                            &hunk_id_toggle,
                                                            rev,
                                                        );
                                                    }
                                                    this.ctx
                                                        .notify_ui(UiRefreshEvent::ReviewChanged);
                                                    cx.notify();
                                                }),
                                            )
                                            .child(if is_reviewed {
                                                "✓ Reviewed"
                                            } else {
                                                "☐ Review"
                                            }),
                                    )
                                    .child(
                                        div()
                                            .id(SharedString::from(format!(
                                                "hunk-note-{file_idx}-{hunk_idx}"
                                            )))
                                            .cursor_pointer()
                                            .px(px(7.0))
                                            .py(px(2.0))
                                            .rounded(px(Radii::SM))
                                            .bg(rgba_color(theme.surface_2))
                                            .text_size(px(TypeScale::TEXT_2XS))
                                            .text_color(rgba_color(theme.accent))
                                            .on_mouse_down(
                                                MouseButton::Left,
                                                cx.listener(move |this, _ev, window, cx| {
                                                    window.focus(&this.focus_handle);
                                                    this.note_composer = Some((
                                                        note_res.clone(),
                                                        note_hunk.clone(),
                                                        note_line,
                                                        String::new(),
                                                    ));
                                                    cx.notify();
                                                }),
                                            )
                                            .child("+ Note"),
                                    ),
                            ),
                    );

                    for line in &hunk.lines {
                        let (bg, fg, prefix) = match line.kind {
                            DiffLineKind::Added => (
                                rgba_color(theme.diff.added_bg),
                                rgba_color(theme.diff.added_fg),
                                "+",
                            ),
                            DiffLineKind::Removed => (
                                rgba_color(theme.diff.deleted_bg),
                                rgba_color(theme.diff.deleted_fg),
                                "-",
                            ),
                            DiffLineKind::Context => (
                                rgba_color(theme.editor_bg),
                                rgba_color(theme.text_primary),
                                " ",
                            ),
                        };
                        let ln_display = line
                            .new_line
                            .or(line.old_line)
                            .map(|n| format!("{n:>4}"))
                            .unwrap_or_else(|| "    ".to_owned());
                        file_card = file_card.child(
                            div()
                                .px(px(8.0))
                                .py(px(1.0))
                                .bg(bg)
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .font(mono_font())
                                .text_size(px(TypeScale::TEXT_XS))
                                .child(
                                    div()
                                        .w(px(36.0))
                                        .text_color(rgba_color(theme.line_number))
                                        .child(SharedString::from(ln_display)),
                                )
                                .child(div().text_color(fg).child(prefix))
                                .child(
                                    div()
                                        .flex_1()
                                        .text_color(fg)
                                        .child(SharedString::from(line.text.clone())),
                                ),
                        );
                    }
                }

                scroll = scroll.child(file_card);
            }
        }

        div()
            .id("aexus-multibuffer-view")
            .track_focus(&self.focus_handle)
            .on_key_down(cx.listener(Self::handle_key_down))
            .font(ui_font())
            .size_full()
            .flex()
            .flex_col()
            .bg(rgba_color(theme.studio_canvas_bg))
            .child(toolbar)
            .child(scroll)
    }
}

impl MultibufferView {
    fn scope_pill(
        &self,
        id: &'static str,
        label: &'static str,
        scope: DiffScope,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let theme = self.ctx.theme();
        let active = self.scope == scope;
        div()
            .id(id)
            .cursor_pointer()
            .px(px(8.0))
            .py(px(3.0))
            .rounded(px(Radii::PILL))
            .bg(if active {
                rgba_color(theme.surface_2)
            } else {
                rgba_color(theme.surface_sunken)
            })
            .border_1()
            .border_color(if active {
                rgba_color(theme.accent)
            } else {
                rgba_color(theme.border_hairline)
            })
            .text_size(px(TypeScale::TEXT_XS))
            .text_color(if active {
                rgba_color(theme.text_strong)
            } else {
                rgba_color(theme.text_muted)
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, _ev, _window, cx| {
                    this.scope = scope;
                    this.refresh_git_diff();
                    cx.notify();
                }),
            )
            .child(label)
    }
}
