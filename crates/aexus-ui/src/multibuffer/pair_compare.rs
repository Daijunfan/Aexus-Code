//! Read-only comparison of two local, materialized extension documents.
//! This view never touches the Git diff scope, review basket, or document store.

use std::fs::File;
use std::io::Read;
use std::ops::Range;
use std::path::Path;

use aexus_contract::ResourceId;
use aexus_review::{DiffLine, DiffLineKind, compute_histogram_diff};
use gpui::prelude::*;
use gpui::{
    AnyElement, ClipboardItem, Context, ListHorizontalSizingBehavior, MouseButton, ScrollStrategy,
    SharedString, UniformListScrollHandle, Window, div, uniform_list,
};

use super::MultibufferView;
use crate::actions::{NextDiffHunk, PrevDiffHunk};
use crate::components::render_scrollbar_for_uniform_list;
use crate::components::tree_row::{composite_rgba_over, ensure_wcag_contrast};
use crate::theme::{mono_font, rgba_color, sp, ui_font, zoom_from_window};

const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_LINES: usize = 200_000;
const MAX_DISPLAY_LINE_CHARS: usize = 8_192;
const ROW_HEIGHT: f32 = 22.0;

#[derive(Clone)]
struct PairRequest {
    left: String,
    right: String,
    title: Option<String>,
}

enum PairRow {
    Hunk(String),
    Line(DiffLine),
}

impl PairRow {
    fn text(&self) -> &str {
        match self {
            Self::Hunk(text) => text,
            Self::Line(line) => &line.text,
        }
    }
}

struct PairResult {
    rows: Vec<PairRow>,
    hunk_rows: Vec<usize>,
    additions: usize,
    deletions: usize,
    identical: bool,
    longest_row: usize,
}

pub(super) struct PairComparison {
    seq: u64,
    request: Option<PairRequest>,
    result: Option<Result<PairResult, String>>,
    scroll: UniformListScrollHandle,
    active_hunk: usize,
}

impl PairComparison {
    pub(super) fn new() -> Self {
        Self {
            seq: 0,
            request: None,
            result: None,
            scroll: UniformListScrollHandle::new(),
            active_hunk: 0,
        }
    }
}

fn read_text(path: &str, side: &str) -> Result<String, String> {
    let error = |err: std::io::Error| format!("{side}: cannot read {path}: {err}");
    if !Path::new(path).is_absolute() {
        return Err(format!("{side}: expected an absolute materialized file path."));
    }
    // Check before opening as well as after opening, so named pipes and other
    // non-regular path types are rejected rather than blocking a reader.
    let metadata = std::fs::metadata(path).map_err(error)?;
    if !metadata.is_file() {
        return Err(format!("{side}: not a regular file: {path}"));
    }
    let file = File::open(path).map_err(error)?;
    let metadata = file.metadata().map_err(error)?;
    if !metadata.is_file() {
        return Err(format!("{side}: not a regular file: {path}"));
    }
    if metadata.len() > MAX_FILE_BYTES {
        return Err(format!("{side}: comparison supports text files up to 8 MiB."));
    }
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(error)?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(format!("{side}: comparison supports text files up to 8 MiB."));
    }
    if bytes.contains(&0) {
        return Err(format!("{side}: binary document comparison is not supported."));
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| format!("{side}: document is not valid UTF-8 text."))?;
    if text.lines().take(MAX_LINES + 1).count() > MAX_LINES {
        return Err(format!("{side}: comparison supports up to {MAX_LINES} lines."));
    }
    Ok(text)
}

