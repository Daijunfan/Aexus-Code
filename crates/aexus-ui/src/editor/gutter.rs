//! Async Git gutter diff computation & native VS Code gutter mark / indent-guide helpers.
//!
//! PERF-01 / PERF-02 compliant:
//! - Clones O(1) `buf.rope().clone()` into a background task (ZERO UI-thread `buf.text()`!).
//! - Loads committed `HEAD` content asynchronously via `aexus_fs::git::git_head_file_content_async`
//!   (ZERO `Command::new("git")` in `aexus-ui`!).
//! - Renders native VS Code `3px` green added bars, `3px` blue modified bars, and crisp red
//!   right-pointing deletion triangles.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use aexus_contract::{DocumentId, ResourceId};
use aexus_doc::TextBuffer;
use aexus_fs::git::{GitHeadBaseline, git_head_baseline_for_file, git_head_file_content_async};
use aexus_review::compute_histogram_diff_with_context;
use gpui::{
    AsyncApp, Bounds, Context, PathBuilder, Pixels, Rgba, Window, fill, point, px, rgba, size,
};

use super::EditorView;
use crate::components::tree_row::snap_px_f32;

/// Per-line Git diff gutter indicator (0-based line index).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum GitGutterMark {
    Added,
    Modified,
    DeletedAbove,
    DeletedBelow,
}

const MAX_GIT_DIFF_BYTES: usize = 2_000_000;

/// Walks upward from `file_path`'s parent directory to locate the enclosing Git worktree root
/// (directory containing `.git` folder or worktree `.git` file) using pure filesystem checks.
fn find_git_worktree_root(file_path: &Path) -> Option<PathBuf> {
    let mut current = file_path.parent()?;
    loop {
        if current.join(".git").exists() {
            return Some(current.to_path_buf());
        }
        current = current.parent()?;
    }
}

/// Fetches the `HEAD` baseline asynchronously via `aexus_fs::git::git_head_file_content_async`
/// (with `git_head_baseline_for_file` fallback to classify `.gitignore`d vs untracked files).
async fn fetch_git_head_baseline_async(file_path: PathBuf) -> GitHeadBaseline {
    let Some(repo_root) = find_git_worktree_root(&file_path) else {
        return GitHeadBaseline::NotInRepo;
    };
    let canon_root = std::fs::canonicalize(&repo_root).unwrap_or(repo_root);
    let canon_file = std::fs::canonicalize(&file_path).unwrap_or_else(|_| file_path.clone());
    if let Ok(rel) = canon_file.strip_prefix(&canon_root)
        && let Ok(Some(head_text)) =
            git_head_file_content_async(canon_root, rel.to_path_buf()).await
    {
        return GitHeadBaseline::Tracked(head_text);
    }
    // Distinguish untracked vs `.gitignore`d / unborn repo off-thread via `aexus_fs::git`.
    tokio::task::spawn_blocking(move || git_head_baseline_for_file(&file_path))
        .await
        .unwrap_or(GitHeadBaseline::NotInRepo)
}

/// Computes per-line Git gutter marks (`Added`, `Modified`, `DeletedAbove`, `DeletedBelow`)
/// by diffing in-memory `current_text` against `baseline` using Histogram diff with 0 context.
pub(super) fn compute_git_gutter_marks_from_baseline(
    baseline: &GitHeadBaseline,
    current_text: &str,
) -> BTreeMap<usize, GitGutterMark> {
    let mut marks = BTreeMap::new();
    match baseline {
        GitHeadBaseline::NotInRepo => marks,
        GitHeadBaseline::Untracked => {
            if current_text.is_empty() {
                return marks;
            }
            let line_count = current_text.lines().count().min(50_000);
            for ln in 0..line_count {
                marks.insert(ln, GitGutterMark::Added);
            }
            marks
        }
        GitHeadBaseline::Tracked(head_text) => {
            let norm_head: Cow<'_, str> = if head_text.contains('\r') {
                Cow::Owned(head_text.replace("\r\n", "\n"))
            } else {
                Cow::Borrowed(head_text.as_str())
            };
            let norm_cur: Cow<'_, str> = if current_text.contains('\r') {
                Cow::Owned(current_text.replace("\r\n", "\n"))
            } else {
                Cow::Borrowed(current_text)
            };
            if norm_head == norm_cur {
                return marks;
            }
            let diff = compute_histogram_diff_with_context(
                norm_head.as_ref(),
                norm_cur.as_ref(),
                ResourceId::local("buffer"),
                0,
            );
            for hunk in diff.hunks {
                if hunk.old_lines == 0 && hunk.new_lines > 0 {
                    let start0 = hunk.new_start.saturating_sub(1);
                    for ln in start0..(start0 + hunk.new_lines) {
                        marks.insert(ln, GitGutterMark::Added);
                    }
                } else if hunk.old_lines > 0 && hunk.new_lines == 0 {
                    if hunk.new_start == 0 {
                        marks.insert(0, GitGutterMark::DeletedAbove);
                    } else {
                        marks.insert(hunk.new_start - 1, GitGutterMark::DeletedBelow);
                    }
                } else if hunk.old_lines > 0 && hunk.new_lines > 0 {
                    let start0 = hunk.new_start.saturating_sub(1);
                    for ln in start0..(start0 + hunk.new_lines) {
                        marks.insert(ln, GitGutterMark::Modified);
                    }
                }
            }
            marks
        }
    }
}

