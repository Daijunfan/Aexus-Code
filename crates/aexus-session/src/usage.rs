use aexus_contract::SessionEventKind;
use serde::{Deserialize, Serialize};

/// Whether a provider's reported `input_tokens` includes `cache_read_tokens`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheReadSemantics {
    /// Anthropic/Claude & Kilo: `input_tokens` excludes `cache_read_tokens`.
    Exclusive,
    /// OpenAI/Codex, Gemini, DeepSeek: `input_tokens` includes `cache_read_tokens`.
    Inclusive,
    /// Infer from `reported_total` vs `raw_in + out + cache_read + cache_write`.
    Auto,
}

/// Raw usage fields extracted from any engine's wire payload before normalization.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RawTokenUsage {
    pub raw_input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub reported_total_tokens: Option<u64>,
    pub context_window_tokens: Option<u64>,
}

/// Canonical normalized token usage satisfying the strict invariant:
/// `total_tokens == non_cached_input_tokens + output_tokens + cache_read_tokens + cache_write_tokens`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NormalizedUsage {
    pub non_cached_input_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub context_window_tokens: Option<u64>,
}

impl NormalizedUsage {
    /// Normalizes raw provider usage according to cache-read semantics and enforces
    /// `total_tokens == non_cached_input_tokens + output_tokens + cache_read_tokens + cache_write_tokens`.
    pub fn normalize(raw: RawTokenUsage, semantics: CacheReadSemantics) -> Self {
        let is_inclusive = match semantics {
            CacheReadSemantics::Exclusive => false,
            CacheReadSemantics::Inclusive => true,
            CacheReadSemantics::Auto => {
                if raw.cache_read_tokens == 0 || raw.raw_input_tokens < raw.cache_read_tokens {
                    false
                } else if let Some(reported_total) = raw.reported_total_tokens {
                    let exclusive_sum = raw
                        .raw_input_tokens
                        .saturating_add(raw.output_tokens)
                        .saturating_add(raw.cache_read_tokens)
                        .saturating_add(raw.cache_write_tokens);
                    reported_total < exclusive_sum
                } else {
                    false
                }
            }
        };

        let non_cached_input_tokens = if is_inclusive {
            raw.raw_input_tokens.saturating_sub(raw.cache_read_tokens)
        } else {
            raw.raw_input_tokens
        };

        let total_tokens = non_cached_input_tokens
            .saturating_add(raw.output_tokens)
            .saturating_add(raw.cache_read_tokens)
            .saturating_add(raw.cache_write_tokens);

        Self {
            non_cached_input_tokens,
            cache_read_tokens: raw.cache_read_tokens,
            cache_write_tokens: raw.cache_write_tokens,
            output_tokens: raw.output_tokens,
            total_tokens,
            context_window_tokens: raw.context_window_tokens,
        }
    }

    pub fn to_event_kind(self) -> SessionEventKind {
        SessionEventKind::UsageUpdate {
            non_cached_input_tokens: self.non_cached_input_tokens,
            cache_read_tokens: self.cache_read_tokens,
            cache_write_tokens: self.cache_write_tokens,
            output_tokens: self.output_tokens,
            total_tokens: self.total_tokens,
            context_window_tokens: self.context_window_tokens,
        }
    }
}

/// Fallback token estimator when an engine omits usage mid-stream:
/// `ceil(cjk_chars * 1.15 + non_cjk_chars / 4.0)`.
pub fn estimate_tokens(text: &str) -> u64 {
    if text.is_empty() {
        return 0;
    }
    let mut cjk_chars: u64 = 0;
    let mut non_cjk_chars: u64 = 0;
    for ch in text.chars() {
        if is_cjk_char(ch) {
            cjk_chars += 1;
        } else {
            non_cjk_chars += 1;
        }
    }
    let estimate = (cjk_chars as f64) * 1.15 + (non_cjk_chars as f64) / 4.0;
    estimate.ceil() as u64
}

fn is_cjk_char(ch: char) -> bool {
    let cp = ch as u32;
    matches!(
        cp,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x3000..=0x303F
            | 0x3040..=0x309F
            | 0x30A0..=0x30FF
            | 0xAC00..=0xD7AF
            | 0x20000..=0x2A6DF
    )
}

