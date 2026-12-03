//! Hunk navigation (`⌥J`/`⌥K`), inline row edits, local Git stage/unstage/discard via
//! `aexus_fs::git::*` (zero raw `Command::new("git")`), and keyboard event handler.

use std::path::{Path, PathBuf};

use aexus_contract::{DiffScope, ResourceId, ReviewNote, SaveFileOutcome};
use aexus_doc::DocumentStore;
use aexus_fs::git::{git_discard_paths, git_stage_paths, git_unstage_paths};
use aexus_review::{MultibufferRow, expand_file_diff_hunk_context};
use gpui::{Context, KeyDownEvent, Window, point, px};

use super::virtual_list::{
    DiffViewMode, EditTarget, KEYBOARD_PAGE_STEP_PX, KEYBOARD_SCROLL_STEP_PX,
    STICKY_HEADER_HEIGHT_PX, VirtualRow,
};
use super::{MultibufferView, PendingFocusInput};
use crate::state::UiRefreshEvent;

#[derive(Clone, Copy, Debug)]
pub(crate) enum GitFileOp {
    Stage,
    Unstage,
    Discard,
}

/// Reloads ONLY workspace tabs that were ALREADY open for files saved via the isolated
/// multibuffer `DocumentStore`, without auto-opening untouched diff files (`R2-2`).
pub(crate) fn sync_saved_multibuffer_outcomes(
    workspace_docs: &DocumentStore,
    outcomes: &[SaveFileOutcome],
) {
    for outcome in outcomes {
        if outcome.ok
            && outcome.resource.is_local()
            && let Some(open_id) = workspace_docs.find_by_local_path(Path::new(&outcome.resource.path))
        {
            let _ = workspace_docs.reload_local(&open_id, true);
        }
    }
}

impl MultibufferView {
    /// Jumps forward to the next diff hunk (`⌥J` / `]` / `F7`).
    pub fn jump_next_hunk(&mut self, cx: &mut Context<Self>) {
        self.view_mode = DiffViewMode::MultiDiff;
        self.ensure_virtual_rows_fresh();
        if self.hunk_anchors.is_empty() {
            return;
        }
        let next = (self.active_hunk_cursor + 1) % self.hunk_anchors.len();
        self.scroll_to_hunk_anchor(next, cx);
    }

    /// Jumps backward to the previous diff hunk (`⌥K` / `[` / `⇧F7`).
    pub fn jump_prev_hunk(&mut self, cx: &mut Context<Self>) {
        self.view_mode = DiffViewMode::MultiDiff;
        self.ensure_virtual_rows_fresh();
        if self.hunk_anchors.is_empty() {
            return;
        }
        let prev = if self.active_hunk_cursor == 0 {
            self.hunk_anchors.len() - 1
        } else {
            self.active_hunk_cursor - 1
        };
        self.scroll_to_hunk_anchor(prev, cx);
    }

    pub(crate) fn scroll_to_hunk_anchor(&mut self, anchor_idx: usize, cx: &mut Context<Self>) {
        let Some(anchor) = self.hunk_anchors.get(anchor_idx).cloned() else {
            return;
        };
        self.active_hunk_cursor = anchor_idx;
        let zoom = self.ctx.zoom_level();
        let target_y = (anchor.offset_y - STICKY_HEADER_HEIGHT_PX - 8.0).max(0.0) * zoom;
        let cur = self.scroll_handle.offset();
        self.scroll_handle.set_offset(point(cur.x, px(-target_y)));
        cx.notify();
    }

