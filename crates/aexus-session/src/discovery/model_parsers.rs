use std::collections::HashMap;

use aexus_contract::{EngineKind, ModelDescriptor, ThinkingEffort};

use super::models::{
    build_model_descriptor, is_valid_model_id_token, strip_antigravity_effort_suffix,
    supported_efforts_for_model,
};

fn strip_ansi_codes(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                // CSI: ESC [ ... [@-~]
                Some('[') => {
                    let _ = chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                // OSC: ESC ] ... (BEL | ESC \)
                Some(']') => {
                    let _ = chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            let _ = chars.next();
                            break;
                        }
                    }
                }
                // Charset selection: ESC ( X or ESC ) X
                Some('(' | ')') => {
                    let _ = chars.next();
                    let _ = chars.next();
                }
                // Other 2-char escape sequences
                Some(next) if next.is_ascii() && !next.is_ascii_control() => {
                    let _ = chars.next();
                }
                _ => {}
            }
        } else {
            out.push(ch);
        }
    }
    out
}

pub(crate) fn parse_compact_token_count(raw: &str) -> Option<u64> {
    let s = raw
        .trim()
        .trim_matches(|c| c == '[' || c == ']')
        .replace(',', "")
        .to_ascii_lowercase();
    if s.is_empty() {
        return None;
    }
    const MAX_SAFE_F64: f64 = u64::MAX as f64;
    if let Some(num) = s.strip_suffix('m') {
        let v: f64 = num.trim().parse().ok()?;
        let scaled = v * 1_000_000.0;
        if scaled.is_finite() && scaled >= 1.0 && scaled <= MAX_SAFE_F64 {
            return Some(scaled.round() as u64);
        }
        return None;
    }
    if let Some(num) = s.strip_suffix('k') {
        let v: f64 = num.trim().parse().ok()?;
        let scaled = v * 1_000.0;
        if scaled.is_finite() && scaled >= 1.0 && scaled <= MAX_SAFE_F64 {
            return Some(scaled.round() as u64);
        }
        return None;
    }
    s.parse::<u64>().ok().filter(|&n| n > 0)
}

fn strip_effort_label_suffix(label: &str) -> &str {
    let trimmed = label.trim();
    for suffix in [
        " (xhigh)",
        " (high)",
        " (medium)",
        " (low)",
        " (XHigh)",
        " (High)",
        " (Medium)",
        " (Low)",
        " - xhigh",
        " - high",
        " - medium",
        " - low",
    ] {
        if let Some(stripped) = trimmed.strip_suffix(suffix) {
            return stripped.trim();
        }
    }
    trimmed
}

/// Parses `agy models` output (`rawId\tDisplayName` or whitespace-separated) in priority order
/// and folds `-(low|medium|high|xhigh)$` variants into canonical base `ModelDescriptor`s with
/// exact supported effort tiers and strict `gemini-4-carbon` clamping.
pub fn parse_agy_models_output(output: &str) -> Vec<ModelDescriptor> {
    struct Entry {
        id: String,
        display_name: String,
        efforts: Vec<ThinkingEffort>,
    }

    let clean_out = strip_ansi_codes(output);
    let mut order: Vec<Entry> = Vec::new();
    let mut idx_by_lower: HashMap<String, usize> = HashMap::new();

    for line in clean_out.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with("---") {
            continue;
        }
        let low_line = trimmed.to_ascii_lowercase();
        if low_line.starts_with("fetching ")
            || low_line == "fetching"
            || low_line.starts_with("loading ")
            || low_line.starts_with("error:")
            || low_line.starts_with("usage:")
            || low_line.starts_with("model ")
            || low_line.starts_with("model\t")
        {
            continue;
        }

        let (raw_id, raw_label) = if let Some((id, label)) = trimmed.split_once('\t') {
            (id.trim(), label.trim())
        } else if let Some((id, label)) = trimmed.split_once("  ") {
            (id.trim(), label.trim())
        } else if !trimmed.chars().any(char::is_whitespace) {
            (trimmed, trimmed)
        } else {
            continue;
        };
        if !is_valid_model_id_token(raw_id)
            || !raw_id.bytes().all(|b| {
                b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':' | b'/')
            })
        {
            continue;
        }

        let (base_id, parsed_effort) = strip_antigravity_effort_suffix(raw_id);
        let clean_label = strip_effort_label_suffix(raw_label);
        let base_lower = base_id.to_ascii_lowercase();

        let idx = if let Some(&existing) = idx_by_lower.get(&base_lower) {
            existing
        } else {
            let i = order.len();
            order.push(Entry {
                id: base_id.to_owned(),
                display_name: if clean_label.is_empty() {
                    base_id.to_owned()
                } else {
                    clean_label.to_owned()
                },
                efforts: Vec::new(),
            });
            idx_by_lower.insert(base_lower, i);
            i
        };

        if let Some(effort) = parsed_effort
            && !order[idx].efforts.contains(&effort)
        {
            order[idx].efforts.push(effort);
        }
    }

    order
        .into_iter()
        .map(|mut entry| {
            if entry.efforts.is_empty() {
                entry.efforts = supported_efforts_for_model(EngineKind::Antigravity, &entry.id);
            }
            build_model_descriptor(
                EngineKind::Antigravity,
                entry.id,
                Some(entry.display_name),
                Some(entry.efforts),
                None,
            )
        })
        .collect()
}