/// Single-turn context window occupancy tracker.
///
/// Tracks ONLY the latest step's context occupancy (`non_cached_in + cache_read + cache_write + out`)
/// and NEVER sums across turns.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SingleTurnContextTracker {
    pub context_used_tokens: u64,
    pub context_window_tokens: u64,
}

impl SingleTurnContextTracker {
    pub const fn new(context_window_tokens: u64) -> Self {
        Self {
            context_used_tokens: 0,
            context_window_tokens,
        }
    }

    /// Replaces the current single-turn occupancy with the latest step's normalized total.
    pub fn record_step(&mut self, usage: NormalizedUsage) {
        self.context_used_tokens = usage.total_tokens;
        if let Some(window) = usage.context_window_tokens
            && window > 0
        {
            self.context_window_tokens = window;
        }
    }

    pub fn set_window(&mut self, window_tokens: u64) {
        if window_tokens > 0 {
            self.context_window_tokens = window_tokens;
        }
    }

    /// Occupancy ratio in `[0.0, 1.0+]`, or `0.0` if window is zero.
    pub fn occupancy_ratio(&self) -> f64 {
        if self.context_window_tokens == 0 {
            0.0
        } else {
            self.context_used_tokens as f64 / self.context_window_tokens as f64
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_exclusive_and_inclusive_cache_semantics() {
        // Claude (exclusive): raw_in=1000, cache_read=8000, cache_write=500, out=200 => total=9700
        let claude = NormalizedUsage::normalize(
            RawTokenUsage {
                raw_input_tokens: 1000,
                output_tokens: 200,
                cache_read_tokens: 8000,
                cache_write_tokens: 500,
                reported_total_tokens: Some(9700),
                context_window_tokens: Some(200_000),
            },
            CacheReadSemantics::Exclusive,
        );
        assert_eq!(claude.non_cached_input_tokens, 1000);
        assert_eq!(claude.total_tokens, 9700);

        // Codex (inclusive): raw_in=9000 includes cache_read=8000 => non_cached=1000, total=9200
        let codex = NormalizedUsage::normalize(
            RawTokenUsage {
                raw_input_tokens: 9000,
                output_tokens: 200,
                cache_read_tokens: 8000,
                cache_write_tokens: 0,
                reported_total_tokens: Some(9200),
                context_window_tokens: Some(256_000),
            },
            CacheReadSemantics::Inclusive,
        );
        assert_eq!(codex.non_cached_input_tokens, 1000);
        assert_eq!(codex.total_tokens, 9200);

        // Auto detection catches inclusive when reported_total < raw_in + out + cache_read
        let auto = NormalizedUsage::normalize(
            RawTokenUsage {
                raw_input_tokens: 9000,
                output_tokens: 200,
                cache_read_tokens: 8000,
                cache_write_tokens: 0,
                reported_total_tokens: Some(9200),
                context_window_tokens: None,
            },
            CacheReadSemantics::Auto,
        );
        assert_eq!(auto.non_cached_input_tokens, 1000);
        assert_eq!(auto.total_tokens, 9200);
    }

    #[test]
    fn single_turn_tracker_replaces_instead_of_summing() {
        let mut tracker = SingleTurnContextTracker::new(200_000);
        tracker.record_step(NormalizedUsage {
            non_cached_input_tokens: 1000,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            output_tokens: 500,
            total_tokens: 1500,
            context_window_tokens: None,
        });
        assert_eq!(tracker.context_used_tokens, 1500);

        tracker.record_step(NormalizedUsage {
            non_cached_input_tokens: 200,
            cache_read_tokens: 1500,
            cache_write_tokens: 0,
            output_tokens: 300,
            total_tokens: 2000,
            context_window_tokens: Some(1_000_000),
        });
        // Latest turn only (2000), NOT 1500 + 2000 = 3500!
        assert_eq!(tracker.context_used_tokens, 2000);
        assert_eq!(tracker.context_window_tokens, 1_000_000);
    }

    #[test]
    fn estimate_tokens_handles_ascii_and_cjk() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("abcd"), 1);
        assert_eq!(estimate_tokens("你好世界"), 5); // ceil(4 * 1.15) = 5
    }
}