/// Paints a native VS Code Git gutter indicator: `3px` green added bar, `3px` blue modified bar,
/// or a crisp right-pointing red deletion triangle at the top/bottom edge of the line.
#[allow(clippy::too_many_arguments)]
pub(super) fn paint_git_gutter_mark(
    window: &mut Window,
    mark: GitGutterMark,
    bar_x: Pixels,
    y: Pixels,
    line_h: Pixels,
    zoom: f32,
    scale: f32,
    is_dark: bool,
) {
    let bar_w = px(snap_px_f32((3.0 * zoom).max(2.0), scale).max(2.0));
    let git_added: Rgba = rgba(0x2EA043FF);
    let git_modified: Rgba = if is_dark {
        rgba(0x0078D4FF)
    } else {
        rgba(0x005FB8FF)
    };
    let git_deleted: Rgba = rgba(0xF85149FF);

    match mark {
        GitGutterMark::Added => {
            window.paint_quad(fill(
                Bounds::new(point(bar_x, y), size(bar_w, line_h)),
                git_added,
            ));
        }
        GitGutterMark::Modified => {
            window.paint_quad(fill(
                Bounds::new(point(bar_x, y), size(bar_w, line_h)),
                git_modified,
            ));
        }
        GitGutterMark::DeletedAbove => {
            let tri_w = px((5.0 * zoom).max(4.0));
            let tri_h = px((6.0 * zoom).max(5.0));
            let mut pb = PathBuilder::fill();
            pb.move_to(point(bar_x, y));
            pb.line_to(point(bar_x + tri_w, y + tri_h * 0.5));
            pb.line_to(point(bar_x, y + tri_h));
            pb.close();
            if let Ok(path) = pb.build() {
                window.paint_path(path, git_deleted);
            }
        }
        GitGutterMark::DeletedBelow => {
            let tri_w = px((5.0 * zoom).max(4.0));
            let tri_h = px((6.0 * zoom).max(5.0));
            let top_y = y + line_h - tri_h;
            let mut pb = PathBuilder::fill();
            pb.move_to(point(bar_x, top_y));
            pb.line_to(point(bar_x + tri_w, top_y + tri_h * 0.5));
            pb.line_to(point(bar_x, y + line_h));
            pb.close();
            if let Ok(path) = pb.build() {
                window.paint_path(path, git_deleted);
            }
        }
    }
}

#[inline]
pub(super) fn line_leading_visual_cols(text: &str, tab_width: usize) -> (usize, bool) {
    let mut cols = 0_usize;
    let tw = tab_width.max(1);
    for b in text.bytes() {
        match b {
            b' ' => cols += 1,
            b'\t' => cols = ((cols / tw) + 1) * tw,
            b'\r' | b'\n' => return (cols, true),
            _ => return (cols, false),
        }
    }
    (cols, true)
}

