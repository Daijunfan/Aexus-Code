//! High-speed DP ASCII/Unicode fuzzy matcher and UTF-8-safe highlight range extractor.
//!
//! Shared across OmniJump (`⌘P`) and sidebar/list fuzzy filtering so the workspace maintains
//! a single canonical fuzzy scoring and highlighting implementation.

use std::ops::Range;

/// Pre-lowercased needle prepared once per query to avoid repeating allocations across 50k candidates.
pub(crate) struct PreparedNeedle<'a> {
    pub(crate) is_ascii: bool,
    pub(crate) raw_bytes: &'a [u8],
    pub(crate) lower_bytes: Vec<u8>,
    pub(crate) chars: Vec<char>,
    pub(crate) lower_chars: Vec<char>,
}

impl<'a> PreparedNeedle<'a> {
    pub(crate) fn new(query: &'a str) -> Self {
        if query.is_ascii() {
            let raw_bytes = query.as_bytes();
            let lower_bytes = raw_bytes.iter().map(u8::to_ascii_lowercase).collect();
            Self {
                is_ascii: true,
                raw_bytes,
                lower_bytes,
                chars: Vec::new(),
                lower_chars: Vec::new(),
            }
        } else {
            let chars: Vec<char> = query.chars().collect();
            let mut lower_chars: Vec<char> =
                chars.iter().flat_map(|c| c.to_lowercase()).collect();
            if lower_chars.len() != chars.len() {
                lower_chars = chars.iter().map(|c| c.to_ascii_lowercase()).collect();
            }
            Self {
                is_ascii: false,
                raw_bytes: query.as_bytes(),
                lower_bytes: Vec::new(),
                chars,
                lower_chars,
            }
        }
    }
}

/// Reusable scratch buffers shared across all candidates in a single [`super::OmniJumpIndex::query`] call.
#[derive(Default)]
pub(crate) struct FuzzyScratch {
    pub(crate) prev_match: Vec<i64>,
    pub(crate) curr_match: Vec<i64>,
    pub(crate) c_chars: Vec<char>,
    pub(crate) c_lower: Vec<char>,
    pub(crate) combined_buf: String,
    pub(crate) q_chars_tmp: Vec<char>,
    pub(crate) q_lower_tmp: Vec<char>,
}

#[inline]
pub(crate) fn is_ascii_subsequence(q_lower: &[u8], candidate: &[u8]) -> bool {
    if q_lower.is_empty() {
        return true;
    }
    if q_lower.len() > candidate.len() {
        return false;
    }
    let mut qi = 0usize;
    let mut target = q_lower[0];
    for &b in candidate {
        if b.to_ascii_lowercase() == target {
            qi += 1;
            if qi == q_lower.len() {
                return true;
            }
            target = q_lower[qi];
        }
    }
    false
}

#[inline]
pub(crate) fn is_ascii_subsequence_pair(
    q_lower: &[u8],
    first: &[u8],
    sep: u8,
    second: &[u8],
) -> bool {
    if q_lower.is_empty() {
        return true;
    }
    if q_lower.len() > first.len() + 1 + second.len() {
        return false;
    }
    let mut qi = 0usize;
    let mut target = q_lower[0];
    let mut step = |b: u8| -> bool {
        if b.to_ascii_lowercase() == target {
            qi += 1;
            if qi == q_lower.len() {
                return true;
            }
            target = q_lower[qi];
        }
        false
    };
    first.iter().copied().any(&mut step)
        || step(sep)
        || second.iter().copied().any(&mut step)
}

/// Computes a fuzzy match score for `query` against `candidate`.
///
/// Returns `None` if `query` is not a case-insensitive subsequence of `candidate`.
pub fn fuzzy_score(query: &str, candidate: &str) -> Option<i64> {
    if query.is_empty() {
        return Some(0);
    }
    let needle = PreparedNeedle::new(query);
    let mut scratch = FuzzyScratch::default();
    fuzzy_score_prepared(&needle, candidate, &mut scratch)
}

