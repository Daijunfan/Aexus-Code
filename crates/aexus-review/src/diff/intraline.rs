//! Word/CJK-aware intra-line diff span computation for paired removed/added diff lines.

use std::ops::Range;

use super::{DiffHunk, DiffLineKind, InlineDiffSpan};

/// Compute word/token-level intra-line diff spans for a paired `(old_line, new_line)`.
///
/// Mirrors VS Code's `LinesDiffComputer` intra-line behavior:
/// - Splits both lines into UTF-8 safe identifier, CJK, whitespace, and punctuation tokens.
/// - Strips shared prefix and suffix tokens in O(N).
/// - Runs exact token LCS over bounded interior slices so multiple edits on the same line
///   highlight only the mutated words/punctuation.
/// - Coalesces single-whitespace gaps between emphasized spans to prevent visual confetti.
pub fn compute_intraline_spans(
    old_line: &str,
    new_line: &str,
) -> (Vec<InlineDiffSpan>, Vec<InlineDiffSpan>) {
    if old_line.is_empty() && new_line.is_empty() {
        return (Vec::new(), Vec::new());
    }
    if old_line == new_line {
        return (
            single_span_if_nonempty(old_line, false),
            single_span_if_nonempty(new_line, false),
        );
    }
    if old_line.is_empty() {
        return (Vec::new(), single_span_if_nonempty(new_line, true));
    }
    if new_line.is_empty() {
        return (single_span_if_nonempty(old_line, true), Vec::new());
    }

    let old_tokens = tokenize_intraline(old_line);
    let new_tokens = tokenize_intraline(new_line);

    let mut prefix = 0usize;
    while prefix < old_tokens.len()
        && prefix < new_tokens.len()
        && old_tokens[prefix].1 == new_tokens[prefix].1
    {
        prefix += 1;
    }

    let mut old_end = old_tokens.len();
    let mut new_end = new_tokens.len();
    while old_end > prefix
        && new_end > prefix
        && old_tokens[old_end - 1].1 == new_tokens[new_end - 1].1
    {
        old_end -= 1;
        new_end -= 1;
    }

    let mut old_emph = vec![false; old_tokens.len()];
    let mut new_emph = vec![false; new_tokens.len()];

    let mid_old = &old_tokens[prefix..old_end];
    let mid_new = &new_tokens[prefix..new_end];

    const MAX_LCS_TOKENS: usize = 512;
    if !mid_old.is_empty()
        && !mid_new.is_empty()
        && mid_old.len() <= MAX_LCS_TOKENS
        && mid_new.len() <= MAX_LCS_TOKENS
    {
        let rows = mid_old.len() + 1;
        let cols = mid_new.len() + 1;
        let mut dp = vec![0u16; rows * cols];
        for i in (0..mid_old.len()).rev() {
            for j in (0..mid_new.len()).rev() {
                let v = if mid_old[i].1 == mid_new[j].1 {
                    dp[(i + 1) * cols + (j + 1)] + 1
                } else {
                    dp[(i + 1) * cols + j].max(dp[i * cols + (j + 1)])
                };
                dp[i * cols + j] = v;
            }
        }
        let mut i = 0usize;
        let mut j = 0usize;
        while i < mid_old.len() && j < mid_new.len() {
            if mid_old[i].1 == mid_new[j].1 {
                i += 1;
                j += 1;
            } else if dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)] {
                old_emph[prefix + i] = true;
                i += 1;
            } else {
                new_emph[prefix + j] = true;
                j += 1;
            }
        }
        while i < mid_old.len() {
            old_emph[prefix + i] = true;
            i += 1;
        }
        while j < mid_new.len() {
            new_emph[prefix + j] = true;
            j += 1;
        }
    } else {
        for flag in &mut old_emph[prefix..old_end] {
            *flag = true;
        }
        for flag in &mut new_emph[prefix..new_end] {
            *flag = true;
        }
    }

    let shared_non_ws: usize = old_tokens
        .iter()
        .zip(old_emph.iter())
        .filter(|((_, tok), emph)| !**emph && !tok.trim().is_empty())
        .map(|((_, tok), _)| tok.len())
        .sum();
    if shared_non_ws == 0 {
        return (
            single_span_if_nonempty(old_line, false),
            single_span_if_nonempty(new_line, false),
        );
    }

    bridge_short_unemphasized_gaps(&old_tokens, &mut old_emph);
    bridge_short_unemphasized_gaps(&new_tokens, &mut new_emph);

    (
        coalesce_token_spans(&old_tokens, &old_emph),
        coalesce_token_spans(&new_tokens, &new_emph),
    )
}