fn load_pair(request: &PairRequest) -> Result<PairResult, String> {
    let old = read_text(&request.left, "Left")?;
    let new = read_text(&request.right, "Right")?;
    let identical = old == new;
    let diff = compute_histogram_diff(&old, &new, ResourceId::local(request.right.clone()));
    let mut rows = Vec::new();
    let mut hunk_rows = Vec::with_capacity(diff.hunks.len());
    for hunk in diff.hunks {
        hunk_rows.push(rows.len());
        rows.push(PairRow::Hunk(hunk.header));
        rows.extend(hunk.lines.into_iter().map(PairRow::Line));
    }
    // Select the longest row for GPUI's horizontal measurement without rendering
    // every row. Include extra columns for tabs/CJK in the conservative estimate.
    let longest_row = rows.iter().enumerate().max_by_key(|(_, row)| {
        row.text().chars().take(MAX_DISPLAY_LINE_CHARS).map(|c| {
            if c == '\t' { 4 } else if c.is_ascii() { 1 } else { 2 }
        }).sum::<usize>()
    }).map(|(i, _)| i).unwrap_or(0);
    Ok(PairResult {
        rows,
        hunk_rows,
        additions: diff.additions,
        deletions: diff.deletions,
        identical,
        longest_row,
    })
}

fn visible_code(text: &str) -> String {
    let mut chars = text.chars();
    let mut result: String = chars.by_ref().take(MAX_DISPLAY_LINE_CHARS).collect();
    if chars.next().is_some() {
        result.push_str(" … [line display truncated; Copy diff retains text]");
    }
    result.replace('\t', "    ")
}

impl MultibufferView {
    pub(super) fn start_pair_comparison(
        &mut self,
        left: String,
        right: String,
        title: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let request = PairRequest { left, right, title };
        self.pair_comparison.seq = self.pair_comparison.seq.wrapping_add(1);
        let seq = self.pair_comparison.seq;
        self.pair_comparison.request = Some(request.clone());
        self.pair_comparison.result = None;
        self.pair_comparison.scroll = UniformListScrollHandle::new();
        self.pair_comparison.active_hunk = 0;
        let runtime = self.ctx.tokio_rt.clone();
        cx.spawn(async move |this, cx| {
            let result = runtime.spawn_blocking(move || load_pair(&request)).await
                .unwrap_or_else(|err| Err(format!("Comparison failed: {err}")));
            let _ = this.update(cx, |view, cx| {
                if view.pair_comparison.seq == seq {
                    view.pair_comparison.result = Some(result);
                    cx.notify();
                }
            });
        }).detach();
    }

    fn copy_pair_diff(&self, cx: &mut Context<Self>) {
        let (Some(request), Some(Ok(result))) = (
            self.pair_comparison.request.as_ref(), self.pair_comparison.result.as_ref()
        ) else { return; };
        let mut output = format!("--- {}\n+++ {}\n", request.left, request.right);
        for row in &result.rows {
            match row {
                PairRow::Hunk(header) => output.push_str(header),
                PairRow::Line(line) => {
                    output.push(match line.kind {
                        DiffLineKind::Added => '+',
                        DiffLineKind::Removed => '-',
                        DiffLineKind::Context => ' ',
                    });
                    output.push_str(&line.text);
                }
            }
            output.push('\n');
        }
        cx.write_to_clipboard(ClipboardItem::new_string(output));
    }

    fn jump_pair_hunk(&mut self, next: bool, cx: &mut Context<Self>) {
        let Some(Ok(result)) = self.pair_comparison.result.as_ref() else { return; };
        let count = result.hunk_rows.len();
        if count == 0 {
            return;
        }
        let current = self.pair_comparison.active_hunk.min(count - 1);
        let index = if next {
            (current + 1) % count
        } else {
            (current + count - 1) % count
        };
        self.pair_comparison.active_hunk = index;
        self.pair_comparison.scroll.scroll_to_item_strict(
            result.hunk_rows[index], ScrollStrategy::Top,
        );
        cx.notify();
    }