/// Computes both the fuzzy score and coalesced matched UTF-8 byte ranges in `candidate`.
///
/// Returns `Some((0, Vec::new()))` for an empty/whitespace-only `query`, or `None` when
/// `query` is not a subsequence of `candidate`.
pub fn fuzzy_match_ranges(query: &str, candidate: &str) -> Option<(i64, Vec<Range<usize>>)> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Some((0, Vec::new()));
    }
    let score = fuzzy_score(trimmed, candidate)?;
    let ranges = fuzzy_highlight_byte_ranges(trimmed, candidate);
    Some((score, ranges))
}

/// Computes the fuzzy score and individual matched character starting UTF-8 byte offsets
/// in `candidate` (ergonomic drop-in replacement for sidebar tree/list fuzzy matchers).
pub fn fuzzy_match_byte_indices(query: &str, candidate: &str) -> Option<(i64, Vec<usize>)> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Some((0, Vec::new()));
    }
    let score = fuzzy_score(trimmed, candidate)?;
    let c_byte_starts: Vec<usize> = candidate.char_indices().map(|(i, _)| i).collect();
    let c_chars: Vec<char> = candidate.chars().collect();
    let positions = single_needle_char_positions(trimmed, &c_chars)?;
    let indices = positions
        .into_iter()
        .filter_map(|pos| c_byte_starts.get(pos).copied())
        .collect();
    Some((score, indices))
}

pub(crate) fn fuzzy_score_prepared(
    needle: &PreparedNeedle<'_>,
    candidate: &str,
    scratch: &mut FuzzyScratch,
) -> Option<i64> {
    if needle.raw_bytes.is_empty() {
        return Some(0);
    }

    if needle.is_ascii && candidate.is_ascii() {
        let c_bytes = candidate.as_bytes();
        if !is_ascii_subsequence(&needle.lower_bytes, c_bytes) {
            return None;
        }
        if c_bytes.len() <= 256 && needle.raw_bytes.len() <= 64 {
            return Some(
                dp_fuzzy_generic(
                    needle.raw_bytes,
                    &needle.lower_bytes,
                    c_bytes,
                    None,
                    &mut scratch.prev_match,
                    &mut scratch.curr_match,
                    false,
                )
                .0,
            );
        }
        return Some(greedy_fuzzy_generic(
            needle.raw_bytes,
            &needle.lower_bytes,
            c_bytes,
            None,
        ));
    }

    // Unicode path: reuse scratch char buffers with zero per-candidate heap growth.
    scratch.c_chars.clear();
    scratch.c_chars.extend(candidate.chars());
    let (q_chars, q_lower): (&[char], &[char]) = if needle.is_ascii {
        scratch.q_chars_tmp.clear();
        scratch
            .q_chars_tmp
            .extend(needle.raw_bytes.iter().map(|&b| b as char));
        scratch.q_lower_tmp.clear();
        scratch
            .q_lower_tmp
            .extend(needle.lower_bytes.iter().map(|&b| b as char));
        (&scratch.q_chars_tmp, &scratch.q_lower_tmp)
    } else {
        (&needle.chars, &needle.lower_chars)
    };

    if q_chars.len() > scratch.c_chars.len() {
        return None;
    }

    scratch.c_lower.clear();
    scratch
        .c_lower
        .extend(scratch.c_chars.iter().flat_map(|c| c.to_lowercase()));
    if scratch.c_lower.len() != scratch.c_chars.len() {
        scratch.c_lower.clear();
        scratch
            .c_lower
            .extend(scratch.c_chars.iter().map(|c| c.to_ascii_lowercase()));
    }

    let mut qi = 0;
    for &ch in &scratch.c_lower {
        if ch == q_lower[qi] {
            qi += 1;
            if qi == q_lower.len() {
                break;
            }
        }
    }
    if qi != q_lower.len() {
        return None;
    }

    if scratch.c_chars.len() <= 256 && q_chars.len() <= 64 {
        Some(
            dp_fuzzy_generic(
                q_chars,
                q_lower,
                &scratch.c_chars,
                Some(&scratch.c_lower),
                &mut scratch.prev_match,
                &mut scratch.curr_match,
                false,
            )
            .0,
        )
    } else {
        Some(greedy_fuzzy_generic(
            q_chars,
            q_lower,
            &scratch.c_chars,
            Some(&scratch.c_lower),
        ))
    }
}