    pub(crate) fn jump_to_note(&mut self, note: &ReviewNote, cx: &mut Context<Self>) {
        if self.collapsed_files.remove(&note.resource.path) {
            self.bump_generation();
        }
        self.ensure_virtual_rows_fresh();
        for (idx, row) in self.virtual_rows.iter().enumerate() {
            let matches = match row {
                VirtualRow::AnchoredNote { note: n } => n.id == note.id,
                VirtualRow::DiffCodeLine {
                    resource,
                    new_line,
                    old_line,
                    ..
                } => {
                    resource == &note.resource
                        && (*new_line == Some(note.line) || *old_line == Some(note.line))
                }
                VirtualRow::ExcerptCodeLine {
                    resource, doc_line, ..
                } => resource == &note.resource && (*doc_line + 1) == note.line,
                _ => false,
            };
            if matches {
                let y = self.row_offsets_y.get(idx).copied().unwrap_or(0.0);
                let zoom = self.ctx.zoom_level();
                let target_y = (y - STICKY_HEADER_HEIGHT_PX - 24.0).max(0.0) * zoom;
                let cur = self.scroll_handle.offset();
                self.scroll_handle.set_offset(point(cur.x, px(-target_y)));
                cx.notify();
                return;
            }
        }
    }

    pub(crate) fn try_apply_pending_jump(&mut self) {
        let Some((root, scope, target_rel)) = self.pending_jump.clone() else {
            return;
        };
        if self.scope != scope || !self.ctx.current_workspace().is_some_and(|ws| ws.root == root) {
            // The user moved to another workspace/scope after requesting this path.
            self.pending_jump = None;
            return;
        }
        if self.pending_async_refresh || self.refresh_in_flight
            || self.refresh_origin.as_ref() != Some(&(root, scope))
        {
            return;
        }
        let norm_target = target_rel.trim_start_matches("./");
        let matched_full_path = self
            .diffs
            .iter()
            .find(|fd| {
                self.relative_display_path(&fd.resource.path) == norm_target
                    || fd.resource.path == target_rel
            })
            .or_else(|| {
                // Nested repository roots may differ from the workspace root. Only
                // fall back to a suffix match if it identifies exactly one file.
                let suffix = format!("/{norm_target}");
                let mut candidates = self.diffs.iter().filter(|fd| fd.resource.path.ends_with(&suffix));
                let first = candidates.next()?;
                candidates.next().is_none().then_some(first)
            })
            .map(|fd| fd.resource.path.clone());
        let Some(full_path) = matched_full_path else {
            return;
        };
        self.pending_jump = None;
        self.collapsed_files.remove(&full_path);
        self.bump_generation();
        self.ensure_virtual_rows_fresh();
        if let Some((idx, _)) = self.virtual_rows.iter().enumerate().find(
            |(_, r)| matches!(r, VirtualRow::DiffFileHeader(s) if s.resource.path == full_path),
        ) {
            let y = self.row_offsets_y.get(idx).copied().unwrap_or(0.0);
            let zoom = self.ctx.zoom_level();
            let cur = self.scroll_handle.offset();
            self.scroll_handle
                .set_offset(point(cur.x, px(-(y * zoom).max(0.0))));
        }
        if let Some((h_ord, _)) = self
            .hunk_anchors
            .iter()
            .enumerate()
            .find(|(_, a)| a.resource.path == full_path)
        {
            self.active_hunk_cursor = h_ord;
        }
    }

    pub(crate) fn expand_diff_hunk(
        &mut self,
        file_idx: usize,
        hunk_idx: usize,
        before: usize,
        after: usize,
        cx: &mut Context<Self>,
    ) {
        let Some(ws) = self.ctx.current_workspace() else {
            return;
        };
        if !ws.root.is_local() {
            return;
        }
        let Some(fd) = self.diffs.get_mut(file_idx) else {
            return;
        };
        match expand_file_diff_hunk_context(&ws.root.path, self.scope, fd, hunk_idx, before, after)
        {
            Ok(added) if added > 0 => {
                self.status_banner = Some(format!("Expanded +{added} context line(s)."));
                self.bump_generation();
            }
            Ok(_) => self.status_banner = Some("Already at full context boundary.".to_owned()),
            Err(err) => self.status_banner = Some(format!("Expand context failed: {err}")),
        }
        cx.notify();
    }

