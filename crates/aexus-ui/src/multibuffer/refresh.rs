//! Asynchronous local & remote SSH Git diff collection, virtual row projection, and syntax caching.

use std::sync::Arc;

use aexus_contract::{DiffScope, ExcerptSliceRequest, ReviewNote};
use aexus_design::ThemeTokens;
use aexus_doc::DocumentStore;
use aexus_review::{
    DEFAULT_MAX_REMOTE_DIFF_FILES, DiffLineKind, FileChangeKind, MultibufferRow,
    MultibufferSession, RemoteGitExecOutput, collect_git_diff, collect_remote_git_diff_with,
    compute_hunk_intraline_map,
};
use gpui::{Context, point, px};

use super::MultibufferView;
use super::virtual_list::{
    DiffViewMode, HunkAnchor, StickyFileSummary, SyntaxRuns, VirtualCacheKey, VirtualRow,
    lex_contiguous_syntax_runs,
};

/// Opens a [`MultibufferSession`] backed by a dedicated, isolated [`DocumentStore`] so viewing
/// `Multi-Diff (Changes)` NEVER inserts tabs into the global workspace `WorkbenchContext::doc_store`
/// (`R2-2`). Any file ALREADY open and dirty in `dirty_overrides` mirrors its unsaved text into
/// the isolated store without mutating `workspace_docs`.
pub(crate) fn open_isolated_multibuffer_session(
    dirty_overrides: &[(aexus_contract::ResourceId, String)],
    requests: &[ExcerptSliceRequest],
) -> Option<MultibufferSession> {
    if requests.is_empty() {
        return None;
    }
    let isolated_docs = DocumentStore::new_isolated();
    for (res, dirty_text) in dirty_overrides {
        if !requests.iter().any(|r| &r.resource == res) {
            continue;
        }
        if let Ok(doc_id) = isolated_docs.open_local(&res.path) {
            let old_len = isolated_docs
                .get(&doc_id)
                .and_then(|l| l.read().ok().map(|b| b.len_bytes()))
                .unwrap_or(0);
            let _ = isolated_docs.edit(&doc_id, 0..old_len, dirty_text);
        } else {
            isolated_docs.open_with_content(res.clone(), dirty_text.clone());
        }
    }
    MultibufferSession::open(isolated_docs, requests).ok()
}