/// Returns the optimal matched UTF-8 byte ranges in `candidate` for highlighting fuzzy hits in the UI.
///
/// Supports multi-token whitespace queries (highlighting every matched token cleanly) and guarantees
/// all returned byte ranges lie on valid UTF-8 character boundaries and are sorted & non-overlapping.
pub fn fuzzy_highlight_byte_ranges(query: &str, candidate: &str) -> Vec<Range<usize>> {
    if query.is_empty() || candidate.is_empty() {
        return Vec::new();
    }

    let c_byte_starts: Vec<usize> = candidate.char_indices().map(|(i, _)| i).collect();
    let c_chars: Vec<char> = candidate.chars().collect();
    if c_chars.is_empty() {
        return Vec::new();
    }

    let mut matched_char_mask = vec![false; c_chars.len()];

    if let Some(positions) = single_needle_char_positions(query, &c_chars) {
        mark_positions(&mut matched_char_mask, positions);
    } else if query.contains(' ') {
        for tok in query.split_whitespace().filter(|t| !t.is_empty()) {
            if let Some(positions) = single_needle_char_positions(tok, &c_chars) {
                mark_positions(&mut matched_char_mask, positions);
            }
        }
    } else {
        let q_lower: Vec<char> = query.chars().map(|c| c.to_ascii_lowercase()).collect();
        let c_lower: Vec<char> = c_chars.iter().map(|c| c.to_ascii_lowercase()).collect();
        for start_q in 1..q_lower.len() {
            let sub_q = &q_lower[start_q..];
            if let Some(positions) =
                single_needle_char_positions_from_slices(sub_q, sub_q, &c_chars, &c_lower)
            {
                mark_positions(&mut matched_char_mask, positions);
                break;
            }
        }
    }

    coalesce_char_mask_to_byte_ranges(&matched_char_mask, &c_byte_starts, candidate.len())
}

fn mark_positions(mask: &mut [bool], positions: Vec<usize>) {
    for pos in positions {
        if pos < mask.len() {
            mask[pos] = true;
        }
    }
}

fn coalesce_char_mask_to_byte_ranges(
    matched_char_mask: &[bool],
    c_byte_starts: &[usize],
    candidate_len: usize,
) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    let mut idx = 0usize;
    while idx < matched_char_mask.len() {
        if !matched_char_mask[idx] {
            idx += 1;
            continue;
        }
        let start_char = idx;
        while idx < matched_char_mask.len() && matched_char_mask[idx] {
            idx += 1;
        }
        let byte_start = c_byte_starts[start_char];
        let byte_end = c_byte_starts.get(idx).copied().unwrap_or(candidate_len);
        if byte_start < byte_end {
            ranges.push(byte_start..byte_end);
        }
    }
    ranges
}

fn single_needle_char_positions(query: &str, c_chars: &[char]) -> Option<Vec<usize>> {
    let q_chars: Vec<char> = query.chars().collect();
    if q_chars.is_empty() || q_chars.len() > c_chars.len() {
        return None;
    }
    let q_lower: Vec<char> = q_chars.iter().map(|c| c.to_ascii_lowercase()).collect();
    let c_lower: Vec<char> = c_chars.iter().map(|c| c.to_ascii_lowercase()).collect();
    single_needle_char_positions_from_slices(&q_chars, &q_lower, c_chars, &c_lower)
}