    pub(crate) fn toggle_file_viewed(&mut self, file_idx: usize, cx: &mut Context<Self>) {
        let Some(fd) = self.diffs.get(file_idx) else {
            return;
        };
        let target_path = fd.resource.path.clone();
        let mut new_viewed = false;
        if let Ok(mut basket) = self.ctx.review_basket.write() {
            let (viewed, transitions) = basket.toggle_file_reviewed(fd);
            new_viewed = viewed;
            for (hid, rev) in transitions {
                let _ = self
                    .ctx
                    .store
                    .set_review_hunk_async(&fd.resource, &hid, rev);
            }
        }
        if new_viewed {
            self.collapsed_files.insert(target_path);
        } else {
            self.collapsed_files.remove(&target_path);
        }
        let total_files = self.diffs.len();
        let reviewed_files = self
            .ctx
            .review_basket
            .read()
            .map(|b| self.diffs.iter().filter(|d| b.is_file_reviewed(d)).count())
            .unwrap_or(0);
        self.status_banner = Some(if new_viewed {
            format!("Viewed ✓ ({reviewed_files}/{total_files} files reviewed)")
        } else {
            format!("Marked unviewed ({reviewed_files}/{total_files} files reviewed)")
        });
        self.bump_generation();

        if new_viewed {
            self.ensure_virtual_rows_fresh();
            if !self.hunk_anchors.is_empty() {
                let next_ord = self
                    .hunk_anchors
                    .iter()
                    .position(|a| a.file_idx > file_idx)
                    .unwrap_or(0);
                self.scroll_to_hunk_anchor(next_ord, cx);
                return;
            }
        }
        cx.notify();
    }

    pub(crate) fn toggle_collapse_all(&mut self, cx: &mut Context<Self>) {
        let all_paths: Vec<String> = match self.view_mode {
            DiffViewMode::MultiDiff => self.diffs.iter().map(|d| d.resource.path.clone()).collect(),
            DiffViewMode::EditableExcerpts => self
                .ctx
                .multibuffer
                .read()
                .ok()
                .and_then(|g| {
                    g.as_ref().map(|s| {
                        s.rows()
                            .iter()
                            .filter_map(|r| match r {
                                MultibufferRow::FileHeader { resource, .. } => {
                                    Some(resource.path.clone())
                                }
                                _ => None,
                            })
                            .collect()
                    })
                })
                .unwrap_or_default(),
        };
        let all_collapsed =
            !all_paths.is_empty() && all_paths.iter().all(|p| self.collapsed_files.contains(p));
        if all_collapsed {
            self.collapsed_files.clear();
        } else {
            for p in all_paths {
                self.collapsed_files.insert(p);
            }
        }
        self.bump_generation();
        cx.notify();
    }

    /// Saves all modified documents across both the active `MultibufferSession` and `DocumentStore`.
    pub fn save_all_modified(&mut self, cx: &mut Context<Self>) {
        if self.editing_row.is_some() {
            self.commit_row_edit(cx);
        }
        let mut outcomes = Vec::new();
        if let Ok(mut mb) = self.ctx.multibuffer.write()
            && let Some(session) = mb.as_mut()
        {
            outcomes = session.save_all();
        }
        sync_saved_multibuffer_outcomes(&self.ctx.doc_store, &outcomes);
        for o in self.ctx.doc_store.save_all() {
            if !outcomes
                .iter()
                .any(|existing| existing.resource == o.resource)
            {
                outcomes.push(o);
            }
        }
        let ok_count = outcomes.iter().filter(|o| o.ok).count();
        let err_count = outcomes.iter().filter(|o| !o.ok).count();
        self.save_outcomes = outcomes;
        self.status_banner = Some(if err_count > 0 {
            format!("Saved {ok_count} file(s); {err_count} disk conflict/error(s) — see banner.")
        } else if ok_count > 0 {
            format!("Saved {ok_count} modified file(s).")
        } else {
            "All files up to date — no unsaved changes.".to_owned()
        });
        self.trigger_async_refresh(cx);
        self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
        cx.notify();
    }