impl MultibufferView {
    pub(crate) fn cached_syntax_runs(
        &self,
        path_or_lang: &str,
        text: &str,
        theme: &ThemeTokens,
    ) -> SyntaxRuns {
        let mut h = 0xcbf29ce484222325_u64;
        for b in path_or_lang.as_bytes() {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        h ^= 0xff;
        h = h.wrapping_mul(0x100000001b3);
        for b in text.as_bytes() {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        let key = (h, theme.appearance.is_dark());
        if let Some(hit) = self.syntax_line_cache.borrow_mut().get_promote(&key) {
            return Arc::clone(hit);
        }
        let runs: SyntaxRuns =
            lex_contiguous_syntax_runs(text, path_or_lang, &theme.syntax, theme.text_primary)
                .into();
        self.syntax_line_cache
            .borrow_mut()
            .insert(key, Arc::clone(&runs));
        runs
    }

    pub(crate) fn relative_display_path(&self, full_path: &str) -> String {
        if let Some(ws) = self.ctx.current_workspace() {
            let root = ws.root.path.trim_end_matches('/');
            if let Some(rel) = full_path.strip_prefix(root).and_then(|s| s.strip_prefix('/'))
                && !rel.is_empty()
            {
                return rel.to_owned();
            }
        }
        full_path.to_owned()
    }

    pub(crate) fn split_dir_and_name(rel_path: &str) -> (Option<String>, String) {
        if let Some((dir, name)) = rel_path.rsplit_once('/') {
            (Some(format!("{dir}/")), name.to_owned())
        } else {
            (None, rel_path.to_owned())
        }
    }

    fn accept_refresh_result(&mut self, req_seq: u64, cx: &mut Context<Self>) -> bool {
        if self.refresh_seq != req_seq {
            return false;
        }
        self.refresh_in_flight = false;
        let still_current = self.refresh_origin.as_ref().is_some_and(|(root, scope)| {
            *scope == self.scope && self.ctx.current_workspace().is_some_and(|ws| &ws.root == root)
        });
        if !still_current {
            self.diffs.clear();
            self.pending_async_refresh = true;
            self.bump_generation();
            cx.notify();
            return false;
        }
        true
    }

    pub(crate) fn trigger_async_refresh(&mut self, cx: &mut Context<Self>) {
        self.pending_async_refresh = false;
        self.refresh_seq = self.refresh_seq.wrapping_add(1);
        let req_seq = self.refresh_seq;
        let scope = self.scope;

        let Some(ws) = self.ctx.current_workspace() else {
            self.refresh_in_flight = false;
            self.refresh_origin = None;
            self.diffs.clear();
            self.status_banner = Some("No active workspace for Git diff.".to_owned());
            self.bump_generation();
            return;
        };

        let origin = (ws.root.clone(), scope);
        if self.refresh_origin.as_ref() != Some(&origin) {
            // Never present rows from a different scope or workspace under the new tab.
            self.diffs.clear();
            self.context_menu = None;
            self.active_hunk_cursor = 0;
            self.scroll_handle.set_offset(point(px(0.0), px(0.0)));
            self.bump_generation();
        }
        self.refresh_origin = Some(origin);
        self.refresh_in_flight = true;
        self.status_banner = Some("Loading changes…".to_owned());

        if !ws.root.is_local() {
            self.trigger_remote_diff_refresh(ws.root, scope, req_seq, cx);
            return;
        }

        let explicit_jump = self.pending_jump.is_some();
        let (has_external_mb, focus_resource_hint) = self
            .ctx
            .multibuffer
            .read()
            .ok()
            .and_then(|g| {
                g.as_ref().map(|s| {
                    let sig = (s.excerpts().len(), s.rows().len());
                    let is_ext = self.auto_mb_signature != Some(sig);
                    let single_res = if !explicit_jump && is_ext && s.file_order().len() == 1 {
                        s.excerpts().first().map(|e| e.resource.clone())
                    } else {
                        None
                    };
                    (is_ext, single_res)
                })
            })
            .unwrap_or((false, None));

        let repo_path = ws.root.path.clone();
        // Snapshot in-memory text ONLY for files that are ALREADY open & dirty in `ctx.doc_store`
        // so `MultibufferSession::open` uses a dedicated isolated `DocumentStore` and NEVER floods
        // workspace editor tabs (`R2-2`).
        let dirty_overrides: Vec<(aexus_contract::ResourceId, String)> = self
            .ctx
            .doc_store
            .tabs_snapshot()
            .iter()
            .filter(|t| t.dirty && t.resource.is_local())
            .filter_map(|t| {
                let lock = self.ctx.doc_store.get(&t.document_id)?;
                let text = lock.read().ok()?.text();
                Some((t.resource.clone(), text))
            })
            .collect();
        let tokio_handle = self.ctx.tokio_rt.clone();
        let focus_hint_bg = focus_resource_hint.clone();

        cx.spawn(async move |this, cx| {
            let bg_res = tokio_handle
                .spawn_blocking(move || {
                    let mut effective_scope = scope;
                    let mut diffs = collect_git_diff(&repo_path, effective_scope)?;
                    if let Some(ref target_res) = focus_hint_bg
                        && !diffs.iter().any(|d| &d.resource == target_res)
                        && effective_scope != DiffScope::All
                    {
                        effective_scope = DiffScope::All;
                        diffs = collect_git_diff(&repo_path, effective_scope)?;
                    }
                    let mut requests = Vec::new();
                    for fd in &diffs {
                        if fd.is_binary || fd.change_kind == FileChangeKind::Deleted {
                            continue;
                        }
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
                    let mb_session =
                        open_isolated_multibuffer_session(&dirty_overrides, &requests);
                    Ok::<_, aexus_review::DiffError>((effective_scope, diffs, mb_session))
                })
                .await;

            let _ = this.update(cx, |view, cx| {
                if !view.accept_refresh_result(req_seq, cx) {
                    return;
                }
                match bg_res {
                    Ok(Ok((effective_scope, diffs, mb_session))) => {
                        view.scope = effective_scope;
                        if let Some((_, loaded_scope)) = view.refresh_origin.as_mut() {
                            *loaded_scope = effective_scope;
                        }
                        if !has_external_mb || focus_resource_hint.is_some() {
                            view.auto_mb_signature = mb_session
                                .as_ref()
                                .map(|s| (s.excerpts().len(), s.rows().len()));
                            if let Ok(mut mb) = view.ctx.multibuffer.write() {
                                *mb = mb_session;
                            }
                        }
                        let file_count = diffs.len();
                        let hunk_count: usize = diffs.iter().map(|d| d.hunks.len()).sum();
                        let add_total: usize = diffs.iter().map(|d| d.additions).sum();
                        let del_total: usize = diffs.iter().map(|d| d.deletions).sum();
                        view.diffs = diffs;
                        if view.active_hunk_cursor >= hunk_count {
                            view.active_hunk_cursor = 0;
                        }
                        view.status_banner = (file_count > 0).then(|| {
                            format!(
                                "{file_count} file(s) · {hunk_count} hunk(s) · +{add_total} −{del_total}"
                            )
                        });
                        view.bump_generation();
                        let explicit_jump = view.pending_jump.is_some();
                        view.try_apply_pending_jump();
                        if !explicit_jump && let Some(ref target_res) = focus_resource_hint {
                            view.scroll_to_resource(target_res);
                        }
                    }
                    Ok(Err(err)) => {
                        view.diffs.clear();
                        view.status_banner = Some(format!("Git diff unavailable: {err}"));
                        view.bump_generation();
                    }
                    Err(join_err) => {
                        view.status_banner = Some(format!("Git diff task error: {join_err}"));
                        view.bump_generation();
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn trigger_remote_diff_refresh(
        &mut self,
        remote_root: aexus_contract::ResourceId,
        scope: DiffScope,
        req_seq: u64,
        cx: &mut Context<Self>,
    ) {
        let remote = Arc::clone(&self.ctx.remote_service);
        let tokio_handle = self.ctx.tokio_rt.clone();
        let host_label = remote_root.host.to_string();
        self.status_banner = Some(format!("Fetching remote Git diff on {host_label}…"));
        cx.spawn(async move |this, cx| {
            let remote_res = tokio_handle
                .spawn(async move {
                    collect_remote_git_diff_with(
                        &remote_root,
                        scope,
                        DEFAULT_MAX_REMOTE_DIFF_FILES,
                        |host, cmd, cwd, timeout| {
                            let svc = Arc::clone(&remote);
                            async move {
                                svc.exec(&host, &cmd, cwd.as_deref(), timeout)
                                    .await
                                    .map(|out| RemoteGitExecOutput {
                                        exit_code: out.exit_code,
                                        stdout: out.stdout,
                                        stderr: out.stderr,
                                    })
                                    .map_err(|err| err.to_string())
                            }
                        },
                        |res| {
                            let svc = Arc::clone(&remote);
                            async move { svc.read_text(&res).await.map_err(|err| err.to_string()) }
                        },
                    )
                    .await
                })
                .await;
            let _ = this.update(cx, |view, cx| {
                if !view.accept_refresh_result(req_seq, cx) {
                    return;
                }
                match remote_res {
                    Ok(Ok(diffs)) => {
                        let file_count = diffs.len();
                        let hunk_count: usize = diffs.iter().map(|d| d.hunks.len()).sum();
                        let add_total: usize = diffs.iter().map(|d| d.additions).sum();
                        let del_total: usize = diffs.iter().map(|d| d.deletions).sum();
                        view.diffs = diffs;
                        if view.active_hunk_cursor >= hunk_count {
                            view.active_hunk_cursor = 0;
                        }
                        view.status_banner = (file_count > 0).then(|| {
                            format!(
                                "SSH {host_label} · {file_count} file(s) · {hunk_count} hunk(s) · +{add_total} −{del_total}"
                            )
                        });
                    }
                    Ok(Err(err)) => {
                        view.diffs.clear();
                        view.status_banner = Some(format!("Remote Git diff unavailable: {err}"));
                    }
                    Err(join_err) => {
                        view.status_banner =
                            Some(format!("Remote Git diff task error: {join_err}"));
                    }
                }
                view.bump_generation();
                view.try_apply_pending_jump();
                cx.notify();
            });
        })
        .detach();
    }

    fn scroll_to_resource(&mut self, target_res: &aexus_contract::ResourceId) {
        self.collapsed_files.remove(&target_res.path);
        self.bump_generation();
        self.ensure_virtual_rows_fresh();
        if let Some((idx, _)) =
            self.virtual_rows.iter().enumerate().find(
                |(_, r)| matches!(r, VirtualRow::DiffFileHeader(s) if &s.resource == target_res),
            )
        {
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
            .find(|(_, a)| &a.resource == target_res)
        {
            self.active_hunk_cursor = h_ord;
        }
    }

    pub(crate) fn ensure_virtual_rows_fresh(&mut self) {
        let (reviewed_count, notes_count) = self
            .ctx
            .review_basket
            .read()
            .map(|b| (b.reviewed_count(), b.list_notes().len()))
            .unwrap_or((0, 0));
        let (mb_row_count, mb_rev_sum) = self
            .ctx
            .multibuffer
            .read()
            .ok()
            .and_then(|g| {
                g.as_ref().map(|s| {
                    let rev_sum: u64 = s
                        .rows()
                        .iter()
                        .filter_map(|r| match r {
                            MultibufferRow::FileHeader { revision, .. } => Some(revision.0),
                            _ => None,
                        })
                        .sum();
                    (s.rows().len(), rev_sum)
                })
            })
            .unwrap_or((0, 0));

        let key = VirtualCacheKey {
            generation: self.generation,
            mode: self.view_mode,
            reviewed_count,
            notes_count,
            mb_row_count,
            mb_rev_sum,
            has_composer: self.note_composer.is_some(),
        };
        if self.cached_key == Some(key) {
            return;
        }

        let notes_snapshot: Vec<ReviewNote> = self
            .ctx
            .review_basket
            .read()
            .map(|b| b.list_notes().to_vec())
            .unwrap_or_default();
        let mut rows = Vec::new();
        let mut anchors = Vec::new();

        match self.view_mode {
            DiffViewMode::MultiDiff => self.populate_diff_rows(&notes_snapshot, &mut rows),
            DiffViewMode::EditableExcerpts => {
                self.populate_excerpt_rows(&notes_snapshot, &mut rows)
            }
        }

        let mut offsets = Vec::with_capacity(rows.len() + 1);
        let mut acc_y = 0.0f32;
        for row in &rows {
            offsets.push(acc_y);
            if let VirtualRow::DiffHunkHeader {
                file_idx,
                hunk_idx,
                resource,
                hunk_id,
                note_line,
                ..
            } = row
            {
                anchors.push(HunkAnchor {
                    file_idx: *file_idx,
                    hunk_idx: *hunk_idx,
                    offset_y: acc_y,
                    resource: resource.clone(),
                    hunk_id: hunk_id.clone(),
                    new_start: *note_line,
                });
            }
            acc_y += row.height_px();
        }
        offsets.push(acc_y);

        self.virtual_rows = rows;
        self.row_offsets_y = offsets;
        self.total_virtual_height = acc_y;
        self.hunk_anchors = anchors;
        if self.hunk_anchors.is_empty() {
            self.active_hunk_cursor = 0;
        } else if self.active_hunk_cursor >= self.hunk_anchors.len() {
            self.active_hunk_cursor = self.hunk_anchors.len() - 1;
        }
        self.cached_key = Some(key);
    }

    fn populate_diff_rows(&self, notes_snapshot: &[ReviewNote], rows: &mut Vec<VirtualRow>) {
        let basket = self.ctx.review_basket.read().ok();
        let mut global_hunk_ord = 0usize;
        for (file_idx, fd) in self.diffs.iter().enumerate() {
            let rel_path = self.relative_display_path(&fd.resource.path);
            let old_rel_path = fd
                .old_path
                .as_deref()
                .map(|p| self.relative_display_path(p))
                .filter(|p| p != &rel_path);
            let collapsed = self.collapsed_files.contains(&fd.resource.path);
            let viewed = basket.as_ref().is_some_and(|b| b.is_file_reviewed(fd));
            let dirty_in_open = self
                .ctx
                .doc_store
                .find_by_resource(&fd.resource)
                .and_then(|id| self.ctx.doc_store.get(&id))
                .and_then(|l| l.read().ok().map(|b| b.is_dirty()))
                .unwrap_or(false);
            let dirty_in_mb = self
                .ctx
                .multibuffer
                .read()
                .ok()
                .and_then(|g| {
                    let s = g.as_ref()?;
                    let id = s.store().find_by_resource(&fd.resource)?;
                    s.store()
                        .get(&id)
                        .and_then(|l| l.read().ok().map(|b| b.is_dirty()))
                })
                .unwrap_or(false);
            let dirty_in_docs = dirty_in_open || dirty_in_mb;
            let first_line = fd.hunks.first().map(|h| h.new_start.max(1));

            rows.push(VirtualRow::DiffFileHeader(StickyFileSummary {
                file_idx,
                resource: fd.resource.clone(),
                rel_path: rel_path.clone(),
                old_rel_path,
                change_kind: fd.change_kind,
                additions: fd.additions,
                deletions: fd.deletions,
                viewed,
                collapsed,
                dirty_in_docs,
                first_line,
            }));
            if collapsed {
                continue;
            }
            if fd.is_binary || fd.hunks.is_empty() {
                rows.push(VirtualRow::DiffBinaryOrEmpty {
                    is_binary: fd.is_binary,
                    change_kind: fd.change_kind,
                });
                continue;
            }

            let total_hunks_in_file = fd.hunks.len();
            for (hunk_idx, hunk) in fd.hunks.iter().enumerate() {
                let cur_ord = global_hunk_ord;
                global_hunk_ord += 1;
                let reviewed = basket
                    .as_ref()
                    .is_some_and(|b| b.is_reviewed(&hunk.hunk_id));
                let can_expand_up = if hunk_idx == 0 {
                    hunk.old_start > 1 || hunk.new_start > 1
                } else {
                    let prev = &fd.hunks[hunk_idx - 1];
                    hunk.new_start > prev.new_start + prev.new_lines
                };
                let can_expand_down = !matches!(
                    fd.change_kind,
                    FileChangeKind::Deleted | FileChangeKind::Added | FileChangeKind::Untracked
                ) || hunk_idx + 1 < total_hunks_in_file;
                let note_line = hunk.new_start.max(hunk.old_start).max(1);

                rows.push(VirtualRow::DiffHunkHeader {
                    file_idx,
                    hunk_idx,
                    global_hunk_ordinal: cur_ord,
                    resource: fd.resource.clone(),
                    hunk_id: hunk.hunk_id.clone(),
                    header: hunk.header.clone(),
                    reviewed,
                    can_expand_up,
                    can_expand_down,
                    note_line,
                });

                let intraline_map = compute_hunk_intraline_map(hunk);
                let mut composer_emitted = false;
                for (line_idx, dl) in hunk.lines.iter().enumerate() {
                    let spans = intraline_map.get(line_idx).cloned().unwrap_or_default();
                    rows.push(VirtualRow::DiffCodeLine {
                        file_idx,
                        hunk_idx,
                        line_idx,
                        resource: fd.resource.clone(),
                        hunk_id: hunk.hunk_id.clone(),
                        kind: dl.kind,
                        old_line: dl.old_line,
                        new_line: dl.new_line,
                        text: dl.text.clone(),
                        spans,
                    });
                    let match_line = dl.new_line.or((dl.kind == DiffLineKind::Removed)
                        .then_some(dl.old_line)
                        .flatten());
                    if let Some(ln) = match_line {
                        for note in notes_snapshot {
                            if note.resource == fd.resource
                                && note.line == ln
                                && (dl.new_line.is_some()
                                    || !hunk.lines.iter().any(|o| o.new_line == Some(ln)))
                            {
                                rows.push(VirtualRow::AnchoredNote { note: note.clone() });
                            }
                        }
                        if !composer_emitted
                            && let Some(ref comp) = self.note_composer
                            && comp.resource == fd.resource
                            && comp.line_1based == ln
                            && (comp.hunk_id.is_none()
                                || comp.hunk_id.as_ref() == Some(&hunk.hunk_id))
                        {
                            composer_emitted = true;
                            rows.push(VirtualRow::InlineNoteComposer {
                                rel_path: rel_path.clone(),
                                line_1based: comp.line_1based,
                            });
                        }
                    }
                }
                if !composer_emitted
                    && let Some(ref comp) = self.note_composer
                    && comp.resource == fd.resource
                    && comp.hunk_id.as_ref() == Some(&hunk.hunk_id)
                {
                    rows.push(VirtualRow::InlineNoteComposer {
                        rel_path: rel_path.clone(),
                        line_1based: comp.line_1based,
                    });
                }
            }
        }
    }

    fn populate_excerpt_rows(&self, notes_snapshot: &[ReviewNote], rows: &mut Vec<VirtualRow>) {
        let mb_rows: Vec<MultibufferRow> = self
            .ctx
            .multibuffer
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.rows().to_vec()))
            .unwrap_or_default();
        let mut current_collapsed = false;
        for (row_idx, row) in mb_rows.into_iter().enumerate() {
            match row {
                MultibufferRow::FileHeader {
                    document_id,
                    resource,
                    dirty,
                    revision,
                    excerpt_count,
                } => {
                    let rel_path = self.relative_display_path(&resource.path);
                    current_collapsed = self.collapsed_files.contains(&resource.path);
                    rows.push(VirtualRow::ExcerptFileHeader {
                        document_id,
                        resource,
                        rel_path,
                        dirty,
                        revision: revision.0,
                        excerpt_count,
                        collapsed: current_collapsed,
                    });
                }
                MultibufferRow::Separator { skipped_lines, .. } if !current_collapsed => {
                    rows.push(VirtualRow::ExcerptSeparator {
                        row_idx,
                        skipped_lines,
                    });
                }
                MultibufferRow::ExcerptLine {
                    resource,
                    doc_line,
                    text,
                    ..
                } if !current_collapsed => {
                    let line_1based = doc_line + 1;
                    let rel_path = self.relative_display_path(&resource.path);
                    rows.push(VirtualRow::ExcerptCodeLine {
                        row_idx,
                        resource: resource.clone(),
                        doc_line,
                        text,
                    });
                    for note in notes_snapshot {
                        if note.resource == resource && note.line == line_1based {
                            rows.push(VirtualRow::AnchoredNote { note: note.clone() });
                        }
                    }
                    if let Some(ref comp) = self.note_composer
                        && comp.resource == resource
                        && comp.line_1based == line_1based
                    {
                        rows.push(VirtualRow::InlineNoteComposer {
                            rel_path,
                            line_1based,
                        });
                    }
                }
                _ => {}
            }
        }
    }
}
