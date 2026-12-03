//! Modular Multi-Diff & Editable ±8 Multibuffer view (`MultibufferView`).
//!
//! Performance & visual guarantees:
//! - **PERF-03**: Single `StyledText` per diff/code line (`aexus_doc::lex_line_spans` + intraline
//!   diff highlights) and dynamic viewport row windowing (zero 1080px / 64-row 4K/5K clip).
//! - **PERF-08**: Uses `DocumentStore::any_dirty()` instead of cloning open tabs per frame.
//! - Zero raw `Command::new("git")`: delegates local Git ops to `aexus_fs::git::*` and remote
//!   SSH Git diffs to `aexus_review::collect_remote_git_diff_with`.

mod actions;
mod context_menu;
mod headers;
mod pair_compare;
mod refresh;
mod review_basket;
mod row_excerpt;
mod row_render;
mod toolbar;
mod virtual_list;
#[cfg(test)]
mod tests;

use std::cell::RefCell;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use aexus_contract::{CenterViewKind, DiffScope, SaveFileOutcome, TwoGenCache};
use aexus_design::TypeScale;
use aexus_review::FileDiff;
use gpui::prelude::*;
use gpui::{
    App, Bounds, Context, Entity, FocusHandle, Focusable, MouseButton, Pixels, ScrollHandle,
    ScrollWheelEvent, SharedString, Subscription, Window, canvas, div, px,
};

use self::context_menu::DiffContextMenu;
use self::virtual_list::{
    EditTarget, FILE_HEADER_HEIGHT_PX, HunkAnchor, NoteComposerTarget, RowGrid, StickyHeaderKind,
    SyntaxRuns, VirtualCacheKey, VirtualRow, compute_virtual_row_window,
};
use crate::actions::{
    AddDiffReviewNote, ManageDiffReviewBasket, NextDiffHunk, PrevDiffHunk, SaveAllMultibuffer,
    SendDiffReviewBasket,
};
use crate::assets::{codicon, icon};
use crate::components::tree_row::{
    composite_rgba_over, ensure_wcag_contrast, snap_px_f32, snap_scaled_px,
};
use crate::components::{
    ContextMenuNav, ModalNav, NativeTextInput, TextInputEvent, TextInputOptions,
    render_scrollbar_for_scroll_handle,
};
use crate::event_bridge::spawn_ui_event_listener;
use crate::state::{UiRefreshEvent, WorkbenchContext};
use crate::theme::{hsla_color, rgba_color, sp, ui_font, zoom_from_window};

pub use self::virtual_list::DiffViewMode;

const SYNTAX_CACHE_MAX_PER_GEN: usize = 2048;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PendingFocusInput {
    Note,
    RowEdit,
}

#[derive(Clone, Debug)]
pub(crate) struct PendingDiscardConfirm {
    pub(crate) full_path: String,
    pub(crate) rel_path: String,
    pub(crate) untracked: bool,
}

/// Commercial-grade Multi-Diff & Editable ±8 Multibuffer surface.
pub struct MultibufferView {
    pub(crate) ctx: Arc<WorkbenchContext>,
    pair_comparison: pair_compare::PairComparison,
    pub(crate) focus_handle: FocusHandle,
    pub(crate) scroll_handle: ScrollHandle,
    pub(crate) scope: DiffScope,
    pub(crate) view_mode: DiffViewMode,
    pub(crate) diffs: Vec<FileDiff>,
    pub(crate) collapsed_files: HashSet<String>,
    pub(crate) save_outcomes: Vec<SaveFileOutcome>,
    pub(crate) status_banner: Option<String>,
    pub(crate) basket_drawer_open: bool,
    pub(crate) active_hunk_cursor: usize,
    pub(crate) context_menu: Option<DiffContextMenu>,
    pub(crate) context_menu_nav: ContextMenuNav,
    pub(crate) discard_confirm: Option<PendingDiscardConfirm>,
    pub(crate) modal_nav: ModalNav,
    pub(crate) editing_row: Option<EditTarget>,
    pub(crate) row_edit_input: Entity<NativeTextInput>,
    pub(crate) note_composer: Option<NoteComposerTarget>,
    pub(crate) note_input: Entity<NativeTextInput>,
    pub(crate) pending_focus_input: Option<PendingFocusInput>,
    pub(crate) pending_async_refresh: bool,
    pub(crate) refresh_in_flight: bool,
    pub(crate) refresh_origin: Option<(aexus_contract::ResourceId, DiffScope)>,
    pub(crate) refresh_seq: u64,
    pub(crate) auto_mb_signature: Option<(usize, usize)>,
    pub(crate) last_external_mb_sig: Option<(usize, usize)>,
    pub(crate) generation: u64,
    pub(crate) cached_key: Option<VirtualCacheKey>,
    pub(crate) virtual_rows: Vec<VirtualRow>,
    pub(crate) row_offsets_y: Vec<f32>,
    pub(crate) total_virtual_height: f32,
    pub(crate) hunk_anchors: Vec<HunkAnchor>,
    pub(crate) last_scroll_bucket: (usize, Option<usize>),
    // Root-qualified SCM request, so identical relative paths in different workspaces cannot cross.
    pub(crate) pending_jump: Option<(aexus_contract::ResourceId, DiffScope, String)>,
    pub(crate) root_origin: Arc<Mutex<(f32, f32)>>,
    pub(crate) root_width_px: Arc<Mutex<f32>>,
    pub(crate) viewport_bounds: Arc<Mutex<Option<Bounds<Pixels>>>>,
    pub(crate) syntax_line_cache: RefCell<TwoGenCache<(u64, bool), SyntaxRuns>>,
    _subs: Vec<Subscription>,
}

