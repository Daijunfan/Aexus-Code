//! Histogram diff computation (`imara-diff`), content-anchored `HunkId` generation,
//! and interactive hunk context expansion with automatic touching-hunk merging.

use std::collections::HashMap;

use aexus_contract::{HunkId, ResourceId};
use imara_diff::{Algorithm, Diff, InternedInput};

use super::{DEFAULT_DIFF_CONTEXT_LINES, DiffHunk, DiffLine, DiffLineKind, FileChangeKind, FileDiff};

/// Compute a Histogram diff between `old_text` and `new_text` using `imara-diff`
/// with default unified context (3 lines) and deterministic content-hashed `HunkId`s.
pub fn compute_histogram_diff(old_text: &str, new_text: &str, resource: ResourceId) -> FileDiff {
    compute_histogram_diff_with_context(old_text, new_text, resource, DEFAULT_DIFF_CONTEXT_LINES)
}

/// Compute a Histogram diff with a configurable number of surrounding context lines.
pub fn compute_histogram_diff_with_context(
    old_text: &str,
    new_text: &str,
    resource: ResourceId,
    context_lines: usize,
) -> FileDiff {
    let change_kind = if old_text.is_empty() && !new_text.is_empty() {
        FileChangeKind::Added
    } else if !old_text.is_empty() && new_text.is_empty() {
        FileChangeKind::Deleted
    } else {
        FileChangeKind::Modified
    };

    if old_text == new_text {
        return FileDiff {
            resource,
            old_path: None,
            change_kind,
            hunks: Vec::new(),
            additions: 0,
            deletions: 0,
            is_binary: false,
        };
    }

    let input = InternedInput::new(old_text, new_text);
    let mut diff = Diff::compute(Algorithm::Histogram, &input);
    diff.postprocess_lines(&input);

    let raw_hunks: Vec<imara_diff::Hunk> = diff.hunks().collect();
    if raw_hunks.is_empty() {
        return FileDiff {
            resource,
            old_path: None,
            change_kind,
            hunks: Vec::new(),
            additions: 0,
            deletions: 0,
            is_binary: false,
        };
    }

    let before_total = input.before.len();
    let after_total = input.after.len();

    // Group raw hunks whose context windows overlap or touch.
    let mut groups: Vec<Vec<imara_diff::Hunk>> = Vec::new();
    for raw in raw_hunks {
        let should_merge = groups.last().and_then(|g| g.last()).is_some_and(|prev| {
            let gap_before = (raw.before.start as usize).saturating_sub(prev.before.end as usize);
            gap_before <= context_lines.saturating_mul(2)
        });
        if should_merge {
            if let Some(last_group) = groups.last_mut() {
                last_group.push(raw);
            }
        } else {
            groups.push(vec![raw]);
        }
    }

    let mut hunks = Vec::with_capacity(groups.len());
    let mut additions = 0usize;
    let mut deletions = 0usize;
    let mut hash_occurrences: HashMap<String, usize> = HashMap::new();

    for group in groups {
        let first = &group[0];
        let last = &group[group.len() - 1];

        let ctx_before_start = (first.before.start as usize).saturating_sub(context_lines);
        let ctx_after_start = (first.after.start as usize).saturating_sub(context_lines);
        let ctx_before_end = ((last.before.end as usize) + context_lines).min(before_total);
        let ctx_after_end = ((last.after.end as usize) + context_lines).min(after_total);

        let mut lines = Vec::new();
        let mut cur_before = ctx_before_start;
        let mut cur_after = ctx_after_start;

        for raw in &group {
            let raw_before_start = raw.before.start as usize;
            let raw_before_end = raw.before.end as usize;
            let raw_after_start = raw.after.start as usize;
            let raw_after_end = raw.after.end as usize;

            while cur_before < raw_before_start && cur_after < raw_after_start {
                let text = strip_line_ending(input.interner[input.before[cur_before]]);
                lines.push(DiffLine {
                    kind: DiffLineKind::Context,
                    old_line: Some(cur_before + 1),
                    new_line: Some(cur_after + 1),
                    text,
                });
                cur_before += 1;
                cur_after += 1;
            }

            for b in raw_before_start..raw_before_end {
                let text = strip_line_ending(input.interner[input.before[b]]);
                lines.push(DiffLine {
                    kind: DiffLineKind::Removed,
                    old_line: Some(b + 1),
                    new_line: None,
                    text,
                });
                deletions += 1;
            }
            cur_before = raw_before_end;

            for a in raw_after_start..raw_after_end {
                let text = strip_line_ending(input.interner[input.after[a]]);
                lines.push(DiffLine {
                    kind: DiffLineKind::Added,
                    old_line: None,
                    new_line: Some(a + 1),
                    text,
                });
                additions += 1;
            }
            cur_after = raw_after_end;
        }

        while cur_before < ctx_before_end && cur_after < ctx_after_end {
            let text = strip_line_ending(input.interner[input.before[cur_before]]);
            lines.push(DiffLine {
                kind: DiffLineKind::Context,
                old_line: Some(cur_before + 1),
                new_line: Some(cur_after + 1),
                text,
            });
            cur_before += 1;
            cur_after += 1;
        }

        let old_lines = ctx_before_end.saturating_sub(ctx_before_start);
        let new_lines = ctx_after_end.saturating_sub(ctx_after_start);
        let old_start = if old_lines == 0 {
            ctx_before_start
        } else {
            ctx_before_start + 1
        };
        let new_start = if new_lines == 0 {
            ctx_after_start
        } else {
            ctx_after_start + 1
        };
        let header = format!("@@ -{old_start},{old_lines} +{new_start},{new_lines} @@");

        let base_id = compute_stable_hunk_hash(&resource, &lines);
        let occ = hash_occurrences.entry(base_id.clone()).or_insert(0);
        *occ += 1;
        let hunk_id = if *occ == 1 {
            HunkId::new(base_id)
        } else {
            HunkId::new(format!("{base_id}#{occ}"))
        };

        hunks.push(DiffHunk {
            hunk_id,
            resource: resource.clone(),
            old_start,
            old_lines,
            new_start,
            new_lines,
            header,
            lines,
        });
    }

    FileDiff {
        resource,
        old_path: None,
        change_kind,
        hunks,
        additions,
        deletions,
        is_binary: false,
    }
}