    pub(crate) fn start_row_edit(
        &mut self,
        target: EditTarget,
        initial_text: String,
        window: Option<&mut Window>,
        cx: &mut Context<Self>,
    ) {
        self.note_composer = None;
        self.editing_row = Some(target);
        self.row_edit_input
            .update(cx, |inp, cx| inp.set_text(initial_text, cx));
        if let Some(win) = window {
            self.row_edit_input.read(cx).focus(win);
            self.pending_focus_input = None;
        } else {
            self.pending_focus_input = Some(PendingFocusInput::RowEdit);
        }
        cx.notify();
    }

    pub(crate) fn cancel_row_edit(&mut self, cx: &mut Context<Self>) {
        if self.editing_row.take().is_some() {
            self.pending_focus_input = None;
            cx.notify();
        }
    }

    pub(crate) fn commit_row_edit(&mut self, cx: &mut Context<Self>) {
        let Some(target) = self.editing_row.take() else {
            return;
        };
        let new_text = self.row_edit_input.read(cx).text().to_owned();
        self.pending_focus_input = None;
        match target {
            EditTarget::MultibufferRow(row_idx) => {
                if let Ok(mut mb) = self.ctx.multibuffer.write()
                    && let Some(session) = mb.as_mut()
                {
                    if let Err(err) = session.replace_row_text(row_idx, &new_text) {
                        self.status_banner = Some(format!("Edit error: {err}"));
                    } else {
                        self.status_banner = Some(
                            "Applied inline edit to shared DocumentStore (⌘S to save).".to_owned(),
                        );
                    }
                }
            }
            EditTarget::DirectFileLine {
                resource,
                line_1based,
            } => {
                let line_0 = line_1based.saturating_sub(1);
                let mut edited_ok = false;
                let mut edit_err: Option<String> = None;

                // Edit in the isolated multibuffer store first (zero workspace tab pollution).
                if let Ok(mut mb) = self.ctx.multibuffer.write()
                    && let Some(session) = mb.as_mut()
                    && let Some(mb_doc_id) = session.store().find_by_resource(&resource)
                    && let Some(range) = session
                        .store()
                        .get(&mb_doc_id)
                        .and_then(|l| l.read().ok().and_then(|b| b.line_byte_range(line_0)))
                {
                    match session.store().edit(&mb_doc_id, range, &new_text) {
                        Ok(_) => {
                            session.refresh();
                            edited_ok = true;
                        }
                        Err(err) => edit_err = Some(err.to_string()),
                    }
                }

                // Also mirror the edit into `ctx.doc_store` ONLY if the file is ALREADY open (or
                // if no isolated multibuffer session holds it).
                let open_doc_id = if resource.is_local() {
                    self.ctx.doc_store.find_by_local_path(Path::new(&resource.path))
                } else {
                    self.ctx.doc_store.find_by_resource(&resource)
                };
                let fallback_doc = (open_doc_id.is_none() && !edited_ok && edit_err.is_none())
                    .then(|| self.ctx.doc_store.open_local(Path::new(&resource.path)).ok())
                    .flatten();
                if let Some(doc_id) = open_doc_id.or(fallback_doc)
                    && let Some(range) = self.ctx.doc_store.get(&doc_id)
                        .and_then(|l| l.read().ok().and_then(|b| b.line_byte_range(line_0)))
                {
                    match self.ctx.doc_store.edit(&doc_id, range, &new_text) {
                        Ok(_) => edited_ok = true,
                        Err(err) if !edited_ok => edit_err = Some(err.to_string()),
                        Err(_) => {}
                    }
                }

                if let Some(err) = edit_err {
                    self.status_banner = Some(format!("Edit error: {err}"));
                } else if edited_ok {
                    for fd in &mut self.diffs {
                        if fd.resource == resource {
                            for h in &mut fd.hunks {
                                for dl in &mut h.lines {
                                    if dl.new_line == Some(line_1based) {
                                        dl.text = new_text.clone();
                                    }
                                }
                            }
                        }
                    }
                    self.status_banner = Some(format!(
                        "Edited {}:{} (press ⌘S to save to disk).",
                        self.relative_display_path(&resource.path),
                        line_1based
                    ));
                } else {
                    self.status_banner = Some("Failed to locate editable line buffer.".to_owned());
                }
            }
        }
        self.bump_generation();
        self.ctx.notify_ui(UiRefreshEvent::EditorChanged);
        cx.notify();
    }