/// Computes visual leading indentation columns for visible lines `[start_line..end_line)`,
/// inheriting enclosing block indent across blank lines like VS Code indent guides.
pub(super) fn compute_visible_indent_cols(
    buf: &TextBuffer,
    start_line: usize,
    end_line: usize,
    total_lines: usize,
    tab_width: usize,
) -> Vec<usize> {
    let count = end_line.saturating_sub(start_line);
    let mut out = Vec::with_capacity(count);
    let mut last_nonblank_cols = 0_usize;

    for back in 1..=16_usize {
        if start_line < back {
            break;
        }
        if let Some(txt) = buf.line_text(start_line - back) {
            let (cols, blank) = line_leading_visual_cols(&txt, tab_width);
            if !blank {
                last_nonblank_cols = cols;
                break;
            }
        }
    }

    let mut raw: Vec<(usize, bool)> = Vec::with_capacity(count);
    for ln in start_line..end_line {
        let (cols, blank) = buf
            .line_text(ln)
            .map(|t| line_leading_visual_cols(&t, tab_width))
            .unwrap_or((0, true));
        raw.push((cols, blank));
    }

    for i in 0..count {
        let (cols, blank) = raw[i];
        if !blank {
            last_nonblank_cols = cols;
            out.push(cols);
        } else {
            let mut next_cols = 0_usize;
            let mut found = false;
            for &(nc, nb) in &raw[(i + 1)..] {
                if !nb {
                    next_cols = nc;
                    found = true;
                    break;
                }
            }
            if !found {
                let limit = (end_line + 12).min(total_lines);
                for ln in end_line..limit {
                    if let Some(txt) = buf.line_text(ln) {
                        let (nc, nb) = line_leading_visual_cols(&txt, tab_width);
                        if !nb {
                            next_cols = nc;
                            break;
                        }
                    }
                }
            }
            out.push(last_nonblank_cols.min(next_cols));
        }
    }
    out
}

/// Computes the active indentation guide `(active_col, scope_start_line, scope_end_line)`
/// strictly scoped to the enclosing block around `caret_line`.
pub(super) fn compute_active_indent_scope(
    buf: &TextBuffer,
    visible_indents: &[usize],
    start_line: usize,
    end_line: usize,
    total_lines: usize,
    caret_line: usize,
    step_cols: usize,
) -> Option<(usize, usize, usize)> {
    let step = step_cols.max(1);
    if visible_indents.is_empty() || end_line <= start_line {
        return None;
    }

    let indent_at = |ln: usize| -> usize {
        if ln >= start_line && ln < end_line {
            visible_indents[ln - start_line]
        } else {
            buf.line_text(ln)
                .map(|t| line_leading_visual_cols(&t, step).0)
                .unwrap_or(0)
        }
    };

    let caret_indent = indent_at(caret_line);

    let mut next_nonblank: Option<(usize, usize)> = None;
    for ln in (caret_line + 1)..(caret_line + 5).min(total_lines) {
        if let Some(txt) = buf.line_text(ln) {
            let (cols, blank) = line_leading_visual_cols(&txt, step);
            if !blank {
                next_nonblank = Some((ln, cols));
                break;
            }
        }
    }
    if let Some((child_ln, child_cols)) = next_nonblank
        && child_cols > caret_indent
        && child_cols >= step
    {
        let active_col = (caret_indent / step) * step;
        let scope_start = child_ln;
        let mut scope_end = child_ln;
        while scope_end + 1 < end_line.max(child_ln + 1).min(total_lines)
            && indent_at(scope_end + 1) > active_col
        {
            scope_end += 1;
            if scope_end - scope_start >= 256 {
                break;
            }
        }
        return Some((active_col, scope_start, scope_end));
    }

    if caret_indent >= step {
        let active_col = ((caret_indent - 1) / step) * step;
        let mut scope_start = caret_line;
        while scope_start > start_line && indent_at(scope_start - 1) > active_col {
            scope_start -= 1;
        }
        let mut scope_end = caret_line;
        while scope_end + 1 < end_line && indent_at(scope_end + 1) > active_col {
            scope_end += 1;
        }
        return Some((active_col, scope_start, scope_end));
    }

    let is_closer = buf
        .line_text(caret_line)
        .is_some_and(|t| matches!(t.trim_start().as_bytes().first(), Some(b'}' | b']' | b')')));
    if is_closer && caret_line > 0 {
        let mut prev_nonblank: Option<(usize, usize)> = None;
        for back in 1..=4_usize {
            if caret_line < back {
                break;
            }
            let ln = caret_line - back;
            if let Some(txt) = buf.line_text(ln) {
                let (cols, blank) = line_leading_visual_cols(&txt, step);
                if !blank {
                    prev_nonblank = Some((ln, cols));
                    break;
                }
            }
        }
        if let Some((body_ln, body_cols)) = prev_nonblank
            && body_cols > caret_indent
            && body_cols >= step
        {
            let active_col = (caret_indent / step) * step;
            let mut scope_start = body_ln;
            while scope_start > start_line && indent_at(scope_start - 1) > active_col {
                scope_start -= 1;
            }
            return Some((active_col, scope_start, body_ln));
        }
    }

    None
}