/// Expand surrounding context lines before/after `hunk_index` inside `file_diff` using
/// full `old_text` and `new_text` buffers.
///
/// Preserves existing `HunkId`s (so reviewed marks & anchored notes survive context expansion)
/// and automatically merges adjacent hunks when their expanded context windows touch.
pub fn expand_hunk_from_texts(
    old_text: &str,
    new_text: &str,
    file_diff: &mut FileDiff,
    hunk_index: usize,
    extra_before: usize,
    extra_after: usize,
) -> usize {
    if hunk_index >= file_diff.hunks.len() || (extra_before == 0 && extra_after == 0) {
        return 0;
    }

    let old_doc = split_lines_stripped(old_text);
    let new_doc = split_lines_stripped(new_text);

    let (old_lo, old_hi, new_lo, new_hi) =
        hunk_zero_based_bounds(&file_diff.hunks[hunk_index], old_doc.len(), new_doc.len());

    let (min_old_lo, min_new_lo) = if hunk_index > 0 {
        let (_, prev_old_hi, _, prev_new_hi) =
            hunk_zero_based_bounds(&file_diff.hunks[hunk_index - 1], old_doc.len(), new_doc.len());
        (prev_old_hi, prev_new_hi)
    } else {
        (0, 0)
    };

    let (max_old_hi, max_new_hi) = if hunk_index + 1 < file_diff.hunks.len() {
        let (next_old_lo, _, next_new_lo, _) =
            hunk_zero_based_bounds(&file_diff.hunks[hunk_index + 1], old_doc.len(), new_doc.len());
        (next_old_lo, next_new_lo)
    } else {
        (old_doc.len(), new_doc.len())
    };

    let avail_before = old_lo
        .saturating_sub(min_old_lo)
        .min(new_lo.saturating_sub(min_new_lo));
    let avail_after = max_old_hi
        .saturating_sub(old_hi)
        .min(max_new_hi.saturating_sub(new_hi));

    let take_before = extra_before.min(avail_before);
    let take_after = extra_after.min(avail_after);
    if take_before == 0 && take_after == 0 {
        return 0;
    }

    let mut prepended = Vec::with_capacity(take_before);
    for step in 0..take_before {
        let o_idx = old_lo - take_before + step;
        let n_idx = new_lo - take_before + step;
        let text = new_doc
            .get(n_idx)
            .or_else(|| old_doc.get(o_idx))
            .copied()
            .unwrap_or_default()
            .to_owned();
        prepended.push(DiffLine {
            kind: DiffLineKind::Context,
            old_line: Some(o_idx + 1),
            new_line: Some(n_idx + 1),
            text,
        });
    }

    let mut appended = Vec::with_capacity(take_after);
    for step in 0..take_after {
        let o_idx = old_hi + step;
        let n_idx = new_hi + step;
        let text = new_doc
            .get(n_idx)
            .or_else(|| old_doc.get(o_idx))
            .copied()
            .unwrap_or_default()
            .to_owned();
        appended.push(DiffLine {
            kind: DiffLineKind::Context,
            old_line: Some(o_idx + 1),
            new_line: Some(n_idx + 1),
            text,
        });
    }

    let new_old_lo = old_lo - take_before;
    let new_old_hi = old_hi + take_after;
    let new_new_lo = new_lo - take_before;
    let new_new_hi = new_hi + take_after;

    {
        let hunk = &mut file_diff.hunks[hunk_index];
        prepended.append(&mut hunk.lines);
        prepended.append(&mut appended);
        hunk.lines = prepended;
        update_hunk_bounds_from_zero_based(hunk, new_old_lo, new_old_hi, new_new_lo, new_new_hi);
    }

    // Merge with next hunk if they now touch cleanly
    if hunk_index + 1 < file_diff.hunks.len() {
        let (next_old_lo, next_old_hi, next_new_lo, next_new_hi) =
            hunk_zero_based_bounds(&file_diff.hunks[hunk_index + 1], old_doc.len(), new_doc.len());
        if new_old_hi == next_old_lo && new_new_hi == next_new_lo {
            let mut next = file_diff.hunks.remove(hunk_index + 1);
            let cur = &mut file_diff.hunks[hunk_index];
            cur.lines.append(&mut next.lines);
            update_hunk_bounds_from_zero_based(cur, new_old_lo, next_old_hi, new_new_lo, next_new_hi);
        }
    }

    // Merge with previous hunk if they now touch cleanly
    if hunk_index > 0 {
        let (prev_old_lo, prev_old_hi, prev_new_lo, prev_new_hi) =
            hunk_zero_based_bounds(&file_diff.hunks[hunk_index - 1], old_doc.len(), new_doc.len());
        let (cur_old_lo, cur_old_hi, cur_new_lo, cur_new_hi) =
            hunk_zero_based_bounds(&file_diff.hunks[hunk_index], old_doc.len(), new_doc.len());
        if prev_old_hi == cur_old_lo && prev_new_hi == cur_new_lo {
            let mut cur = file_diff.hunks.remove(hunk_index);
            let prev = &mut file_diff.hunks[hunk_index - 1];
            prev.lines.append(&mut cur.lines);
            update_hunk_bounds_from_zero_based(prev, prev_old_lo, cur_old_hi, prev_new_lo, cur_new_hi);
        }
    }

    take_before + take_after
}