fn single_needle_char_positions_from_slices(
    q_chars: &[char],
    q_lower: &[char],
    c_chars: &[char],
    c_lower: &[char],
) -> Option<Vec<usize>> {
    if q_lower.is_empty() || q_lower.len() > c_lower.len() {
        return None;
    }
    let mut qi = 0;
    for &ch in c_lower {
        if ch == q_lower[qi] {
            qi += 1;
            if qi == q_lower.len() {
                break;
            }
        }
    }
    if qi != q_lower.len() {
        return None;
    }

    if c_chars.len() <= 256 && q_chars.len() <= 64 {
        let mut prev_match = Vec::new();
        let mut curr_match = Vec::new();
        Some(
            dp_fuzzy_generic(
                q_chars,
                q_lower,
                c_chars,
                Some(c_lower),
                &mut prev_match,
                &mut curr_match,
                true,
            )
            .1,
        )
    } else {
        let mut out = Vec::with_capacity(q_lower.len());
        let mut q_idx = 0;
        for (j, &ch) in c_lower.iter().enumerate() {
            if ch == q_lower[q_idx] {
                out.push(j);
                q_idx += 1;
                if q_idx == q_lower.len() {
                    break;
                }
            }
        }
        Some(out)
    }
}

trait FuzzyUnit: Copy + PartialEq {
    fn to_lower_fast(self) -> Self;
    fn is_path_sep(self) -> bool;
    fn is_word_sep(self) -> bool;
    fn is_ascii_lower(self) -> bool;
    fn is_ascii_upper(self) -> bool;
}

impl FuzzyUnit for u8 {
    #[inline(always)] fn to_lower_fast(self) -> Self { self.to_ascii_lowercase() }
    #[inline(always)] fn is_path_sep(self) -> bool { matches!(self, b'/' | b'\\') }
    #[inline(always)] fn is_word_sep(self) -> bool { matches!(self, b'_' | b'-' | b'.' | b' ' | b':') }
    #[inline(always)] fn is_ascii_lower(self) -> bool { self.is_ascii_lowercase() }
    #[inline(always)] fn is_ascii_upper(self) -> bool { self.is_ascii_uppercase() }
}

impl FuzzyUnit for char {
    #[inline(always)] fn to_lower_fast(self) -> Self { self.to_ascii_lowercase() }
    #[inline(always)] fn is_path_sep(self) -> bool { matches!(self, '/' | '\\') }
    #[inline(always)] fn is_word_sep(self) -> bool { matches!(self, '_' | '-' | '.' | ' ' | ':') }
    #[inline(always)] fn is_ascii_lower(self) -> bool { self.is_ascii_lowercase() }
    #[inline(always)] fn is_ascii_upper(self) -> bool { self.is_ascii_uppercase() }
}

#[inline(always)]
fn unit_boundary_bonus<T: FuzzyUnit>(slice: &[T], idx: usize) -> i64 {
    if idx == 0 {
        return 24;
    }
    let prev = slice[idx - 1];
    let curr = slice[idx];
    if prev.is_path_sep() {
        32
    } else if prev.is_word_sep() {
        22
    } else if prev.is_ascii_lower() && curr.is_ascii_upper() {
        26
    } else {
        0
    }
}