impl EditorView {
    pub(super) fn refresh_git_gutter_if_needed(
        &mut self,
        doc_id: &DocumentId,
        doc_path: &str,
        doc_rev: u64,
        is_local: bool,
        cx: &mut Context<Self>,
    ) {
        let save_epoch = self.git_save_epoch;
        let baseline_key = (doc_id.clone(), doc_path.to_owned(), save_epoch);
        let switched_doc = self
            .git_baseline_key
            .as_ref()
            .is_some_and(|(prev_id, prev_path, _)| prev_id != doc_id || prev_path != doc_path);
        if switched_doc {
            self.git_head_baseline = None;
            self.git_gutter_key = None;
            self.git_gutter_marks = Arc::new(BTreeMap::new());
        }

        if !is_local || doc_path.is_empty() {
            self.git_baseline_key = Some(baseline_key);
            self.git_head_baseline = Some(Arc::new(GitHeadBaseline::NotInRepo));
            self.git_gutter_key = Some((doc_id.clone(), doc_rev, save_epoch));
            if !self.git_gutter_marks.is_empty() {
                self.git_gutter_marks = Arc::new(BTreeMap::new());
            }
            return;
        }

        // Step 1: Load/refresh cached HEAD baseline asynchronously via `aexus_fs::git`.
        if self.git_baseline_key.as_ref() != Some(&baseline_key) {
            self.git_baseline_key = Some(baseline_key.clone());
            let path_buf = PathBuf::from(doc_path);
            let tokio = self.ctx.tokio_rt.clone();
            let doc_id_clone = doc_id.clone();
            cx.spawn(async move |this, cx: &mut AsyncApp| {
                let baseline = tokio
                    .spawn(fetch_git_head_baseline_async(path_buf))
                    .await
                    .unwrap_or(GitHeadBaseline::NotInRepo);
                let _ = this.update(cx, |view, cx| {
                    if view.git_baseline_key.as_ref() == Some(&baseline_key) {
                        view.git_head_baseline = Some(Arc::new(baseline));
                        view.git_gutter_key = None;
                        if let Some(buf_lock) = view.ctx.doc_store.get(&doc_id_clone)
                            && let Ok(buf) = buf_lock.read()
                        {
                            let cur_rev = buf.revision().0;
                            let cur_path = buf.resource().path.clone();
                            let cur_local = buf.resource().is_local();
                            drop(buf);
                            view.refresh_git_gutter_if_needed(
                                &doc_id_clone,
                                &cur_path,
                                cur_rev,
                                cur_local,
                                cx,
                            );
                        }
                    }
                });
            })
            .detach();
            return;
        }

        // Step 2: Clone O(1) `Rope` handle into background diff task (ZERO UI-thread `buf.text()`!).
        let Some(baseline) = self.git_head_baseline.clone() else {
            return;
        };
        let gutter_key = (doc_id.clone(), doc_rev, save_epoch);
        if self.git_gutter_key.as_ref() == Some(&gutter_key) {
            return;
        }
        self.git_gutter_key = Some(gutter_key.clone());

        if matches!(*baseline, GitHeadBaseline::NotInRepo) {
            if !self.git_gutter_marks.is_empty() {
                self.git_gutter_marks = Arc::new(BTreeMap::new());
                cx.notify();
            }
            return;
        }

        let Some(rope_snapshot) = self.ctx.doc_store.get(doc_id).and_then(|lock| {
            lock.read()
                .ok()
                .and_then(|b| (b.len_bytes() <= MAX_GIT_DIFF_BYTES).then(|| b.rope().clone()))
        }) else {
            return;
        };

        let tokio = self.ctx.tokio_rt.clone();
        cx.spawn(async move |this, cx: &mut AsyncApp| {
            let marks = tokio
                .spawn_blocking(move || {
                    let current_text = rope_snapshot.to_string();
                    compute_git_gutter_marks_from_baseline(&baseline, &current_text)
                })
                .await
                .unwrap_or_default();
            let _ = this.update(cx, |view, cx| {
                if view.git_gutter_key.as_ref() == Some(&gutter_key) {
                    view.git_gutter_marks = Arc::new(marks);
                    cx.notify();
                }
            });
        })
        .detach();
    }
}
