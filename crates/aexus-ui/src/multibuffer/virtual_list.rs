//! Virtualized row types, dynamic 4K/5K-safe viewport windowing (PERF-03),
//! and single-`StyledText` syntax + intraline diff rendering via `aexus_doc::lex_line_spans`.

use std::ops::Range;
use std::sync::Arc;

use aexus_contract::{DocumentId, HunkId, ResourceId, ReviewNote};
use aexus_design::{ColorRgba, SyntaxPalette, ThemeTokens};
use aexus_doc::{HighlightScope, lex_line_spans};
use aexus_review::{DiffLineKind, FileChangeKind, InlineDiffSpan};
use gpui::prelude::*;
use gpui::{AnyElement, HighlightStyle, Hsla, Pixels, SharedString, StyledText, div, px};

use crate::components::tree_row::{
    composite_rgba_over, ensure_wcag_contrast, snap_px_f32, snap_scaled_px,
};
use crate::theme::hsla_color;
use crate::ui_utils::clamp_char_boundary;

/// Physical Retina pixel-grid snapping helper for `MultibufferView` row `y` heights and slot `x` widths.
#[derive(Clone, Copy, Debug)]
pub(crate) struct RowGrid {
    pub(crate) zoom: f32,
    pub(crate) scale: f32,
    pub(crate) row_h: Pixels,
}

impl RowGrid {
    #[inline]
    pub(crate) fn new(zoom: f32, scale: f32, row_h: Pixels) -> Self {
        Self {
            zoom: if zoom.is_finite() {
                zoom.clamp(0.5, 3.0)
            } else {
                1.0
            },
            scale: if scale.is_finite() && scale > 0.25 {
                scale
            } else {
                1.0
            },
            row_h,
        }
    }

    #[inline]
    pub(crate) fn snap(self, base_px: f32) -> Pixels {
        snap_scaled_px(base_px, self.zoom, self.scale)
    }

    #[inline]
    pub(crate) fn snap_raw(self, raw_px: f32) -> Pixels {
        px(snap_px_f32(raw_px, self.scale))
    }
}

pub(crate) const DIFF_TOOLBAR_HEIGHT_PX: f32 = 32.0;
pub(crate) const STICKY_HEADER_HEIGHT_PX: f32 = 28.0;
pub(crate) const FILE_HEADER_HEIGHT_PX: f32 = 28.0;
pub(crate) const HUNK_HEADER_HEIGHT_PX: f32 = 24.0;
pub(crate) const SEPARATOR_ROW_HEIGHT_PX: f32 = 22.0;
pub(crate) const CODE_ROW_HEIGHT_PX: f32 = 20.0;
pub(crate) const ANCHORED_NOTE_HEIGHT_PX: f32 = 26.0;
pub(crate) const INLINE_COMPOSER_HEIGHT_PX: f32 = 66.0;
pub(crate) const NOTICE_ROW_HEIGHT_PX: f32 = 28.0;

pub(crate) const KEYBOARD_SCROLL_STEP_PX: f32 = 60.0;
pub(crate) const KEYBOARD_PAGE_STEP_PX: f32 = 340.0;
pub(crate) const VIRTUAL_OVERSCAN_ROWS: usize = 6;
pub(crate) const VIRTUAL_BUCKET_QUANTUM: usize = 4;
const MIN_VIRTUAL_ROW_HEIGHT_PX: f32 = CODE_ROW_HEIGHT_PX;

/// Cached contiguous syntax foreground runs for a single line (`byte_range`, `ColorRgba`).
pub(crate) type SyntaxRuns = Arc<[(Range<usize>, ColorRgba)]>;

/// Display mode for `MultibufferView`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffViewMode {
    MultiDiff,
    EditableExcerpts,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum EditTarget {
    MultibufferRow(usize),
    DirectFileLine {
        resource: ResourceId,
        line_1based: usize,
    },
}

#[derive(Clone, Debug)]
pub(crate) struct NoteComposerTarget {
    pub(crate) resource: ResourceId,
    pub(crate) hunk_id: Option<HunkId>,
    pub(crate) line_1based: usize,
}

#[derive(Clone, Debug)]
pub(crate) struct HunkAnchor {
    pub(crate) file_idx: usize,
    pub(crate) hunk_idx: usize,
    pub(crate) offset_y: f32,
    pub(crate) resource: ResourceId,
    pub(crate) hunk_id: HunkId,
    pub(crate) new_start: usize,
}

