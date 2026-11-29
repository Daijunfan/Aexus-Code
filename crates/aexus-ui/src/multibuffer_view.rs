//! Center Full-Bleed VS Code Multi-Diff & Editable ±8-Line Multibuffer View (Structural Fix #3).
//!
//! Features:
//! - Compact 32px flat VS Code toolbar on `#181818`/`#F8F8F8` with flat scope tabs (`Working` /
//!   `Staged` / `All` with `#0078D4` bottom underline) and subtle monochrome SVG Codicon actions
//!   (`Refresh`, `Save All`, `Review Basket`).
//! - Full-bleed sticky-style 26px file header bars (`chevron-down` + `file-code` + relative path +
//!   modified indicator) over full-bleed ±8-line editable excerpt rows and diff hunk lines
//!   (`DiffPalette`), zero rounded cards and zero ASCII/Unicode fake icons.
//! - Preserves 100% of Structural Fix #3 functionality: shared `DocumentStore` inline edits,
//!   `SaveFileOutcome` conflict warning banners, and Review Basket hunk marking & review notes.

use std::collections::HashSet;
use std::path::Path;

use aexus_contract::{
    ContextChip, ContextChipKind, DiffScope, ExcerptSliceRequest, HunkId, ResourceId,
    SaveFileOutcome,
};
use aexus_design::{Radii, TypeScale};
use aexus_review::{
    DiffLineKind, FileDiff, MultibufferRow, MultibufferSession, collect_git_diff,
};
use gpui::prelude::*;
use gpui::{
    Context, FocusHandle, Focusable, KeyDownEvent, MouseButton, ScrollHandle, SharedString, Window,
    div, point, px,
};
use uuid::Uuid;

use crate::assets::{codicon, icon};
use crate::context::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{hsla_color, mono_font, rgba_color, ui_font};

const DIFF_TOOLBAR_HEIGHT_PX: f32 = 32.0;
const FILE_HEADER_HEIGHT_PX: f32 = 26.0;
const KEYBOARD_SCROLL_STEP_PX: f32 = 60.0;
const KEYBOARD_PAGE_STEP_PX: f32 = 320.0;