    pub(crate) fn open_diff_resource(
        &mut self,
        resource: &ResourceId,
        line_1based: Option<usize>,
        cx: &mut Context<Self>,
    ) {
        if resource.is_local() {
            if let Err(err) = self
                .ctx
                .open_file_at_line(Path::new(&resource.path), line_1based)
            {
                self.status_banner = Some(format!("Failed to open file: {err}"));
            }
        } else {
            self.ctx
                .open_remote_resource_at_line(resource.clone(), line_1based, None);
        }
        cx.notify();
    }

    pub(crate) fn run_git_file_op(
        &mut self,
        op: GitFileOp,
        file_path: String,
        success_label: String,
        notify_docs: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(ws) = self.ctx.current_workspace() else {
            self.status_banner = Some("No active workspace for Git action.".to_owned());
            cx.notify();
            return;
        };
        if !ws.root.is_local() {
            self.status_banner = Some("Git file actions require a local workspace.".to_owned());
            cx.notify();
            return;
        }
        let repo_root = PathBuf::from(ws.root.path);
        let tokio = self.ctx.tokio_rt.clone();
        cx.spawn(async move |this, cx| {
            let res = tokio
                .spawn_blocking(move || -> Result<(), String> {
                    let paths = [file_path.as_str()];
                    match op {
                        GitFileOp::Stage => git_stage_paths(&repo_root, &paths),
                        GitFileOp::Unstage => git_unstage_paths(&repo_root, &paths),
                        GitFileOp::Discard => git_discard_paths(&repo_root, &paths),
                    }
                    .map_err(|err| err.to_string())
                })
                .await;
            let _ = this.update(cx, |view, cx| {
                match res {
                    Ok(Ok(())) => {
                        view.status_banner = Some(success_label);
                        view.refresh_git_diff();
                        view.ctx.notify_ui(UiRefreshEvent::ReviewChanged);
                        view.ctx.notify_ui(UiRefreshEvent::WorkspaceChanged);
                        if notify_docs {
                            view.ctx.notify_ui(UiRefreshEvent::EditorChanged);
                        }
                    }
                    Ok(Err(err)) => view.status_banner = Some(format!("Git action failed: {err}")),
                    Err(err) => view.status_banner = Some(format!("Git task failed: {err}")),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn switch_scope(&mut self, scope: DiffScope, cx: &mut Context<Self>) {
        if self.scope != scope {
            self.pending_jump = None;
        }
        self.scope = scope;
        self.scroll_handle.set_offset(point(px(0.0), px(0.0)));
        self.trigger_async_refresh(cx);
        cx.notify();
    }

    pub(crate) fn scroll_by_y(&self, delta_y: f32) {
        let zoom = self.ctx.zoom_level().max(0.5);
        let cur = self.scroll_handle.offset();
        let max_y: f32 = self.scroll_handle.max_offset().height.into();
        let cur_y: f32 = cur.y.into();
        let next_y = (cur_y - delta_y * zoom).clamp(-max_y.max(0.0), 0.0);
        self.scroll_handle.set_offset(point(cur.x, px(next_y)));
    }

    pub(crate) fn handle_key_down(
        &mut self,
        ev: &KeyDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mods = &ev.keystroke.modifiers;
        #[cfg(target_os = "macos")]
        let cmd = mods.platform;
        #[cfg(not(target_os = "macos"))]
        let cmd = mods.control;
        let (alt, shift, key) = (mods.alt, mods.shift, ev.keystroke.key.as_str());

        if self.context_menu.is_some() && key == "escape" {
            cx.stop_propagation();
            self.context_menu = None;
            cx.notify();
            return;
        }
        if cmd && shift && alt {
            match key {
                "enter" => {
                    cx.stop_propagation();
                    if self.note_composer.is_some() {
                        self.commit_note(cx);
                    }
                    self.send_basket_to_ai(cx);
                    return;
                }
                "c" => {
                    cx.stop_propagation();
                    self.open_note_for_active_hunk(cx);
                    return;
                }
                "b" => {
                    cx.stop_propagation();
                    self.toggle_basket_drawer(cx);
                    return;
                }
                _ => {}
            }
        }
        if self.note_input.read(cx).is_focused(window)
            || self.row_edit_input.read(cx).is_focused(window)
        {
            if cmd && !alt && !shift && key == "s" {
                cx.stop_propagation();
                self.save_all_modified(cx);
            }
            return;
        }
        if cmd && !alt && !shift {
            if key == "s" {
                cx.stop_propagation();
                self.save_all_modified(cx);
            } else if key == "c" {
                cx.stop_propagation();
                self.copy_basket_markdown(cx);
            }
            return;
        }
        if cmd || mods.control {
            return;
        }
        if alt {
            match key {
                "v" if shift => {
                    self.ensure_virtual_rows_fresh();
                    let target_fi = self
                        .hunk_anchors
                        .get(self.active_hunk_cursor)
                        .map(|a| a.file_idx)
                        .or_else(|| (!self.diffs.is_empty()).then_some(0));
                    if let Some(fi) = target_fi {
                        self.toggle_file_viewed(fi, cx);
                    }
                }
                "j" | "down" => {
                    cx.stop_propagation();
                    self.jump_next_hunk(cx);
                }
                "k" | "up" => {
                    cx.stop_propagation();
                    self.jump_prev_hunk(cx);
                }
                "m" => {
                    self.view_mode = match self.view_mode {
                        DiffViewMode::MultiDiff => DiffViewMode::EditableExcerpts,
                        DiffViewMode::EditableExcerpts => DiffViewMode::MultiDiff,
                    };
                    self.bump_generation();
                    cx.notify();
                }
                _ => {}
            }
            return;
        }

        match key {
            "]" | "f7" if !shift => self.jump_next_hunk(cx),
            "[" => self.jump_prev_hunk(cx),
            "f7" if shift => self.jump_prev_hunk(cx),
            "=" | "+" => {
                self.ensure_virtual_rows_fresh();
                if let Some(anchor) = self.hunk_anchors.get(self.active_hunk_cursor).cloned() {
                    self.expand_diff_hunk(anchor.file_idx, anchor.hunk_idx, 10, 10, cx);
                }
            }
            "tab" => {
                self.view_mode = match self.view_mode {
                    DiffViewMode::MultiDiff => DiffViewMode::EditableExcerpts,
                    DiffViewMode::EditableExcerpts => DiffViewMode::MultiDiff,
                };
                self.bump_generation();
                cx.notify();
            }
            "1" => self.switch_scope(DiffScope::Working, cx),
            "2" => self.switch_scope(DiffScope::Staged, cx),
            "3" => self.switch_scope(DiffScope::All, cx),
            "v" | "space" => {
                self.ensure_virtual_rows_fresh();
                if let Some(anchor) = self.hunk_anchors.get(self.active_hunk_cursor).cloned() {
                    if let Ok(mut basket) = self.ctx.review_basket.write() {
                        let rev = basket.toggle_reviewed(anchor.hunk_id.clone());
                        let _ = self.ctx.store.set_review_hunk_async(
                            &anchor.resource,
                            &anchor.hunk_id,
                            rev,
                        );
                    }
                    self.bump_generation();
                    cx.notify();
                }
            }
            "o" | "enter" => {
                self.ensure_virtual_rows_fresh();
                if let Some(anchor) = self.hunk_anchors.get(self.active_hunk_cursor).cloned() {
                    self.open_diff_resource(&anchor.resource, Some(anchor.new_start), cx);
                }
            }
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
                self.trigger_async_refresh(cx);
                cx.notify();
            }
            _ => {}
        }
    }
}