/// Parses `kilo models` / `opencode models` output (`providerID/modelID [label]`).
pub fn parse_slash_models_output(engine: EngineKind, output: &str) -> Vec<ModelDescriptor> {
    let clean = strip_ansi_codes(output);
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in clean.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || !trimmed.contains('/') {
            continue;
        }
        let (id, label) = match trimmed.split_once(char::is_whitespace) {
            Some((a, b)) => (a.trim(), b.trim()),
            None => (trimmed, trimmed),
        };
        if !is_valid_model_id_token(id) || !seen.insert(id.to_ascii_lowercase()) {
            continue;
        }
        out.push(build_model_descriptor(
            engine,
            id.to_owned(),
            Some(if label.is_empty() { id } else { label }.to_owned()),
            None,
            None,
        ));
    }
    out
}

/// Parses `pi --list-models` tabular or `provider/model` output.
pub fn parse_pi_list_models_output(output: &str) -> Vec<ModelDescriptor> {
    let clean = strip_ansi_codes(output);
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut context_col: Option<usize> = None;
    let mut thinking_col: Option<usize> = None;

    for raw_line in clean.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("---") || line.starts_with("===") {
            continue;
        }
        let low = line.to_ascii_lowercase();
        if low.starts_with("provider") && low.contains("model") {
            let cols: Vec<&str> = low.split_whitespace().collect();
            context_col = cols.iter().position(|&c| c == "context");
            thinking_col = cols.iter().position(|&c| c == "thinking");
            continue;
        }
        if low.starts_with("no models")
            || low.starts_with("error")
            || low.starts_with("warning")
            || low.starts_with("usage")
            || low.starts_with("fetching")
            || low.starts_with("loading")
            || line.starts_with('/')
        {
            continue;
        }
        if !line.chars().any(char::is_whitespace)
            && line.contains('/')
            && is_valid_model_id_token(line)
        {
            if seen.insert(line.to_ascii_lowercase()) {
                out.push(build_model_descriptor(
                    EngineKind::Pi,
                    line.to_owned(),
                    None,
                    None,
                    None,
                ));
            }
            continue;
        }
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 2 && !cols[0].contains(':') && !cols[1].ends_with('.') {
            let full_id = if cols[1].contains('/') {
                cols[1].to_owned()
            } else {
                format!("{}/{}", cols[0], cols[1])
            };
            if !is_valid_model_id_token(&full_id) || !seen.insert(full_id.to_ascii_lowercase()) {
                continue;
            }
            let ctx = context_col
                .and_then(|idx| cols.get(idx))
                .and_then(|tok| parse_compact_token_count(tok));
            let explicit_effs = thinking_col.and_then(|idx| cols.get(idx)).and_then(|tok| {
                if tok.eq_ignore_ascii_case("no") || tok.eq_ignore_ascii_case("false") {
                    Some(Vec::new())
                } else {
                    None
                }
            });
            out.push(build_model_descriptor(
                EngineKind::Pi,
                full_id,
                None,
                explicit_effs,
                ctx,
            ));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::discovery::models::{
        infer_context_window, normalize_claude_model_and_effort, resolve_antigravity_wire_model,
    };

    #[test]
    fn agy_models_parsing_folds_variants_and_clamps_gemini_4_carbon() {
        let sample = "\
gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)
gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)
gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)
gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)
gemini-4-carbon-low\tGemini 4 Carbon (Low)
gemini-4-carbon-medium\tGemini 4 Carbon (Medium)
gemini-4-carbon-high\tGemini 4 Carbon (High)
gemini-4-carbon-xhigh\tGemini 4 Carbon (XHigh)
";
        let models = parse_agy_models_output(sample);
        let hydrogen = models.iter().find(|m| m.id == "gemini-4-hydrogen").unwrap();
        assert_eq!(
            hydrogen.supported_efforts,
            vec![
                ThinkingEffort::Low,
                ThinkingEffort::Medium,
                ThinkingEffort::High,
                ThinkingEffort::XHigh
            ]
        );

        let carbon = models.iter().find(|m| m.id == "gemini-4-carbon").unwrap();
        assert_eq!(
            carbon.supported_efforts,
            vec![
                ThinkingEffort::Low,
                ThinkingEffort::Medium,
                ThinkingEffort::High
            ],
            "gemini-4-carbon must NEVER expose xhigh"
        );
        assert!(!carbon.supported_efforts.contains(&ThinkingEffort::XHigh));

        assert_eq!(
            resolve_antigravity_wire_model("gemini-4-carbon", Some(ThinkingEffort::XHigh), None),
            "gemini-4-carbon-high"
        );
        assert_eq!(
            resolve_antigravity_wire_model("gemini-4-hydrogen", Some(ThinkingEffort::XHigh), None),
            "gemini-4-hydrogen-xhigh"
        );
        assert_eq!(
            resolve_antigravity_wire_model("Hydrogen Medium", None, None),
            "gemini-4-hydrogen-medium"
        );
        assert_eq!(
            resolve_antigravity_wire_model("Gemini 4 Hydrogen (Medium)", None, None),
            "gemini-4-hydrogen-medium"
        );
        assert_eq!(infer_context_window("Hydrogen Medium"), 1_000_000);
        assert_eq!(
            normalize_claude_model_and_effort("Deepseek Flash low", None),
            ("deepseek-flash".to_owned(), Some(ThinkingEffort::Low))
        );
        assert_eq!(
            normalize_claude_model_and_effort("DeepSeek Flash [1m] (Low)", None),
            ("deepseek-flash[1m]".to_owned(), Some(ThinkingEffort::Low))
        );
    }

    #[test]
    fn agy_and_pi_parsers_skip_headers_preserve_order_and_parse_context_windows() {
        let agy_live = "\
Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)
gemini-pro-orchestrator\tOrchestrator (Carbon)
gpt-oss-120b-medium\tGPT-OSS 120B (Medium)
";
        let agy_models = parse_agy_models_output(agy_live);
        assert_eq!(agy_models.len(), 4);
        assert_eq!(agy_models[0].id, "gemini-4-neon");
        assert_eq!(agy_models[1].id, "gemini-4-hydrogen");
        assert_eq!(agy_models[2].id, "gemini-pro-orchestrator");
        assert!(agy_models[2].supported_efforts.is_empty());
        assert_eq!(agy_models[3].id, "gpt-oss-120b");
        assert_eq!(agy_models[3].supported_efforts, vec![ThinkingEffort::Medium]);

        let pi_live = "\
provider      model                context  max-out  thinking  images
group-openai  gpt-5.2              400K     32.8K    yes       yes
group-openai  gpt-4o               128K     16K      no        yes
";
        let pi_models = parse_pi_list_models_output(pi_live);
        assert_eq!(pi_models.len(), 2);
        assert_eq!(pi_models[0].id, "group-openai/gpt-5.2");
        assert_eq!(pi_models[0].context_window, 400_000);
        assert!(!pi_models[0].supported_efforts.is_empty());
        assert_eq!(pi_models[1].id, "group-openai/gpt-4o");
        assert_eq!(pi_models[1].context_window, 128_000);
        assert!(pi_models[1].supported_efforts.is_empty());

        assert_eq!(infer_context_window("deepseek-flash[1m]"), 1_000_000);
        assert_eq!(
            supported_efforts_for_model(EngineKind::Claude, "deepseek-flash[1m]"),
            vec![
                ThinkingEffort::Low,
                ThinkingEffort::Medium,
                ThinkingEffort::High,
                ThinkingEffort::Max
            ]
        );
    }

    #[test]
    fn ansi_osc_sequences_and_nonfinite_token_counts_are_handled_safely() {
        let noisy = "\x1b]0;kilo models\x07\x1b[32manthropic/claude-sonnet-4-6\x1b[0m  Claude Sonnet 4.6\n";
        let parsed = parse_slash_models_output(EngineKind::Kilo, noisy);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, "anthropic/claude-sonnet-4-6");

        assert_eq!(parse_compact_token_count("200,000"), Some(200_000));
        assert_eq!(parse_compact_token_count("[1.5m]"), Some(1_500_000));
        assert_eq!(parse_compact_token_count("NaNm"), None);
        assert_eq!(parse_compact_token_count("infk"), None);
        assert_eq!(parse_compact_token_count("-50k"), None);
        assert_eq!(parse_compact_token_count("0"), None);
    }
}