fn hunk_zero_based_bounds(
    hunk: &DiffHunk,
    old_total: usize,
    new_total: usize,
) -> (usize, usize, usize, usize) {
    let old_lo = if hunk.old_lines == 0 {
        hunk.old_start.min(old_total)
    } else {
        hunk.old_start.saturating_sub(1).min(old_total)
    };
    let old_hi = (old_lo + hunk.old_lines).min(old_total);

    let new_lo = if hunk.new_lines == 0 {
        hunk.new_start.min(new_total)
    } else {
        hunk.new_start.saturating_sub(1).min(new_total)
    };
    let new_hi = (new_lo + hunk.new_lines).min(new_total);
    (old_lo, old_hi, new_lo, new_hi)
}

fn update_hunk_bounds_from_zero_based(
    hunk: &mut DiffHunk,
    old_lo: usize,
    old_hi: usize,
    new_lo: usize,
    new_hi: usize,
) {
    let old_lines = old_hi.saturating_sub(old_lo);
    let new_lines = new_hi.saturating_sub(new_lo);
    let old_start = if old_lines == 0 { old_lo } else { old_lo + 1 };
    let new_start = if new_lines == 0 { new_lo } else { new_lo + 1 };
    hunk.old_start = old_start;
    hunk.old_lines = old_lines;
    hunk.new_start = new_start;
    hunk.new_lines = new_lines;
    hunk.header = format!("@@ -{old_start},{old_lines} +{new_start},{new_lines} @@");
}

fn split_lines_stripped(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut out: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    if text.ends_with('\n') {
        out.pop();
    }
    out
}

/// Deterministic content-based `HunkId` hash (FNV-1a 128-bit folded to 16 hex chars).
/// Intentionally excludes line numbers so hunk IDs survive unrelated edits elsewhere in the file.
fn compute_stable_hunk_hash(resource: &ResourceId, lines: &[DiffLine]) -> String {
    const FNV_OFFSET_BASIS_128: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
    const FNV_PRIME_128: u128 = 0x0000_0000_0100_0000_0000_0000_0000_013b;

    let mut hash = FNV_OFFSET_BASIS_128;
    let mut feed = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= b as u128;
            hash = hash.wrapping_mul(FNV_PRIME_128);
        }
    };

    feed(b"aexus-hunk-v1\0");
    feed(resource.to_uri().as_bytes());
    feed(b"\0");
    for line in lines {
        let tag = match line.kind {
            DiffLineKind::Context => b" ",
            DiffLineKind::Added => b"+",
            DiffLineKind::Removed => b"-",
        };
        feed(tag);
        feed(line.text.as_bytes());
        feed(b"\0");
    }

    let folded = ((hash >> 64) as u64) ^ (hash as u64);
    format!("hunk-{folded:016x}")
}