impl Focusable for MultibufferView {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus_handle.clone()
    }
}

impl MultibufferView {
    /// Creates a new `MultibufferView` bound to the shared `WorkbenchContext`.
    pub fn new(ctx: Arc<WorkbenchContext>, _window: &mut Window, cx: &mut Context<Self>) -> Self {
        let theme = ctx.theme();
        let ctx_note = Arc::clone(&ctx);
        let note_input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::new("multibuffer-note-input")
                    .placeholder(
                        "Add review note for Agent session… (Enter to save, Esc to cancel)",
                    )
                    .height_px(24.0)
                    .radius_px(4.0),
                theme,
                cx,
            )
            .with_theme_provider(Arc::new(move || ctx_note.theme()))
        });
        let ctx_edit = Arc::clone(&ctx);
        let row_edit_input = cx.new(|cx| {
            NativeTextInput::new(
                TextInputOptions::new("multibuffer-row-edit-input")
                    .monospace(true)
                    .height_px(20.0)
                    .radius_px(2.0),
                theme,
                cx,
            )
            .with_theme_provider(Arc::new(move || ctx_edit.theme()))
        });
        let note_sub = cx.subscribe(&note_input, |this, _, ev: &TextInputEvent, cx| match ev {
            TextInputEvent::Submitted(_) => this.commit_note(cx),
            TextInputEvent::Cancelled => this.cancel_note_composer(cx),
            _ => {}
        });
        let edit_sub = cx.subscribe(
            &row_edit_input,
            |this, _, ev: &TextInputEvent, cx| match ev {
                TextInputEvent::Submitted(_) => this.commit_row_edit(cx),
                TextInputEvent::Cancelled => this.cancel_row_edit(cx),
                _ => {}
            },
        );

        spawn_ui_event_listener(
            &ctx,
            cx,
            |ev| {
                matches!(
                    ev,
                    UiRefreshEvent::ReviewChanged
                        | UiRefreshEvent::WorkspaceChanged
                        | UiRefreshEvent::ThemeChanged
                        | UiRefreshEvent::EditorChanged
                )
            },
            |view, events, cx| {
                if events.iter().any(|e| {
                    matches!(
                        e,
                        UiRefreshEvent::ReviewChanged | UiRefreshEvent::WorkspaceChanged
                    )
                }) {
                    view.pending_async_refresh = true;
                }
                view.bump_generation();
                if view.is_visible_center_view() {
                    cx.notify();
                }
            },
        );

        let modal_nav = ModalNav::new(cx).with_occlusion(Arc::clone(&ctx.occlusion));

        Self {
            ctx,
            pair_comparison: pair_compare::PairComparison::new(),
            focus_handle: cx.focus_handle(),
            scroll_handle: ScrollHandle::new(),
            scope: DiffScope::Working,
            view_mode: DiffViewMode::MultiDiff,
            diffs: Vec::new(),
            collapsed_files: HashSet::new(),
            save_outcomes: Vec::new(),
            status_banner: None,
            basket_drawer_open: false,
            active_hunk_cursor: 0,
            context_menu: None,
            context_menu_nav: ContextMenuNav::new(cx),
            discard_confirm: None,
            modal_nav,
            editing_row: None,
            row_edit_input,
            note_composer: None,
            note_input,
            pending_focus_input: None,
            pending_async_refresh: true,
            refresh_in_flight: false,
            refresh_origin: None,
            refresh_seq: 0,
            auto_mb_signature: None,
            last_external_mb_sig: None,
            generation: 1,
            cached_key: None,
            virtual_rows: Vec::new(),
            row_offsets_y: Vec::new(),
            total_virtual_height: 0.0,
            hunk_anchors: Vec::new(),
            last_scroll_bucket: (0, None),
            pending_jump: None,
            root_origin: Arc::new(Mutex::new((0.0, 0.0))),
            root_width_px: Arc::new(Mutex::new(800.0)),
            viewport_bounds: Arc::new(Mutex::new(None)),
            syntax_line_cache: RefCell::new(TwoGenCache::new(SYNTAX_CACHE_MAX_PER_GEN)),
            _subs: vec![note_sub, edit_sub],
        }
    }

    /// Returns this view's GPUI `FocusHandle` (locked public API for `workbench`).
    pub fn focus_handle(&self) -> FocusHandle {
        self.focus_handle.clone()
    }

    /// Triggers an immediate asynchronous Git diff / multibuffer refresh (locked public API).
    pub fn refresh(&mut self, cx: &mut Context<Self>) {
        self.trigger_async_refresh(cx);
        cx.notify();
    }

    /// Marks the diff view for non-blocking background refresh on the next frame.
    pub fn refresh_git_diff(&mut self) {
        self.pending_async_refresh = true;
        self.bump_generation();
    }

    pub fn context_menu_open_for_test(&self) -> bool {
        self.context_menu.is_some()
    }

    fn is_visible_center_view(&self) -> bool {
        self.ctx.layout.read().ok().is_some_and(|l| {
            matches!(
                l.active_memory().active_center_view,
                CenterViewKind::Multibuffer | CenterViewKind::MultiDiff
            )
        })
    }

    pub(crate) fn tooltips_suppressed(&self) -> bool {
        self.context_menu.is_some()
            || self.discard_confirm.is_some()
            || self.ctx.workbench_overlay().is_some()
    }

    #[inline]
    pub(crate) fn bump_generation(&mut self) {
        self.generation = self.generation.wrapping_add(1);
    }

    fn visible_row_range(&self, scroll_top_y: f32, viewport_h: f32) -> (usize, usize) {
        compute_virtual_row_window(
            &self.row_offsets_y,
            self.virtual_rows.len(),
            scroll_top_y,
            viewport_h,
        )
    }

    fn sticky_header_for_scroll(&self, scroll_top_y: f32) -> Option<StickyHeaderKind> {
        let mut current: Option<StickyHeaderKind> = None;
        for (idx, row) in self.virtual_rows.iter().enumerate() {
            if self.row_offsets_y.get(idx).copied().unwrap_or(0.0) > scroll_top_y + 2.0 {
                break;
            }
            match row {
                VirtualRow::DiffFileHeader(summary) => {
                    current = Some(StickyHeaderKind::Diff(summary.clone()));
                }
                VirtualRow::ExcerptFileHeader {
                    document_id,
                    resource,
                    rel_path,
                    dirty,
                    revision,
                    excerpt_count,
                    collapsed,
                } => {
                    current = Some(StickyHeaderKind::Excerpt {
                        v_idx: idx,
                        document_id: document_id.clone(),
                        resource: resource.clone(),
                        rel_path: rel_path.clone(),
                        dirty: *dirty,
                        revision: *revision,
                        excerpt_count: *excerpt_count,
                        collapsed: *collapsed,
                    });
                }
                _ => {}
            }
        }
        current.filter(|h| !h.is_collapsed())
    }

    fn measured_viewport_h(&self, window: &Window, win_zoom: f32) -> f32 {
        if let Ok(g) = self.viewport_bounds.lock()
            && let Some(b) = *g
        {
            let h = f32::from(b.size.height) / win_zoom;
            if h >= 120.0 {
                return h;
            }
        }
        (f32::from(window.bounds().size.height) / win_zoom - 110.0).max(240.0)
    }
}