/// Compute intra-line diff highlight spans for every line in `hunk` by pairing contiguous
/// `Removed` + `Added` line blocks in order (matching VS Code Multi-Diff pairing).
pub fn compute_hunk_intraline_map(hunk: &DiffHunk) -> Vec<Vec<InlineDiffSpan>> {
    let mut result: Vec<Vec<InlineDiffSpan>> = hunk
        .lines
        .iter()
        .map(|l| single_span_if_nonempty(&l.text, false))
        .collect();

    let n = hunk.lines.len();
    let mut idx = 0usize;
    while idx < n {
        if hunk.lines[idx].kind != DiffLineKind::Removed {
            idx += 1;
            continue;
        }
        let rem_start = idx;
        while idx < n && hunk.lines[idx].kind == DiffLineKind::Removed {
            idx += 1;
        }
        let rem_end = idx;

        let add_start = idx;
        while idx < n && hunk.lines[idx].kind == DiffLineKind::Added {
            idx += 1;
        }
        let add_end = idx;

        let pair_count = (rem_end - rem_start).min(add_end - add_start);
        for k in 0..pair_count {
            let (old_spans, new_spans) = compute_intraline_spans(
                &hunk.lines[rem_start + k].text,
                &hunk.lines[add_start + k].text,
            );
            result[rem_start + k] = old_spans;
            result[add_start + k] = new_spans;
        }
    }

    result
}