#[derive(Clone, Debug)]
pub(crate) struct StickyFileSummary {
    pub(crate) file_idx: usize,
    pub(crate) resource: ResourceId,
    pub(crate) rel_path: String,
    pub(crate) old_rel_path: Option<String>,
    pub(crate) change_kind: FileChangeKind,
    pub(crate) additions: usize,
    pub(crate) deletions: usize,
    pub(crate) viewed: bool,
    pub(crate) collapsed: bool,
    pub(crate) dirty_in_docs: bool,
    pub(crate) first_line: Option<usize>,
}

#[derive(Clone, Debug)]
pub(crate) enum StickyHeaderKind {
    Diff(StickyFileSummary),
    Excerpt {
        v_idx: usize,
        document_id: DocumentId,
        resource: ResourceId,
        rel_path: String,
        dirty: bool,
        revision: u64,
        excerpt_count: usize,
        collapsed: bool,
    },
}

impl StickyHeaderKind {
    pub(crate) fn is_collapsed(&self) -> bool {
        match self {
            Self::Diff(s) => s.collapsed,
            Self::Excerpt { collapsed, .. } => *collapsed,
        }
    }

    pub(crate) fn bucket_id(&self) -> usize {
        match self {
            Self::Diff(s) => s.file_idx,
            Self::Excerpt { v_idx, .. } => *v_idx,
        }
    }
}

/// Flat virtualized display row with deterministic logical height for O(log N) viewport slicing.
#[derive(Clone, Debug)]
pub(crate) enum VirtualRow {
    DiffFileHeader(StickyFileSummary),
    DiffBinaryOrEmpty {
        is_binary: bool,
        change_kind: FileChangeKind,
    },
    DiffHunkHeader {
        file_idx: usize,
        hunk_idx: usize,
        global_hunk_ordinal: usize,
        resource: ResourceId,
        hunk_id: HunkId,
        header: String,
        reviewed: bool,
        can_expand_up: bool,
        can_expand_down: bool,
        note_line: usize,
    },
    DiffCodeLine {
        file_idx: usize,
        hunk_idx: usize,
        line_idx: usize,
        resource: ResourceId,
        hunk_id: HunkId,
        kind: DiffLineKind,
        old_line: Option<usize>,
        new_line: Option<usize>,
        text: String,
        spans: Vec<InlineDiffSpan>,
    },
    ExcerptFileHeader {
        document_id: DocumentId,
        resource: ResourceId,
        rel_path: String,
        dirty: bool,
        revision: u64,
        excerpt_count: usize,
        collapsed: bool,
    },
    ExcerptSeparator {
        row_idx: usize,
        skipped_lines: usize,
    },
    ExcerptCodeLine {
        row_idx: usize,
        resource: ResourceId,
        doc_line: usize,
        text: String,
    },
    AnchoredNote {
        note: ReviewNote,
    },
    InlineNoteComposer {
        rel_path: String,
        line_1based: usize,
    },
}