fn strip_line_ending(line: &str) -> String {
    line.strip_suffix("\r\n")
        .or_else(|| line.strip_suffix('\n'))
        .unwrap_or(line)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn histogram_diff_produces_accurate_lines_and_counts() {
        let old = "alpha\nbeta\ngamma\ndelta\nepsilon\n";
        let new = "alpha\nbeta_updated\ngamma\ndelta\nzeta\nepsilon\n";
        let res = ResourceId::local("/repo/src/lib.rs");

        let diff = compute_histogram_diff(old, new, res.clone());
        assert_eq!(diff.resource, res);
        assert_eq!(diff.change_kind, FileChangeKind::Modified);
        assert_eq!(diff.additions, 2);
        assert_eq!(diff.deletions, 1);
        assert_eq!(diff.hunks.len(), 1);

        let hunk = &diff.hunks[0];
        assert!(hunk.hunk_id.as_str().starts_with("hunk-"));
        assert!(hunk.lines.iter().any(|l| {
            l.kind == DiffLineKind::Removed && l.old_line == Some(2) && l.text == "beta"
        }));
        assert!(hunk.lines.iter().any(|l| {
            l.kind == DiffLineKind::Added && l.new_line == Some(2) && l.text == "beta_updated"
        }));
        assert!(hunk.lines.iter().any(|l| {
            l.kind == DiffLineKind::Added && l.new_line == Some(5) && l.text == "zeta"
        }));
    }

    #[test]
    fn expand_hunk_from_texts_reveals_context_and_merges_touching_hunks() {
        let old_lines: Vec<String> = (1..=30).map(|i| format!("line_{i:02}")).collect();
        let mut new_lines = old_lines.clone();
        new_lines[4] = "line_05_EDIT".to_owned();
        new_lines[20] = "line_21_EDIT".to_owned();

        let old_text = format!("{}\n", old_lines.join("\n"));
        let new_text = format!("{}\n", new_lines.join("\n"));
        let res = ResourceId::local("/repo/src/lib.rs");

        let mut fd = compute_histogram_diff(&old_text, &new_text, res);
        assert_eq!(fd.hunks.len(), 2);
        let original_hunk0_id = fd.hunks[0].hunk_id.clone();

        let added = expand_hunk_from_texts(&old_text, &new_text, &mut fd, 0, 10, 20);
        assert!(added > 0);
        assert_eq!(fd.hunks.len(), 1, "touching hunks should merge cleanly");
        assert_eq!(fd.hunks[0].hunk_id, original_hunk0_id);
        assert_eq!(fd.hunks[0].old_start, 1);
        assert_eq!(fd.hunks[0].new_start, 1);
    }

    #[test]
    fn hunk_id_is_deterministic_and_survives_unrelated_edits_above() {
        let mut base_lines: Vec<String> = (1..=40).map(|i| format!("line_{i:02}")).collect();
        let old_v1 = format!("{}\n", base_lines.join("\n"));

        let mut modified_v1 = base_lines.clone();
        modified_v1[29] = "line_30_CHANGED".to_owned();
        let new_v1 = format!("{}\n", modified_v1.join("\n"));

        let res = ResourceId::local("/repo/src/main.rs");
        let diff_v1 = compute_histogram_diff(&old_v1, &new_v1, res.clone());
        assert_eq!(diff_v1.hunks.len(), 1);
        let original_hunk_id = diff_v1.hunks[0].hunk_id.clone();

        let mut shifted_old: Vec<String> = (0..10).map(|i| format!("header_{i}")).collect();
        shifted_old.append(&mut base_lines);
        let old_v2 = format!("{}\n", shifted_old.join("\n"));

        let mut shifted_new: Vec<String> = (0..10).map(|i| format!("header_{i}")).collect();
        shifted_new.append(&mut modified_v1);
        let new_v2 = format!("{}\n", shifted_new.join("\n"));

        let diff_v2 = compute_histogram_diff(&old_v2, &new_v2, res);
        assert_eq!(diff_v2.hunks.len(), 1);
        assert_eq!(diff_v2.hunks[0].old_start, diff_v1.hunks[0].old_start + 10);
        assert_eq!(
            diff_v2.hunks[0].hunk_id, original_hunk_id,
            "HunkId must survive unrelated edits that shift line numbers"
        );
    }
}