impl Render for MultibufferView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if matches!(self.ctx.active_center_view(), CenterViewKind::MultiDiff) {
            if let Some((left, right, title)) = self.ctx.take_pending_file_comparison() {
                self.start_pair_comparison(left, right, title, cx);
            }
            return self.render_pair_comparison(window, cx);
        }
        if let Some(target_focus) = self.pending_focus_input.take() {
            let fh = match target_focus {
                PendingFocusInput::Note => self.note_input.read(cx).focus_handle(cx),
                PendingFocusInput::RowEdit => self.row_edit_input.read(cx).focus_handle(cx),
            };
            window.focus(&fh);
        }

        if let Some((rel_path, is_staged)) = self.ctx.take_pending_diff_target() {
            let want_scope = if is_staged {
                DiffScope::Staged
            } else {
                DiffScope::Working
            };
            self.view_mode = DiffViewMode::MultiDiff;
            self.pending_jump = self.ctx.current_workspace().map(|ws| (ws.root, want_scope, rel_path));
            self.scope = want_scope;
            // SCM may have changed since the last result even within the same scope.
            self.pending_async_refresh = true;
            self.bump_generation();
        }

        let ext_mb_info = self.ctx.multibuffer.read().ok().and_then(|g| {
            g.as_ref()
                .map(|s| ((s.excerpts().len(), s.rows().len()), s.file_order().len()))
        });
        if let Some((sig, file_len)) = ext_mb_info
            && self.auto_mb_signature != Some(sig)
            && self.last_external_mb_sig != Some(sig)
            && self.pending_jump.is_none()
        {
            self.last_external_mb_sig = Some(sig);
            if file_len > 1 || self.diffs.is_empty() {
                self.view_mode = DiffViewMode::EditableExcerpts;
                self.bump_generation();
            }
        }
        if self.pending_async_refresh {
            self.trigger_async_refresh(cx);
        }
        self.ensure_virtual_rows_fresh();
        if self.pending_jump.is_some() {
            self.try_apply_pending_jump();
        }

        let theme = self.ctx.theme();
        let is_dark = theme.appearance.is_dark();
        let (reviewed_count, notes_count) = self
            .ctx
            .review_basket
            .read()
            .map(|b| (b.reviewed_count(), b.list_notes().len()))
            .unwrap_or((0, 0));
        let total_hunks: usize = self.diffs.iter().map(|d| d.hunks.len()).sum();
        let visible_hunks = self.hunk_anchors.len();
        let mb_dirty = self
            .ctx
            .multibuffer
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.store().any_dirty()))
            .unwrap_or(false);
        let any_dirty = mb_dirty || self.ctx.doc_store.any_dirty();

        let scale = window.scale_factor().max(1.0);
        let win_zoom = zoom_from_window(window).max(0.5);
        let logical_w = self
            .root_width_px
            .lock()
            .map(|g| *g)
            .unwrap_or(800.0)
            / win_zoom;

        let toolbar = self.render_toolbar(
            &theme,
            logical_w,
            reviewed_count,
            notes_count,
            total_hunks,
            visible_hunks,
            any_dirty,
            cx,
        );

        let scroll_top_y = (-f32::from(self.scroll_handle.offset().y)).max(0.0) / win_zoom;
        let viewport_h = self.measured_viewport_h(window, win_zoom);
        let sticky_header = self.sticky_header_for_scroll(scroll_top_y);
        let (first_idx, last_idx) = self.visible_row_range(scroll_top_y, viewport_h);
        let top_spacer_h = self.row_offsets_y.get(first_idx).copied().unwrap_or(0.0);

        let bounds_reg = self.ctx.bounds_registry.clone();
        let origin_slot = Arc::clone(&self.root_origin);
        let width_slot = Arc::clone(&self.root_width_px);
        let root_weak = cx.entity().downgrade();
        let root_bounds_probe = canvas(
            move |bounds, window, cx| {
                bounds_reg.record_bounds("multibuffer-root", bounds);
                if let Ok(mut g) = origin_slot.lock() {
                    *g = (f32::from(bounds.origin.x), f32::from(bounds.origin.y));
                }
                let new_w = f32::from(bounds.size.width).max(240.0);
                let changed = width_slot
                    .lock()
                    .map(|mut w| {
                        let delta = (*w - new_w).abs();
                        *w = new_w;
                        delta > 2.0
                    })
                    .unwrap_or(false);
                if changed {
                    let weak = root_weak.clone();
                    window.defer(cx, move |_w, cx| {
                        let _ = weak.update(cx, |_, cx| cx.notify());
                    });
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0();

        let mut root =
            div()
                .id("multibuffer-root")
                .debug_selector(|| "multibuffer-root".to_owned())
                .relative()
                .track_focus(&self.focus_handle)
                .on_key_down(cx.listener(Self::handle_key_down))
                .on_action(cx.listener(|this, _: &NextDiffHunk, _, cx| this.jump_next_hunk(cx)))
                .on_action(cx.listener(|this, _: &PrevDiffHunk, _, cx| this.jump_prev_hunk(cx)))
                .on_action(cx.listener(|this, _: &AddDiffReviewNote, _, cx| {
                    this.open_note_for_active_hunk(cx)
                }))
                .on_action(
                    cx.listener(|this, _: &SendDiffReviewBasket, _, cx| this.send_basket_to_ai(cx)),
                )
                .on_action(cx.listener(|this, _: &ManageDiffReviewBasket, _, cx| {
                    this.toggle_basket_drawer(cx)
                }))
                .on_action(
                    cx.listener(|this, _: &SaveAllMultibuffer, _, cx| this.save_all_modified(cx)),
                )
                .font(ui_font())
                .size_full()
                .flex()
                .flex_col()
                .bg(rgba_color(theme.editor_bg))
                .child(root_bounds_probe)
                .child(toolbar);

        if let Some(banner) = &self.status_banner {
            let banner_muted = ensure_wcag_contrast(theme.text_muted, theme.sidebar_bg, 4.55);
            root = root.child(
                div()
                    .flex_shrink_0()
                    .w_full()
                    .overflow_hidden()
                    .px(sp(12.0))
                    .py(sp(4.0))
                    .bg(rgba_color(theme.sidebar_bg))
                    .border_b_1()
                    .border_color(rgba_color(theme.border_subtle))
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(sp(8.0))
                    .text_size(sp(11.0))
                    .text_color(rgba_color(banner_muted))
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .truncate()
                            .child(SharedString::from(banner.clone())),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .max_w(sp(360.0))
                            .overflow_hidden()
                            .whitespace_nowrap()
                            .truncate()
                            .text_size(sp(11.0))
                            .text_color(rgba_color(banner_muted))
                            .child("⌥J/⌥K Hunk · 2×Click Edit · Right-Click Menu · ⇧⌥⌘C Note · ⇧⌥⌘↵ Send"),
                    ),
            );
        }

        for (i, outcome) in self.save_outcomes.iter().enumerate() {
            if !outcome.ok {
                let err_bg = composite_rgba_over(theme.diff.deleted_bg, theme.editor_bg);
                let err_fg = ensure_wcag_contrast(theme.diff.deleted_fg, err_bg, 4.8);
                root = root.child(
                    div()
                        .id(SharedString::from(format!("save-err-{i}")))
                        .w_full()
                        .overflow_hidden()
                        .truncate()
                        .px(sp(12.0))
                        .py(sp(5.0))
                        .bg(rgba_color(err_bg))
                        .border_b_1()
                        .border_color(rgba_color(theme.status_error))
                        .text_size(sp(TypeScale::TEXT_XS))
                        .text_color(rgba_color(err_fg))
                        .child(SharedString::from(format!(
                            "Conflict/Error saving {}: {}",
                            self.relative_display_path(&outcome.resource.path),
                            outcome.error.as_deref().unwrap_or("unknown error")
                        ))),
                );
            }
        }

        if self.basket_drawer_open {
            root = root.child(self.render_basket_drawer(&theme, cx));
        }

        let mut scroll = div()
            .id("multibuffer-scroll")
            .flex_1()
            .overflow_y_scroll()
            .track_scroll(&self.scroll_handle)
            .on_scroll_wheel(cx.listener(|this, _ev: &ScrollWheelEvent, window, cx| {
                let z = zoom_from_window(window).max(0.5);
                let sy = (-f32::from(this.scroll_handle.offset().y)).max(0.0) / z;
                let vh = this.measured_viewport_h(window, z);
                let (f_idx, _) = this.visible_row_range(sy, vh);
                let sticky_idx = this.sticky_header_for_scroll(sy).map(|s| s.bucket_id());
                let bucket = (f_idx, sticky_idx);
                if this.last_scroll_bucket != bucket {
                    this.last_scroll_bucket = bucket;
                    cx.notify();
                }
            }))
            .bg(rgba_color(theme.editor_bg))
            .flex()
            .flex_col()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _ev, window, cx| {
                    window.focus(&this.focus_handle);
                    if this.context_menu.take().is_some() {
                        cx.notify();
                    }
                }),
            );

        if self.virtual_rows.is_empty() {
            let empty_muted = ensure_wcag_contrast(theme.text_muted, theme.editor_bg, 4.55);
            let empty_msg = if self.refresh_in_flight || self.pending_async_refresh {
                "Loading changes…"
            } else {
                match self.view_mode {
                    DiffViewMode::MultiDiff => "No diff hunks to review in this scope.",
                    DiffViewMode::EditableExcerpts => {
                        "No editable multibuffer slices open in this scope."
                    }
                }
            };
            scroll = scroll.child(
                div()
                    .flex_1()
                    .w_full()
                    .py(sp(56.0))
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(sp(10.0))
                    .child(codicon(
                        icon::GIT_COMPARE,
                        28.0,
                        hsla_color(empty_muted),
                    ))
                    .child(
                        div()
                            .text_size(sp(TypeScale::TEXT_SM))
                            .text_color(rgba_color(empty_muted))
                            .child(empty_msg),
                    ),
            );
        } else {
            let y_first_phys = snap_px_f32(top_spacer_h * win_zoom, scale);
            if y_first_phys > 0.0 {
                scroll = scroll.child(div().w_full().h(px(y_first_phys)).flex_shrink_0());
            }
            let min_row_h = snap_px_f32(16.0, scale);
            for v_idx in first_idx..last_idx {
                if let Some(row) = self.virtual_rows.get(v_idx) {
                    let off0 = self.row_offsets_y.get(v_idx).copied().unwrap_or(0.0);
                    let off1 = self
                        .row_offsets_y
                        .get(v_idx + 1)
                        .copied()
                        .unwrap_or_else(|| off0 + row.height_px());
                    let y0 = snap_px_f32(off0 * win_zoom, scale);
                    let y1 = snap_px_f32(off1 * win_zoom, scale);
                    let grid = RowGrid::new(win_zoom, scale, px((y1 - y0).max(min_row_h)));
                    scroll = scroll.child(
                        self.render_virtual_row(v_idx, row, grid, &theme, is_dark, cx),
                    );
                }
            }
            let y_last_phys = snap_px_f32(
                self.row_offsets_y
                    .get(last_idx)
                    .copied()
                    .unwrap_or(self.total_virtual_height)
                    * win_zoom,
                scale,
            );
            let total_phys = snap_px_f32(self.total_virtual_height * win_zoom, scale);
            let bottom_phys = (total_phys - y_last_phys).max(0.0);
            if bottom_phys > 0.0 {
                scroll = scroll.child(div().w_full().h(px(bottom_phys)).flex_shrink_0());
            }
        }

        let vp_slot = Arc::clone(&self.viewport_bounds);
        let vp_probe = canvas(
            move |bounds, _, _| {
                if let Ok(mut g) = vp_slot.lock() {
                    *g = Some(bounds);
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .inset_0();

        let mut viewport_box = div()
            .id("multibuffer-viewport")
            .relative()
            .flex_1()
            .w_full()
            .min_h_0()
            .flex()
            .flex_col()
            .overflow_hidden()
            .child(vp_probe)
            .child(scroll)
            .child(render_scrollbar_for_scroll_handle(theme, &self.scroll_handle));

        if let Some(ref sticky) = sticky_header {
            let sticky_grid = RowGrid::new(
                win_zoom,
                scale,
                snap_scaled_px(FILE_HEADER_HEIGHT_PX, win_zoom, scale),
            );
            viewport_box = viewport_box.child(
                div()
                    .id("multibuffer-sticky-header")
                    .absolute()
                    .top_0()
                    .left_0()
                    .right_0()
                    .child(self.render_sticky_header(sticky, sticky_grid, &theme, is_dark, cx)),
            );
        }

        root = root.child(viewport_box);
        if let Some(ref menu) = self.context_menu {
            root = root.child(gpui::deferred(
                self.render_context_menu_overlay(menu, window, &theme, cx),
            ));
        } else {
            self.context_menu_nav.mark_closed();
        }
        if let Some(pending) = self.discard_confirm.clone() {
            root = root.child(gpui::deferred(
                self.render_discard_confirm_modal(&pending, window, &theme, cx),
            ));
        } else {
            self.modal_nav.mark_closed();
        }
        root.into_any_element()
    }
}