impl VirtualRow {
    #[inline]
    pub(crate) fn height_px(&self) -> f32 {
        match self {
            Self::DiffFileHeader(_) | Self::ExcerptFileHeader { .. } => FILE_HEADER_HEIGHT_PX,
            Self::DiffBinaryOrEmpty { .. } => NOTICE_ROW_HEIGHT_PX,
            Self::DiffHunkHeader { .. } => HUNK_HEADER_HEIGHT_PX,
            Self::ExcerptSeparator { .. } => SEPARATOR_ROW_HEIGHT_PX,
            Self::DiffCodeLine { .. } | Self::ExcerptCodeLine { .. } => CODE_ROW_HEIGHT_PX,
            Self::AnchoredNote { .. } => ANCHORED_NOTE_HEIGHT_PX,
            Self::InlineNoteComposer { .. } => INLINE_COMPOSER_HEIGHT_PX,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct VirtualCacheKey {
    pub(crate) generation: u64,
    pub(crate) mode: DiffViewMode,
    pub(crate) reviewed_count: usize,
    pub(crate) notes_count: usize,
    pub(crate) mb_row_count: usize,
    pub(crate) mb_rev_sum: u64,
    pub(crate) has_composer: bool,
}

/// Computes the `[first, last)` virtualized row window dynamically sized to any viewport height
/// (`720p`, `1080p`, `4K`, `5K`, `8K`, `80%..=150%` zoom) — zero hardcoded 1080px / 64-row clip!
pub(crate) fn compute_virtual_row_window(
    row_offsets_y: &[f32],
    count: usize,
    scroll_top_y: f32,
    viewport_h: f32,
) -> (usize, usize) {
    if count == 0 || row_offsets_y.len() <= count {
        return (0, 0);
    }
    let scroll_y = scroll_top_y.max(0.0);
    let raw_first = row_offsets_y[1..=count]
        .partition_point(|&bottom_y| bottom_y <= scroll_y)
        .min(count.saturating_sub(1));
    let quantized_first = (raw_first / VIRTUAL_BUCKET_QUANTUM) * VIRTUAL_BUCKET_QUANTUM;
    let first = quantized_first.saturating_sub(VIRTUAL_OVERSCAN_ROWS);

    let effective_vh = viewport_h.max(240.0);
    let bottom_target = scroll_y + effective_vh;
    let raw_last = row_offsets_y[..count]
        .partition_point(|&top_y| top_y < bottom_target)
        .min(count);

    let dynamic_cap = ((effective_vh / MIN_VIRTUAL_ROW_HEIGHT_PX).ceil() as usize)
        .saturating_add(2 * VIRTUAL_OVERSCAN_ROWS)
        .saturating_add(VIRTUAL_BUCKET_QUANTUM);
    let uncapped_last = raw_last.saturating_add(VIRTUAL_OVERSCAN_ROWS).min(count);
    let last = uncapped_last.min(first.saturating_add(dynamic_cap));
    (first, last.max(first))
}

#[inline]
pub(crate) fn highlight_scope_color(
    scope: HighlightScope,
    syn: &SyntaxPalette,
    default_fg: ColorRgba,
) -> ColorRgba {
    let c = match scope {
        HighlightScope::Keyword => syn.keyword,
        HighlightScope::String | HighlightScope::Code => syn.string,
        HighlightScope::Type => syn.type_name,
        HighlightScope::Function | HighlightScope::Link => syn.function,
        HighlightScope::Comment => syn.comment,
        HighlightScope::Number => syn.number,
        HighlightScope::Operator => syn.operator,
        HighlightScope::Property => syn.property,
        HighlightScope::Constant => syn.constant,
        HighlightScope::Punctuation => syn.punctuation,
        HighlightScope::Variable => syn.variable,
        HighlightScope::Attribute | HighlightScope::Emphasis => syn.attribute,
        HighlightScope::Heading | HighlightScope::Strong => syn.keyword_storage,
    };
    if c.a() == 0 { default_fg } else { c }
}

/// Lexes a single code line via `aexus_doc::lex_line_spans` and fills gaps with `default_fg`.
pub(crate) fn lex_contiguous_syntax_runs(
    line: &str,
    path_or_lang: &str,
    syn: &SyntaxPalette,
    default_fg: ColorRgba,
) -> Vec<(Range<usize>, ColorRgba)> {
    let len = line.len();
    if len == 0 {
        return Vec::new();
    }
    let spans = lex_line_spans(line, 0, path_or_lang);
    let mut out: Vec<(Range<usize>, ColorRgba)> = Vec::with_capacity(spans.len() * 2 + 1);
    let mut cur = 0usize;

    let push_run =
        |runs: &mut Vec<(Range<usize>, ColorRgba)>, range: Range<usize>, color: ColorRgba| {
            if range.start >= range.end {
                return;
            }
            if let Some(last) = runs.last_mut()
                && last.1 == color
                && last.0.end == range.start
            {
                last.0.end = range.end;
            } else {
                runs.push((range, color));
            }
        };

    for span in spans {
        let start = clamp_char_boundary(line, span.byte_range.start);
        let end = clamp_char_boundary(line, span.byte_range.end);
        if start > cur {
            push_run(&mut out, cur..start, default_fg);
        }
        let s = start.max(cur);
        if end > s {
            push_run(
                &mut out,
                s..end,
                highlight_scope_color(span.scope, syn, default_fg),
            );
            cur = end;
        }
    }
    if cur < len {
        push_run(&mut out, cur..len, default_fg);
    }
    if out.is_empty() {
        out.push((0..len, default_fg));
    }
    out
}

/// Merges syntax foreground runs and intraline diff highlights into strictly ascending,
/// UTF-8 char-boundary-aligned `(Range<usize>, HighlightStyle)` runs for ONE `StyledText`.
#[allow(dead_code)]
pub(crate) fn build_line_highlight_runs(
    text: &str,
    syntax_runs: &[(Range<usize>, ColorRgba)],
    intraline: &[InlineDiffSpan],
    emph_bg: Hsla,
    default_fg: ColorRgba,
) -> Vec<(Range<usize>, HighlightStyle)> {
    let len = text.len();
    if len == 0 {
        return Vec::new();
    }
    let fallback_syn = [(0..len, default_fg)];
    let syn_slice = if syntax_runs.is_empty() {
        &fallback_syn[..]
    } else {
        syntax_runs
    };
    let fallback_intra = [InlineDiffSpan {
        byte_range: 0..len,
        emphasized: false,
    }];
    let intra_slice = if intraline.is_empty() {
        &fallback_intra[..]
    } else {
        intraline
    };

    let mut merged: Vec<(Range<usize>, ColorRgba, bool)> = Vec::with_capacity(syn_slice.len() + 4);
    let (mut si, mut ii, mut cur) = (0usize, 0usize, 0usize);

    while cur < len {
        while si + 1 < syn_slice.len() && syn_slice[si].0.end <= cur {
            si += 1;
        }
        while ii + 1 < intra_slice.len() && intra_slice[ii].byte_range.end <= cur {
            ii += 1;
        }
        let (ref s_range, s_fg) = syn_slice[si];
        let ir = &intra_slice[ii];
        let fg = if cur >= s_range.start && cur < s_range.end {
            s_fg
        } else {
            default_fg
        };
        let emph = ir.emphasized && cur >= ir.byte_range.start && cur < ir.byte_range.end;

        let s_next = if cur < s_range.start {
            s_range.start
        } else if cur < s_range.end {
            s_range.end
        } else {
            len
        };
        let i_next = if cur < ir.byte_range.start {
            ir.byte_range.start
        } else if cur < ir.byte_range.end {
            ir.byte_range.end
        } else {
            len
        };
        let mut next = clamp_char_boundary(text, s_next.min(i_next).min(len));
        if next <= cur {
            next = text[cur..]
                .chars()
                .next()
                .map(|c| cur + c.len_utf8())
                .unwrap_or(len);
        }

        if let Some(last) = merged.last_mut()
            && last.1 == fg
            && last.2 == emph
            && last.0.end == cur
        {
            last.0.end = next;
        } else {
            merged.push((cur..next, fg, emph));
        }
        cur = next;
    }

    merged
        .into_iter()
        .map(|(range, fg, emph)| {
            (
                range,
                HighlightStyle {
                    color: Some(hsla_color(fg)),
                    background_color: emph.then_some(emph_bg),
                    ..Default::default()
                },
            )
        })
        .collect()
}

/// Merges syntax foreground runs and intraline diff highlights while enforcing WCAG >= 4.55:1
/// contrast for every token against both `base_row_bg` and `emph_overlay_bg` composited over `base_row_bg`.
pub(crate) fn build_line_highlight_runs_rgba_on_bg(
    text: &str,
    syntax_runs: &[(Range<usize>, ColorRgba)],
    intraline: &[InlineDiffSpan],
    base_row_bg: ColorRgba,
    emph_overlay_bg: ColorRgba,
    default_fg: ColorRgba,
) -> Vec<(Range<usize>, ColorRgba, ColorRgba, bool)> {
    let len = text.len();
    if len == 0 {
        return Vec::new();
    }
    let base_bg = ColorRgba::from_rgb(base_row_bg.to_rgb_u32());
    let emph_effective_bg = composite_rgba_over(emph_overlay_bg, base_bg);
    let fallback_syn = [(0..len, default_fg)];
    let syn_slice = if syntax_runs.is_empty() {
        &fallback_syn[..]
    } else {
        syntax_runs
    };
    let fallback_intra = [InlineDiffSpan {
        byte_range: 0..len,
        emphasized: false,
    }];
    let intra_slice = if intraline.is_empty() {
        &fallback_intra[..]
    } else {
        intraline
    };

    let mut merged: Vec<(Range<usize>, ColorRgba, ColorRgba, bool)> =
        Vec::with_capacity(syn_slice.len() + 4);
    let (mut si, mut ii, mut cur) = (0usize, 0usize, 0usize);

    while cur < len {
        while si + 1 < syn_slice.len() && syn_slice[si].0.end <= cur {
            si += 1;
        }
        while ii + 1 < intra_slice.len() && intra_slice[ii].byte_range.end <= cur {
            ii += 1;
        }
        let (ref s_range, s_fg) = syn_slice[si];
        let ir = &intra_slice[ii];
        let raw_fg = if cur >= s_range.start && cur < s_range.end {
            s_fg
        } else {
            default_fg
        };
        let emph = ir.emphasized && cur >= ir.byte_range.start && cur < ir.byte_range.end;
        let target_bg = if emph { emph_effective_bg } else { base_bg };
        let fg = ensure_wcag_contrast(raw_fg, target_bg, 4.55);

        let s_next = if cur < s_range.start {
            s_range.start
        } else if cur < s_range.end {
            s_range.end
        } else {
            len
        };
        let i_next = if cur < ir.byte_range.start {
            ir.byte_range.start
        } else if cur < ir.byte_range.end {
            ir.byte_range.end
        } else {
            len
        };
        let mut next = clamp_char_boundary(text, s_next.min(i_next).min(len));
        if next <= cur {
            next = text[cur..]
                .chars()
                .next()
                .map(|c| cur + c.len_utf8())
                .unwrap_or(len);
        }

        if let Some(last) = merged.last_mut()
            && last.1 == fg
            && last.3 == emph
            && last.0.end == cur
        {
            last.0.end = next;
        } else {
            merged.push((cur..next, fg, target_bg, emph));
        }
        cur = next;
    }

    merged
}

/// Renders an entire diff/code line using ONE GPUI `StyledText` element (~30× fewer DOM nodes).
#[allow(dead_code)]
pub(crate) fn render_syntax_and_intraline_code(
    text: &str,
    syntax_runs: &[(Range<usize>, ColorRgba)],
    intraline: &[InlineDiffSpan],
    emph_bg: Hsla,
    theme: &ThemeTokens,
) -> AnyElement {
    if text.is_empty() {
        return div().min_w_0().flex_1().into_any_element();
    }
    let highlights =
        build_line_highlight_runs(text, syntax_runs, intraline, emph_bg, theme.text_primary);
    div()
        .min_w_0()
        .flex_1()
        .overflow_hidden()
        .whitespace_nowrap()
        .child(StyledText::new(SharedString::from(text.to_owned())).with_highlights(highlights))
        .into_any_element()
}

/// Renders a diff/code line with WCAG >= 4.55:1 contrast guaranteed on both `base_row_bg`
/// and `emph_overlay_bg` (eliminating unreadable blue/green/red syntax tokens on diff rows).
pub(crate) fn render_syntax_and_intraline_code_on_bg(
    text: &str,
    syntax_runs: &[(Range<usize>, ColorRgba)],
    intraline: &[InlineDiffSpan],
    base_row_bg: ColorRgba,
    emph_overlay_bg: ColorRgba,
    theme: &ThemeTokens,
) -> AnyElement {
    if text.is_empty() {
        return div().min_w_0().flex_1().into_any_element();
    }
    let emph_hsla = hsla_color(emph_overlay_bg);
    let highlights: Vec<(Range<usize>, HighlightStyle)> = build_line_highlight_runs_rgba_on_bg(
        text,
        syntax_runs,
        intraline,
        base_row_bg,
        emph_overlay_bg,
        theme.text_primary,
    )
    .into_iter()
    .map(|(range, fg, _bg, emph)| {
        (
            range,
            HighlightStyle {
                color: Some(hsla_color(fg)),
                background_color: emph.then_some(emph_hsla),
                ..Default::default()
            },
        )
    })
    .collect();
    div()
        .min_w_0()
        .flex_1()
        .overflow_hidden()
        .whitespace_nowrap()
        .child(StyledText::new(SharedString::from(text.to_owned())).with_highlights(highlights))
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_syntax_tokens_meet_wcag_4_5_contrast_on_added_deleted_and_intraline_bgs() {
        let sample = r#"pub const MAX_RETRY: usize = 42; // blue keyword + comment + string "ok""#;
        let intra = vec![
            InlineDiffSpan {
                byte_range: 0..20,
                emphasized: true,
            },
            InlineDiffSpan {
                byte_range: 20..sample.len(),
                emphasized: false,
            },
        ];
        for theme in [ThemeTokens::dark(), ThemeTokens::light()] {
            let syn = lex_contiguous_syntax_runs(sample, "lib.rs", &theme.syntax, theme.text_primary);
            for (row_bg, emph_bg) in [
                (
                    composite_rgba_over(theme.diff.added_bg, theme.editor_bg),
                    theme.diff.inline_added_bg,
                ),
                (
                    composite_rgba_over(theme.diff.deleted_bg, theme.editor_bg),
                    theme.diff.inline_deleted_bg,
                ),
                (theme.editor_bg, theme.editor_bg),
            ] {
                let runs = build_line_highlight_runs_rgba_on_bg(
                    sample,
                    &syn,
                    &intra,
                    row_bg,
                    emph_bg,
                    theme.text_primary,
                );
                for (r, fg, eff_bg, _) in runs {
                    let ratio = fg.contrast_ratio(eff_bg);
                    assert!(
                        ratio >= 4.5,
                        "diff token {:?} ({}) failed contrast on {}: {ratio:.2}:1",
                        &sample[r],
                        fg.to_hex(),
                        eff_bg.to_hex()
                    );
                }
            }
        }
    }

    #[test]
    fn dynamic_virtual_row_window_covers_4k_and_5k_without_clipping() {
        let count = 10_000usize;
        let offsets: Vec<f32> = (0..=count)
            .map(|i| (i as f32) * CODE_ROW_HEIGHT_PX)
            .collect();
        let total_h = *offsets.last().unwrap();

        for viewport_h in [720.0_f32, 1080.0, 2160.0, 2880.0, 4320.0] {
            for scroll_y in [0.0_f32, 850.0, 50_000.0, 194_000.0] {
                let (first, last) =
                    compute_virtual_row_window(&offsets, count, scroll_y, viewport_h);
                let mounted = last - first;
                let expected_min = ((viewport_h / CODE_ROW_HEIGHT_PX).ceil() as usize)
                    .min(count.saturating_sub(first));
                assert!(mounted >= expected_min, "4K/5K clip at vh={viewport_h}");
                let top_spacer = offsets[first];
                let bottom_spacer = total_h - offsets[last];
                assert!(
                    (top_spacer + (mounted as f32) * CODE_ROW_HEIGHT_PX + bottom_spacer - total_h)
                        .abs()
                        < 0.01
                );
            }
        }
    }

    #[test]
    fn single_styled_text_highlights_cover_utf8_cjk_and_intraline_cleanly() {
        let theme = ThemeTokens::dark();
        let line = r#"pub fn greet(name: &str) { let s = "你好 world"; } // note"#;
        let syn_runs =
            lex_contiguous_syntax_runs(line, "main.rs", &theme.syntax, theme.text_primary);
        assert_eq!(syn_runs.first().unwrap().0.start, 0);
        assert_eq!(syn_runs.last().unwrap().0.end, line.len());
        let hi_start = line.find("你好").unwrap();
        let hi_end = hi_start + "你好".len();
        let intra = vec![
            InlineDiffSpan {
                byte_range: 0..hi_start,
                emphasized: false,
            },
            InlineDiffSpan {
                byte_range: hi_start..hi_end,
                emphasized: true,
            },
            InlineDiffSpan {
                byte_range: hi_end..line.len(),
                emphasized: false,
            },
        ];
        let emph_bg = hsla_color(theme.diff.inline_added_bg);
        let highlights =
            build_line_highlight_runs(line, &syn_runs, &intra, emph_bg, theme.text_primary);
        assert_eq!(highlights.first().unwrap().0.start, 0);
        assert_eq!(highlights.last().unwrap().0.end, line.len());
        assert!(
            highlights
                .iter()
                .any(|(r, st)| r == &(hi_start..hi_end) && st.background_color == Some(emph_bg))
        );
    }
}