fn single_span_if_nonempty(line: &str, emphasized: bool) -> Vec<InlineDiffSpan> {
    if line.is_empty() {
        Vec::new()
    } else {
        vec![InlineDiffSpan {
            byte_range: 0..line.len(),
            emphasized,
        }]
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TokenClass {
    Word,
    Cjk,
    Whitespace,
    Symbol,
}

fn is_cjk_or_kana_hangul(ch: char) -> bool {
    matches!(
        ch,
        '\u{2E80}'..='\u{9FFF}'
            | '\u{AC00}'..='\u{D7AF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{FE30}'..='\u{FE4F}'
            | '\u{20000}'..='\u{2FA1F}'
            | '\u{30000}'..='\u{3134F}'
    )
}

fn classify_char(ch: char) -> TokenClass {
    if ch.is_ascii_alphanumeric() || ch == '_' {
        TokenClass::Word
    } else if ch == ' ' || ch == '\t' {
        TokenClass::Whitespace
    } else if is_cjk_or_kana_hangul(ch) {
        TokenClass::Cjk
    } else if !ch.is_ascii() && ch.is_alphanumeric() {
        TokenClass::Word
    } else {
        TokenClass::Symbol
    }
}

fn is_grapheme_extender(ch: char) -> bool {
    matches!(
        ch,
        '\u{0300}'..='\u{036F}'
            | '\u{1AB0}'..='\u{1AFF}'
            | '\u{1DC0}'..='\u{1DFF}'
            | '\u{200D}'
            | '\u{20D0}'..='\u{20FF}'
            | '\u{FE00}'..='\u{FE0F}'
            | '\u{FE20}'..='\u{FE2F}'
            | '\u{1F3FB}'..='\u{1F3FF}'
            | '\u{E0100}'..='\u{E01EF}'
    )
}

fn tokenize_intraline(line: &str) -> Vec<(Range<usize>, &str)> {
    let mut tokens = Vec::new();
    let mut iter = line.char_indices().peekable();
    while let Some((start, ch)) = iter.next() {
        let cls = classify_char(ch);
        let mut end = start + ch.len_utf8();
        let mut prev_was_zwj = ch == '\u{200D}';
        loop {
            let Some(&(next_idx, next_ch)) = iter.peek() else {
                break;
            };
            let same_run = matches!(cls, TokenClass::Word | TokenClass::Whitespace)
                && classify_char(next_ch) == cls;
            if same_run || is_grapheme_extender(next_ch) || prev_was_zwj {
                end = next_idx + next_ch.len_utf8();
                prev_was_zwj = next_ch == '\u{200D}';
                iter.next();
            } else {
                break;
            }
        }
        tokens.push((start..end, &line[start..end]));
    }
    tokens
}

fn bridge_short_unemphasized_gaps(tokens: &[(Range<usize>, &str)], emph: &mut [bool]) {
    if tokens.len() < 3 {
        return;
    }
    for i in 1..(tokens.len() - 1) {
        if !emph[i]
            && emph[i - 1]
            && emph[i + 1]
            && tokens[i].1.trim().is_empty()
            && tokens[i].1.len() <= 2
        {
            emph[i] = true;
        }
    }
}

fn coalesce_token_spans(
    tokens: &[(Range<usize>, &str)],
    emph: &[bool],
) -> Vec<InlineDiffSpan> {
    let mut spans: Vec<InlineDiffSpan> = Vec::new();
    for ((range, _), &is_emph) in tokens.iter().zip(emph.iter()) {
        if let Some(last) = spans.last_mut()
            && last.emphasized == is_emph
            && last.byte_range.end == range.start
        {
            last.byte_range.end = range.end;
            continue;
        }
        spans.push(InlineDiffSpan {
            byte_range: range.clone(),
            emphasized: is_emph,
        });
    }
    spans
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intraline_diff_highlights_exact_changed_tokens() {
        let old_line = "    pub fn check(timeout_ms: u64) -> bool { false }";
        let new_line = "    pub fn verify(timeout_ms: u64) -> bool { true }";
        let (old_spans, new_spans) = compute_intraline_spans(old_line, new_line);

        let old_emph: Vec<&str> = old_spans
            .iter()
            .filter(|s| s.emphasized)
            .map(|s| &old_line[s.byte_range.clone()])
            .collect();
        let new_emph: Vec<&str> = new_spans
            .iter()
            .filter(|s| s.emphasized)
            .map(|s| &new_line[s.byte_range.clone()])
            .collect();

        assert_eq!(old_emph, vec!["check", "false"]);
        assert_eq!(new_emph, vec!["verify", "true"]);

        let old_zh = "正在连接远程主机并同步配置";
        let new_zh = "正在连接远程节点并校验配置";
        let (old_zh_spans, new_zh_spans) = compute_intraline_spans(old_zh, new_zh);
        let old_zh_emph: Vec<&str> = old_zh_spans
            .iter()
            .filter(|s| s.emphasized)
            .map(|s| &old_zh[s.byte_range.clone()])
            .collect();
        let new_zh_emph: Vec<&str> = new_zh_spans
            .iter()
            .filter(|s| s.emphasized)
            .map(|s| &new_zh[s.byte_range.clone()])
            .collect();
        assert_eq!(old_zh_emph, vec!["主机", "同步"]);
        assert_eq!(new_zh_emph, vec!["节点", "校验"]);

        let old_mix = r#"    return Err("连接服务器超时");"#;
        let new_mix = r#"    return Err("连接服务器拒绝");"#;
        let (old_mix_spans, new_mix_spans) = compute_intraline_spans(old_mix, new_mix);
        let old_mix_emph: Vec<&str> = old_mix_spans
            .iter()
            .filter(|s| s.emphasized)
            .map(|s| &old_mix[s.byte_range.clone()])
            .collect();
        let new_mix_emph: Vec<&str> = new_mix_spans
            .iter()
            .filter(|s| s.emphasized)
            .map(|s| &new_mix[s.byte_range.clone()])
            .collect();
        assert_eq!(old_mix_emph, vec!["超时"]);
        assert_eq!(new_mix_emph, vec!["拒绝"]);

        let (unrel_old, unrel_new) = compute_intraline_spans("今天天气真不错", "单元测试全部通过");
        assert!(unrel_old.iter().all(|s| !s.emphasized));
        assert!(unrel_new.iter().all(|s| !s.emphasized));
    }
}