fn dp_fuzzy_generic<T: FuzzyUnit>(
    q_raw: &[T],
    q_lower: &[T],
    c_raw: &[T],
    c_lower: Option<&[T]>,
    prev_match: &mut Vec<i64>,
    curr_match: &mut Vec<i64>,
    with_backtrack: bool,
) -> (i64, Vec<usize>) {
    const NEG_INF: i64 = i64::MIN / 4;
    let qn = q_raw.len();
    let cn = c_raw.len();

    prev_match.clear();
    prev_match.resize(cn, NEG_INF);
    curr_match.clear();
    curr_match.resize(cn, NEG_INF);

    let mut parent = if with_backtrack {
        vec![usize::MAX; qn * cn]
    } else {
        Vec::new()
    };

    let lower_at = |j: usize| -> T {
        match c_lower {
            Some(cl) => cl[j],
            None => c_raw[j].to_lower_fast(),
        }
    };

    let q0_lower = q_lower[0];
    let q0_raw = q_raw[0];
    for j in 0..cn {
        if lower_at(j) == q0_lower {
            let case_b = if q0_raw == c_raw[j] { 4 } else { 0 };
            let pos_adj = if j == 0 { 32 } else { -(j as i64).min(24) };
            prev_match[j] = 16 + unit_boundary_bonus(c_raw, j) + case_b + pos_adj;
        }
    }

    for i in 1..qn {
        curr_match.fill(NEG_INF);
        let mut best_non_consec = NEG_INF;
        let mut best_non_consec_idx = usize::MAX;
        let (qi_lower, qi_raw) = (q_lower[i], q_raw[i]);

        for j in i..cn {
            if best_non_consec != NEG_INF {
                best_non_consec -= 1;
            }
            if j >= 2 && prev_match[j - 2] != NEG_INF {
                let candidate_prev = prev_match[j - 2] - 2;
                if candidate_prev > best_non_consec {
                    best_non_consec = candidate_prev;
                    best_non_consec_idx = j - 2;
                }
            }

            if lower_at(j) == qi_lower {
                let case_b = if qi_raw == c_raw[j] { 4 } else { 0 };
                let char_bonus = 16 + unit_boundary_bonus(c_raw, j) + case_b;
                let consec = if prev_match[j - 1] != NEG_INF {
                    prev_match[j - 1] + char_bonus + 28
                } else {
                    NEG_INF
                };
                let non_consec = if best_non_consec != NEG_INF {
                    best_non_consec + char_bonus
                } else {
                    NEG_INF
                };
                if consec >= non_consec {
                    curr_match[j] = consec;
                    if with_backtrack && consec != NEG_INF {
                        parent[i * cn + j] = j - 1;
                    }
                } else {
                    curr_match[j] = non_consec;
                    if with_backtrack && non_consec != NEG_INF {
                        parent[i * cn + j] = best_non_consec_idx;
                    }
                }
            }
        }
        std::mem::swap(prev_match, curr_match);
    }

    let mut best_score = NEG_INF;
    let mut best_end = 0usize;
    for (j, &s) in prev_match.iter().enumerate() {
        if s > best_score {
            best_score = s;
            best_end = j;
        }
    }
    if best_score == NEG_INF {
        best_score = 0;
    }
    if qn == cn {
        best_score += if q_raw == c_raw { 100 } else { 80 };
    } else {
        best_score -= (cn - qn) as i64;
    }

    let positions = if with_backtrack {
        let mut pos = vec![0usize; qn];
        let mut cur = best_end;
        for i in (0..qn).rev() {
            pos[i] = cur;
            if i > 0 {
                let prev = parent[i * cn + cur];
                cur = if prev == usize::MAX { cur.saturating_sub(1) } else { prev };
            }
        }
        pos
    } else {
        Vec::new()
    };

    (best_score, positions)
}

fn greedy_fuzzy_generic<T: FuzzyUnit>(
    q_raw: &[T],
    q_lower: &[T],
    c_raw: &[T],
    c_lower: Option<&[T]>,
) -> i64 {
    let mut score = 0i64;
    let mut qi = 0usize;
    let mut last_match: Option<usize> = None;

    for (j, &cr) in c_raw.iter().enumerate() {
        let cl = c_lower.map_or_else(|| cr.to_lower_fast(), |s| s[j]);
        if cl == q_lower[qi] {
            let case_b = if q_raw[qi] == cr { 4 } else { 0 };
            score += 16 + unit_boundary_bonus(c_raw, j) + case_b;
            match last_match {
                None => {
                    if j == 0 {
                        score += 32;
                    } else {
                        score -= (j as i64).min(24);
                    }
                }
                Some(prev) if prev + 1 == j => score += 28,
                Some(prev) => score -= ((j - prev - 1) as i64).min(20),
            }
            last_match = Some(j);
            qi += 1;
            if qi == q_raw.len() {
                break;
            }
        }
    }

    score - (c_raw.len().saturating_sub(q_raw.len())) as i64
}