    pub(super) fn render_pair_comparison(&mut self, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        let theme = self.ctx.theme();
        let mut root = div()
            .id("pair-comparison-root")
            .debug_selector(|| "pair-comparison-root".to_owned())
            .track_focus(&self.focus_handle)
            .on_action(cx.listener(|this, _: &NextDiffHunk, _, cx| {
                cx.stop_propagation();
                this.jump_pair_hunk(true, cx);
            }))
            .on_action(cx.listener(|this, _: &PrevDiffHunk, _, cx| {
                cx.stop_propagation();
                this.jump_pair_hunk(false, cx);
            }))
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, _| {
                window.focus(&this.focus_handle);
            }))
            .font(ui_font())
            .size_full()
            .min_h_0()
            .flex()
            .flex_col()
            .bg(rgba_color(theme.editor_bg));

        let Some(request) = self.pair_comparison.request.as_ref() else {
            let empty_fg = ensure_wcag_contrast(theme.text_muted, theme.editor_bg, 4.55);
            return root.child(div().p(sp(16.0)).text_color(rgba_color(empty_fg))
                .child("No file comparison selected. Open a comparison from the Agent extension."))
                .into_any_element();
        };
        let title = request.title.as_deref().filter(|s| !s.trim().is_empty())
            .unwrap_or("Compare two files");
        let ready = matches!(self.pair_comparison.result.as_ref(), Some(Ok(result)) if !result.rows.is_empty());
        let hdr_del_fg = ensure_wcag_contrast(theme.diff.deleted_fg, theme.sidebar_bg, 4.65);
        let hdr_add_fg = ensure_wcag_contrast(theme.diff.added_fg, theme.sidebar_bg, 4.65);
        let hdr_muted = ensure_wcag_contrast(theme.text_muted, theme.sidebar_bg, 4.55);
        let hdr_err = ensure_wcag_contrast(theme.status_error, theme.sidebar_bg, 4.65);
        let mut header = div()
            .flex().flex_col().flex_shrink_0()
            .gap(sp(4.0)).px(sp(12.0)).py(sp(8.0))
            .bg(rgba_color(theme.sidebar_bg))
            .border_b_1().border_color(rgba_color(theme.border_subtle))
            .child(div().text_size(sp(15.0)).text_color(rgba_color(theme.text_primary))
                .child(SharedString::from(title.to_owned())))
            .child(div().text_size(sp(11.0)).text_color(rgba_color(hdr_del_fg))
                .child(SharedString::from(format!("LEFT  −  {}", request.left))))
            .child(div().text_size(sp(11.0)).text_color(rgba_color(hdr_add_fg))
                .child(SharedString::from(format!("RIGHT  +  {}", request.right))));
        let info = match self.pair_comparison.result.as_ref() {
            None => "Reading both files…".to_owned(),
            Some(Err(err)) => err.clone(),
            Some(Ok(result)) if result.identical => "Files are identical.".to_owned(),
            Some(Ok(result)) if result.rows.is_empty() =>
                "Files differ at byte level; no line-level changes were produced.".to_owned(),
            Some(Ok(result)) => format!("+{}  −{}  ·  {} hunks  ·  Read-only unified diff",
                result.additions, result.deletions, result.hunk_rows.len()),
        };
        let mut tools = div().flex().flex_wrap().items_center().justify_between().gap(sp(8.0))
            .text_size(sp(11.0))
            .text_color(rgba_color(if matches!(self.pair_comparison.result.as_ref(), Some(Err(_))) {
                hdr_err
            } else { hdr_muted }))
            .child(div().flex_1().min_w_0().child(SharedString::from(info)));
        if ready {
            let nav = div().flex().flex_wrap().items_center().max_w_full().gap(sp(4.0))
                .child(div().id("pair-prev-hunk").cursor_pointer().px(sp(6.0)).py(sp(4.0))
                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                    .on_click(cx.listener(|this, _, _, cx| this.jump_pair_hunk(false, cx)))
                    .child("↑ Previous"))
                .child(div().id("pair-next-hunk").cursor_pointer().px(sp(6.0)).py(sp(4.0))
                    .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                    .on_click(cx.listener(|this, _, _, cx| this.jump_pair_hunk(true, cx)))
                    .child("↓ Next"));
            tools = tools.child(nav).child(div().id("pair-copy-diff").flex_shrink_0()
                .px(sp(8.0)).py(sp(4.0)).cursor_pointer()
                .text_color(rgba_color(theme.text_primary))
                .hover(|s| s.bg(rgba_color(theme.list_hover_bg)))
                .on_click(cx.listener(|this, _, _, cx| this.copy_pair_diff(cx)))
                .child("Copy diff"));
        }
        header = header.child(tools);
        root = root.child(header);

        if let Some(Ok(result)) = self.pair_comparison.result.as_ref()
            && !result.rows.is_empty()
        {
            let count = result.rows.len();
            let widest = result.longest_row;
            let list = uniform_list("pair-comparison-lines", count,
                cx.processor(|this, range: Range<usize>, _window: &mut Window, _cx|
                    this.render_pair_rows(range)))
                .track_scroll(self.pair_comparison.scroll.clone())
                .with_width_from_item(Some(widest))
                .with_horizontal_sizing_behavior(ListHorizontalSizingBehavior::Unconstrained)
                .size_full().flex_1().min_h_0();
            let scrollbar = render_scrollbar_for_uniform_list(
                theme, &self.pair_comparison.scroll, count,
                ROW_HEIGHT * zoom_from_window(window).max(0.5),
                f32::from(window.bounds().size.height),
            );
            root = root.child(div().relative().flex_1().min_h_0().w_full()
                .flex().flex_col().overflow_hidden().child(list).child(scrollbar));
        }
        root.into_any_element()
    }

    fn render_pair_rows(&self, range: Range<usize>) -> Vec<AnyElement> {
        let Some(Ok(result)) = self.pair_comparison.result.as_ref() else {
            return Vec::new();
        };
        let theme = self.ctx.theme();
        let eff_hunk_bg = composite_rgba_over(theme.diff.hunk_header_bg, theme.editor_bg);
        let hunk_fg = ensure_wcag_contrast(theme.diff.hunk_header_fg, eff_hunk_bg, 4.65);
        let eff_add_bg = composite_rgba_over(theme.diff.added_bg, theme.editor_bg);
        let eff_del_bg = composite_rgba_over(theme.diff.deleted_bg, theme.editor_bg);
        range.filter_map(|index| {
            let row = result.rows.get(index)?;
            let base = div().w_full().h(sp(ROW_HEIGHT)).flex().items_center()
                .font(mono_font()).text_size(sp(12.0)).whitespace_nowrap();
            Some(match row {
                PairRow::Hunk(header) => base
                    .bg(rgba_color(eff_hunk_bg))
                    .text_color(rgba_color(hunk_fg))
                    .px(sp(12.0)).child(SharedString::from(header.clone()))
                    .into_any_element(),
                PairRow::Line(line) => {
                    let (bg, raw_fg, marker) = match line.kind {
                        DiffLineKind::Added => (eff_add_bg, theme.diff.added_fg, "+"),
                        DiffLineKind::Removed => (eff_del_bg, theme.diff.deleted_fg, "−"),
                        DiffLineKind::Context => (theme.editor_bg, theme.text_primary, " "),
                    };
                    let fg = ensure_wcag_contrast(raw_fg, bg, 4.55);
                    let num_fg = ensure_wcag_contrast(theme.line_number_fg, bg, 4.55);
                    let number = |value: Option<usize>| {
                        div().w(sp(56.0)).flex_shrink_0().px(sp(6.0))
                            .text_color(rgba_color(num_fg))
                            .child(SharedString::from(value.map(|n| n.to_string()).unwrap_or_default()))
                    };
                    base.bg(rgba_color(bg)).text_color(rgba_color(fg))
                        .child(number(line.old_line))
                        .child(number(line.new_line))
                        .child(div().w(sp(20.0)).flex_shrink_0().child(marker))
                        .child(div().flex_shrink_0().pr(sp(12.0))
                            .child(SharedString::from(visible_code(&line.text))))
                        .into_any_element()
                }
            })
        }).collect()
    }
}