pub struct MultibufferView {
    ctx: WorkbenchContext,
    focus_handle: FocusHandle,
    scroll_handle: ScrollHandle,
    scope: DiffScope,
    diffs: Vec<FileDiff>,
    collapsed_files: HashSet<String>,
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
            scroll_handle: ScrollHandle::new(),
            scope: DiffScope::Working,
            diffs: Vec::new(),
            collapsed_files: HashSet::new(),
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
                    "{file_count} changed file(s) · {hunk_count} hunk(s) ({:?})",
                    self.scope
                ));
            }
            Err(err) => {
                self.diffs.clear();
                self.status_banner = Some(format!("Git diff unavailable: {err}"));
            }
        }
    }

    fn relative_display_path(&self, full_path: &str) -> String {
        if let Some(ws) = self.ctx.current_workspace() {
            let root = ws.root.path.trim_end_matches('/');
            if let Some(stripped) = full_path.strip_prefix(root) {
                let rel = stripped.trim_start_matches('/');
                if !rel.is_empty() {
                    return rel.to_owned();
                }
            }
        }
        full_path.to_owned()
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
            format!("Saved {ok_count} file(s); {err_count} conflict/error(s) — check outcomes below.")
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
        self.status_banner = Some(
            "Attached Review Basket Markdown chip to active AI session (not auto-sent).".to_owned(),
        );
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

    fn scroll_by_y(&self, delta_y: f32) {
        let cur = self.scroll_handle.offset();
        let max = self.scroll_handle.max_offset();
        let cur_y: f32 = cur.y.into();
        let max_y: f32 = max.height.into();
        let next_y = (cur_y - delta_y).clamp(-max_y.max(0.0), 0.0);
        self.scroll_handle.set_offset(point(cur.x, px(next_y)));
    }

    fn handle_key_down(
        &mut self,
        ev: &KeyDownEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mods = &ev.keystroke.modifiers;
        let cmd = mods.platform || mods.control;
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
                    if !cmd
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
                    if !cmd
                        && let Some(ch) = &ev.keystroke.key_char
                        && !ch.chars().any(char::is_control)
                        && let Some((_, _, _, ref mut body)) = self.note_composer
                    {
                        body.push_str(ch);
                        cx.notify();
                    }
                }
            }
            return;
        }

        if cmd {
            if key == "s" {
                self.save_all_modified(cx);
            }
            return;
        }

        match key {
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
                self.scroll_handle
                    .set_offset(point(cur.x, px(-max_y.max(0.0))));
                cx.notify();
            }
            "r" => {
                self.refresh_git_diff();
                cx.notify();
            }
            _ => {}
        }
    }

    fn scope_tab(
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
            .h_full()
            .px(px(10.0))
            .flex()
            .items_center()
            .border_b_2()
            .border_color(if active {
                rgba_color(theme.tab_active_top_border)
            } else {
                rgba_color(theme.window_bg)
            })
            .hover(|s| s.text_color(rgba_color(theme.text_strong)))
            .text_size(px(TypeScale::TEXT_XS))
            .font_weight(if active {
                gpui::FontWeight::MEDIUM
            } else {
                gpui::FontWeight::NORMAL
            })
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

impl Render for MultibufferView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = self.ctx.theme();
        let (reviewed_count, notes_count) = self
            .ctx
            .review_basket
            .read()
            .map(|b| (b.reviewed_count(), b.list_notes().len()))
            .unwrap_or((0, 0));

        let mb_rows: Vec<MultibufferRow> = self
            .ctx
            .multibuffer
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.rows().to_vec()))
            .unwrap_or_default();

        // Compact 32px flat VS Code toolbar on #181818 / #F8F8F8
        let toolbar = div()
            .id("multibuffer-toolbar")
            .w_full()
            .h(px(DIFF_TOOLBAR_HEIGHT_PX))
            .px(px(8.0))
            .bg(rgba_color(theme.window_bg))
            .border_b_1()
            .border_color(rgba_color(theme.border_subtle))
            .flex()
            .items_center()
            .justify_between()
            .child(
                div()
                    .h_full()
                    .flex()
                    .items_center()
                    .gap(px(2.0))
                    .child(self.scope_tab("scope-working", "Working", DiffScope::Working, cx))
                    .child(self.scope_tab("scope-staged", "Staged", DiffScope::Staged, cx))
                    .child(self.scope_tab("scope-all", "All", DiffScope::All, cx)),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .child(
                        div()
                            .id("mb-refresh-diff")
                            .cursor_pointer()
                            .h(px(24.0))
                            .px(px(7.0))
                            .rounded(px(Radii::SM))
                            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                            .flex()
                            .items_center()
                            .gap(px(5.0))
                            .text_size(px(11.0))
                            .text_color(rgba_color(theme.text_secondary))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _window, cx| {
                                    this.refresh_git_diff();
                                    cx.notify();
                                }),
                            )
                            .child(codicon(
                                icon::REFRESH,
                                14.0,
                                hsla_color(theme.text_secondary),
                            ))
                            .child("Refresh"),
                    )
                    .child(
                        div()
                            .id("mb-save-all")
                            .cursor_pointer()
                            .h(px(24.0))
                            .px(px(7.0))
                            .rounded(px(Radii::SM))
                            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                            .flex()
                            .items_center()
                            .gap(px(5.0))
                            .text_size(px(11.0))
                            .text_color(rgba_color(theme.text_secondary))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _window, cx| {
                                    this.save_all_modified(cx);
                                }),
                            )
                            .child(codicon(
                                icon::CHECK,
                                14.0,
                                hsla_color(theme.text_secondary),
                            ))
                            .child("Save All"),
                    )
                    .child(
                        div()
                            .id("mb-send-basket")
                            .cursor_pointer()
                            .h(px(24.0))
                            .px(px(7.0))
                            .rounded(px(Radii::SM))
                            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                            .flex()
                            .items_center()
                            .gap(px(5.0))
                            .text_size(px(11.0))
                            .text_color(rgba_color(theme.text_secondary))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|this, _ev, _window, cx| {
                                    this.send_basket_to_ai(cx);
                                }),
                            )
                            .child(codicon(
                                icon::SEND,
                                14.0,
                                hsla_color(theme.text_secondary),
                            ))
                            .child(SharedString::from(format!(
                                "Attach Basket ({notes_count} notes · {reviewed_count} reviewed)"
                            ))),
                    ),
            );

        // Full-bleed flat scroll container on editor_bg (#1F1F1F / #FFFFFF)
        let mut scroll = div()
            .id("multibuffer-scroll")
            .flex_1()
            .overflow_y_scroll()
            .track_scroll(&self.scroll_handle)
            .bg(rgba_color(theme.editor_bg))
            .flex()
            .flex_col()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, window, _cx| {
                    window.focus(&this.focus_handle);
                }),
            );

        // Compact flat status strip
        if let Some(banner) = &self.status_banner {
            scroll = scroll.child(
                div()
                    .w_full()
                    .px(px(12.0))
                    .py(px(4.0))
                    .bg(rgba_color(theme.window_bg))
                    .border_b_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .text_size(px(11.0))
                    .text_color(rgba_color(theme.text_muted))
                    .child(SharedString::from(banner.clone())),
            );
        }

        // Per-file SaveFileOutcome conflict/error warnings
        for (i, outcome) in self.save_outcomes.iter().enumerate() {
            if !outcome.ok {
                scroll = scroll.child(
                    div()
                        .id(SharedString::from(format!("save-err-{i}")))
                        .w_full()
                        .px(px(12.0))
                        .py(px(5.0))
                        .bg(rgba_color(theme.diff.deleted_bg))
                        .border_b_1()
                        .border_color(rgba_color(theme.danger))
                        .text_size(px(TypeScale::TEXT_XS))
                        .text_color(rgba_color(theme.diff.deleted_fg))
                        .child(SharedString::from(format!(
                            "Conflict/Error saving {}: {}",
                            self.relative_display_path(&outcome.resource.path),
                            outcome.error.as_deref().unwrap_or("unknown error")
                        ))),
                );
            }
        }

        // Inline Review Note composer if open
        if let Some((ref res, _, line, ref body)) = self.note_composer {
            let rel_path = self.relative_display_path(&res.path);
            scroll = scroll.child(
                div()
                    .w_full()
                    .px(px(12.0))
                    .py(px(8.0))
                    .bg(rgba_color(theme.window_bg))
                    .border_l_2()
                    .border_b_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .flex()
                    .flex_col()
                    .gap(px(6.0))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.0))
                            .text_size(px(11.0))
                            .font_weight(gpui::FontWeight::SEMIBOLD)
                            .text_color(rgba_color(theme.text_primary))
                            .child(codicon(icon::EDIT, 13.0, hsla_color(theme.accent)))
                            .child(SharedString::from(format!(
                                "Review Note @ {rel_path}:{line} (Enter to save, Esc to cancel)"
                            ))),
                    )
                    .child(
                        div()
                            .px(px(8.0))
                            .py(px(5.0))
                            .rounded(px(2.0))
                            .bg(rgba_color(theme.input_bg))
                            .border_1()
                            .border_color(rgba_color(theme.input_border))
                            .text_size(px(TypeScale::TEXT_XS))
                            .text_color(if body.is_empty() {
                                rgba_color(theme.input_placeholder)
                            } else {
                                rgba_color(theme.text_strong)
                            })
                            .child(SharedString::from(if body.is_empty() {
                                "Type your review note...".to_owned()
                            } else {
                                body.clone()
                            })),
                    ),
            );
        }

        // Section 1: Full-Bleed Editable ±8-Line Multibuffer Slices
        if !mb_rows.is_empty() {
            scroll = scroll.child(
                div()
                    .w_full()
                    .h(px(22.0))
                    .px(px(12.0))
                    .bg(rgba_color(theme.window_bg))
                    .border_b_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .flex()
                    .items_center()
                    .text_size(px(11.0))
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .text_color(rgba_color(theme.text_muted))
                    .child("EDITABLE ±8-LINE EXCERPTS (CLICK ANY LINE TO EDIT INLINE)"),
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
                        let rel_path = self.relative_display_path(&resource.path);
                        scroll = scroll.child(
                            div()
                                .w_full()
                                .h(px(FILE_HEADER_HEIGHT_PX))
                                .px(px(10.0))
                                .bg(rgba_color(theme.window_bg))
                                .border_b_1()
                                .border_color(rgba_color(theme.border_subtle))
                                .flex()
                                .items_center()
                                .justify_between()
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap(px(6.0))
                                        .child(codicon(
                                            icon::CHEVRON_DOWN,
                                            14.0,
                                            hsla_color(theme.text_muted),
                                        ))
                                        .child(codicon(
                                            icon::FILE_CODE,
                                            14.0,
                                            hsla_color(theme.text_muted),
                                        ))
                                        .child(
                                            div()
                                                .text_size(px(TypeScale::TEXT_XS))
                                                .font_weight(gpui::FontWeight::SEMIBOLD)
                                                .text_color(rgba_color(theme.text_strong))
                                                .child(SharedString::from(rel_path)),
                                        )
                                        .when(*dirty, |el| {
                                            el.child(
                                                div()
                                                    .w(px(7.0))
                                                    .h(px(7.0))
                                                    .rounded(px(Radii::PILL))
                                                    .bg(rgba_color(theme.accent)),
                                            )
                                        }),
                                )
                                .child(
                                    div()
                                        .text_size(px(11.0))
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
                        scroll = scroll.child(
                            div()
                                .id(SharedString::from(format!("mb-row-{row_idx}")))
                                .cursor_pointer()
                                .w_full()
                                .min_h(px(20.0))
                                .px(px(8.0))
                                .bg(if is_editing {
                                    rgba_color(theme.selection_bg)
                                } else {
                                    rgba_color(theme.editor_bg)
                                })
                                .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                                .flex()
                                .items_center()
                                .gap(px(12.0))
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
                                        .w(px(44.0))
                                        .flex()
                                        .justify_end()
                                        .font(mono_font())
                                        .text_size(px(13.0))
                                        .text_color(rgba_color(theme.line_number_fg))
                                        .child(SharedString::from(format!("{}", doc_line + 1))),
                                )
                                .child(
                                    div()
                                        .flex_1()
                                        .font(mono_font())
                                        .text_size(px(13.0))
                                        .text_color(rgba_color(theme.text_primary))
                                        .child(SharedString::from(display_text)),
                                ),
                        );
                    }
                    MultibufferRow::Separator { skipped_lines, .. } => {
                        scroll = scroll.child(
                            div()
                                .w_full()
                                .h(px(20.0))
                                .px(px(12.0))
                                .bg(rgba_color(theme.window_bg))
                                .border_y_1()
                                .border_color(rgba_color(theme.border_subtle))
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .text_size(px(11.0))
                                .text_color(rgba_color(theme.text_muted))
                                .child(codicon(
                                    icon::ELLIPSIS,
                                    12.0,
                                    hsla_color(theme.text_muted),
                                ))
                                .child(SharedString::from(format!(
                                    "{skipped_lines} hidden line(s)"
                                ))),
                        );
                    }
                }
            }
        }

        // Section 2: Full-Bleed Multi-Diff Hunks with Reviewed Toggle & Note Button
        if self.diffs.is_empty() {
            scroll = scroll.child(
                div()
                    .flex_1()
                    .w_full()
                    .py(px(48.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(px(10.0))
                    .child(codicon(
                        icon::GIT_COMPARE,
                        28.0,
                        hsla_color(theme.text_muted),
                    ))
                    .child(
                        div()
                            .text_size(px(TypeScale::TEXT_SM))
                            .text_color(rgba_color(theme.text_muted))
                            .child("Working tree clean — no diff hunks to review."),
                    ),
            );
        } else {
            for (file_idx, fd) in self.diffs.iter().enumerate() {
                let rel_path = self.relative_display_path(&fd.resource.path);
                let file_key = fd.resource.path.clone();
                let is_collapsed = self.collapsed_files.contains(&file_key);
                let toggle_key = file_key.clone();
                let open_path = fd.resource.path.clone();
                let open_line = fd.hunks.first().map(|h| h.new_start.max(1));

                // Sticky-style 26px full-bleed collapsible file header
                scroll = scroll.child(
                    div()
                        .id(SharedString::from(format!("diff-file-header-{file_idx}")))
                        .cursor_pointer()
                        .w_full()
                        .h(px(FILE_HEADER_HEIGHT_PX))
                        .px(px(10.0))
                        .bg(rgba_color(theme.window_bg))
                        .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                        .border_t_1()
                        .border_b_1()
                        .border_color(rgba_color(theme.border_subtle))
                        .flex()
                        .items_center()
                        .justify_between()
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(move |this, _ev, window, cx| {
                                window.focus(&this.focus_handle);
                                if !this.collapsed_files.remove(&toggle_key) {
                                    this.collapsed_files.insert(toggle_key.clone());
                                }
                                cx.notify();
                            }),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.0))
                                .child(codicon(
                                    if is_collapsed {
                                        icon::CHEVRON_RIGHT
                                    } else {
                                        icon::CHEVRON_DOWN
                                    },
                                    14.0,
                                    hsla_color(theme.text_muted),
                                ))
                                .child(codicon(
                                    icon::FILE_CODE,
                                    14.0,
                                    hsla_color(theme.text_muted),
                                ))
                                .child(
                                    div()
                                        .text_size(px(TypeScale::TEXT_XS))
                                        .font_weight(gpui::FontWeight::SEMIBOLD)
                                        .text_color(rgba_color(theme.text_strong))
                                        .child(SharedString::from(rel_path)),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(8.0))
                                .text_size(px(11.0))
                                .child(
                                    div()
                                        .text_color(rgba_color(theme.diff.added_fg))
                                        .child(SharedString::from(format!("+{}", fd.additions))),
                                )
                                .child(
                                    div()
                                        .text_color(rgba_color(theme.diff.deleted_fg))
                                        .child(SharedString::from(format!("-{}", fd.deletions))),
                                )
                                .child(
                                    div()
                                        .id(SharedString::from(format!(
                                            "diff-open-file-{file_idx}"
                                        )))
                                        .cursor_pointer()
                                        .w(px(20.0))
                                        .h(px(20.0))
                                        .rounded(px(3.0))
                                        .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(move |this, _ev, _window, cx| {
                                                cx.stop_propagation();
                                                let _ = this.ctx.open_file_at_line(
                                                    Path::new(&open_path),
                                                    open_line,
                                                );
                                                cx.notify();
                                            }),
                                        )
                                        .child(codicon(
                                            icon::GO_TO_FILE,
                                            13.0,
                                            hsla_color(theme.text_secondary),
                                        )),
                                ),
                        ),
                );

                if is_collapsed {
                    continue;
                }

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

                    let review_icon = if is_reviewed {
                        codicon(icon::CHECK, 12.0, hsla_color(theme.success)).into_any_element()
                    } else {
                        div()
                            .w(px(11.0))
                            .h(px(11.0))
                            .rounded(px(2.0))
                            .border_1()
                            .border_color(rgba_color(theme.text_muted))
                            .into_any_element()
                    };

                    scroll = scroll.child(
                        div()
                            .w_full()
                            .h(px(24.0))
                            .px(px(10.0))
                            .bg(rgba_color(theme.diff.hunk_header_bg))
                            .border_b_1()
                            .border_color(rgba_color(theme.border_subtle))
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .font(mono_font())
                                    .text_size(px(11.0))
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
                                            .h(px(20.0))
                                            .px(px(6.0))
                                            .rounded(px(3.0))
                                            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                                            .flex()
                                            .items_center()
                                            .gap(px(5.0))
                                            .text_size(px(11.0))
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
                                            .child(review_icon)
                                            .child(if is_reviewed { "Reviewed" } else { "Review" }),
                                    )
                                    .child(
                                        div()
                                            .id(SharedString::from(format!(
                                                "hunk-note-{file_idx}-{hunk_idx}"
                                            )))
                                            .cursor_pointer()
                                            .h(px(20.0))
                                            .px(px(6.0))
                                            .rounded(px(3.0))
                                            .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                                            .flex()
                                            .items_center()
                                            .gap(px(4.0))
                                            .text_size(px(11.0))
                                            .text_color(rgba_color(theme.text_secondary))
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
                                            .child(codicon(
                                                icon::ADD,
                                                12.0,
                                                hsla_color(theme.text_secondary),
                                            ))
                                            .child("Note"),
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
                            .map(|n| format!("{n}"))
                            .unwrap_or_default();
                        scroll = scroll.child(
                            div()
                                .w_full()
                                .min_h(px(20.0))
                                .px(px(8.0))
                                .bg(bg)
                                .flex()
                                .items_center()
                                .gap(px(10.0))
                                .font(mono_font())
                                .text_size(px(13.0))
                                .child(
                                    div()
                                        .w(px(44.0))
                                        .flex()
                                        .justify_end()
                                        .text_color(rgba_color(theme.line_number_fg))
                                        .child(SharedString::from(ln_display)),
                                )
                                .child(div().w(px(10.0)).text_color(fg).child(prefix))
                                .child(
                                    div()
                                        .flex_1()
                                        .text_color(fg)
                                        .child(SharedString::from(line.text.clone())),
                                ),
                        );
                    }
                }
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
            .bg(rgba_color(theme.editor_bg))
            .child(toolbar)
            .child(scroll)
    }
}
