use aexus_contract::{EngineKind, ModelDescriptor, ThinkingEffort};

pub use super::model_parsers::{
    parse_agy_models_output, parse_pi_list_models_output, parse_slash_models_output,
};
use super::model_parsers::parse_compact_token_count;

fn normalize_model_key_for_efforts(model_id: &str) -> String {
    let mut s = model_id.trim().to_ascii_lowercase();
    if let Some(bracket_idx) = s.rfind('[')
        && s.ends_with(']')
    {
        s.truncate(bracket_idx);
        s = s.trim().to_owned();
    }
    if let Some((_, after_slash)) = s.split_once('/')
        && !after_slash.is_empty()
    {
        s = after_slash.to_owned();
    }
    if let Some((_, after_vendor)) = s.split_once("--")
        && !after_vendor.is_empty()
    {
        s = after_vendor.to_owned();
    }
    s
}

/// Exact per-engine / per-model thinking effort matrix.
pub fn supported_efforts_for_model(engine: EngineKind, model_id: &str) -> Vec<ThinkingEffort> {
    let normalized_claude = if engine == EngineKind::Claude {
        normalize_claude_model_and_effort(model_id, None).0
    } else {
        model_id.to_owned()
    };
    let m = normalize_model_key_for_efforts(&normalized_claude);
    let agy_norm = normalize_antigravity_model_and_effort(&m, None).0;
    let base = agy_norm.as_str();

    match engine {
        EngineKind::Antigravity => {
            if base.contains("gemini-4-neon") || base.contains("gemini-4-hydrogen") {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                    ThinkingEffort::XHigh,
                ]
            } else if base.contains("gemini-4-carbon")
                || base.contains("gemini-4-argon")
                || base.contains("gemini-3.8-flash")
            {
                // STRICT: gemini-4-carbon NEVER exposes XHigh!
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                ]
            } else if base.contains("gpt-oss-120b") || base.starts_with("gpt-oss") {
                vec![ThinkingEffort::Medium]
            } else if base.contains("gemini-pro-orchestrator")
                || base.starts_with("claude-3-")
                || base.starts_with("claude-3.5")
                || base.starts_with("gemini-1.5-")
                || (base.contains("gemini-2.0") && !base.contains("thinking"))
            {
                vec![]
            } else if base.starts_with("claude-")
                || base.starts_with("gemini-2.5")
                || base.starts_with("gemini-3")
                || base.starts_with("gemini-4")
            {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                ]
            } else {
                vec![]
            }
        }
        EngineKind::Claude => {
            if m.starts_with("claude-3-")
                || m.starts_with("claude-3.5")
                || m == "deepseek-chat"
                || m.starts_with("gpt-4o")
                || m.starts_with("gpt-4.1")
            {
                vec![]
            } else if m.contains("claude-opus-4-6")
                || m.starts_with("claude-opus-5")
                || m.starts_with("claude-sonnet-5")
                || m == "opus"
                || m == "sonnet"
                || m.contains("deepseek-flash")
                || m.contains("deepseek-v4")
                || m.contains("deepseek-v3.1")
                || m.contains("deepseek-v3.2")
                || m.contains("qwen3")
            {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                    ThinkingEffort::Max,
                ]
            } else {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                ]
            }
        }
        EngineKind::Codex => {
            if m.starts_with("gpt-4o")
                || m.starts_with("gpt-4.1")
                || m == "gpt-4"
                || m.starts_with("gpt-5-chat")
            {
                vec![]
            } else if m.contains("gpt-5.6-terra")
                || m.contains("gpt-6-terra")
                || m.starts_with("gpt-6")
                || m.starts_with("gpt-5.6")
            {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                    ThinkingEffort::XHigh,
                    ThinkingEffort::Max,
                ]
            } else if m.starts_with("gpt-5.4")
                || m.starts_with("gpt-5.3")
                || m.starts_with("gpt-5.2")
                || m.starts_with("gpt-5.1-codex-max")
            {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                    ThinkingEffort::XHigh,
                ]
            } else if m.starts_with("gpt-5.1-codex-mini") {
                vec![ThinkingEffort::Medium, ThinkingEffort::High]
            } else {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                ]
            }
        }
        EngineKind::Dsh => {
            if m.contains("deepseek-chat") {
                vec![]
            } else if m.contains("deepseek-reasoner") || m.contains("deepseek-r1") {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::High,
                    ThinkingEffort::Max,
                ]
            } else {
                vec![
                    ThinkingEffort::Off,
                    ThinkingEffort::Low,
                    ThinkingEffort::High,
                    ThinkingEffort::Max,
                ]
            }
        }
        EngineKind::Kilo => {
            if m.contains("deepseek-chat")
                || m.contains("gpt-4o")
                || m.contains("claude-3-")
                || m.contains("claude-3.5")
            {
                vec![]
            } else if m.contains("deepseek-reasoner") || m.contains("deepseek-r1") {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::High,
                    ThinkingEffort::Max,
                ]
            } else if m.contains("haiku") {
                vec![
                    ThinkingEffort::Off,
                    ThinkingEffort::Low,
                    ThinkingEffort::High,
                ]
            } else {
                vec![
                    ThinkingEffort::Off,
                    ThinkingEffort::Low,
                    ThinkingEffort::High,
                    ThinkingEffort::Max,
                ]
            }
        }
        EngineKind::Opencode => {
            if m.contains("deepseek-chat")
                || m.contains("gpt-4o")
                || m.contains("claude-3-")
                || m.contains("claude-3.5")
            {
                vec![]
            } else if m.contains("haiku")
                || m.contains("o3")
                || m.contains("deepseek-reasoner")
                || m.contains("gemini-4-carbon")
            {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                ]
            } else {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                    ThinkingEffort::XHigh,
                ]
            }
        }
        EngineKind::Cline => {
            if m.contains("deepseek-chat")
                || m.contains("gpt-4o")
                || m.contains("claude-3-")
                || m.contains("claude-3.5")
            {
                vec![]
            } else if m.contains("deepseek-reasoner") || m.contains("gemini-4-carbon") {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                ]
            } else if m.contains("haiku") {
                vec![
                    ThinkingEffort::Off,
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                ]
            } else {
                vec![
                    ThinkingEffort::Off,
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                    ThinkingEffort::XHigh,
                ]
            }
        }
        EngineKind::Pi => {
            if m.contains("deepseek-chat")
                || m.contains("gpt-4o")
                || m.contains("claude-3-")
                || m.contains("claude-3.5")
            {
                vec![]
            } else if m.contains("claude-opus-4-6")
                || m.starts_with("gpt-5.")
                || m.starts_with("gpt-6")
                || m.contains("gemini-4-neon")
                || m.contains("gemini-4-hydrogen")
            {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                    ThinkingEffort::XHigh,
                ]
            } else if m.contains("deepseek-flash") || m.contains("deepseek-v4") {
                vec![
                    ThinkingEffort::Off,
                    ThinkingEffort::Low,
                    ThinkingEffort::High,
                    ThinkingEffort::XHigh,
                ]
            } else if m.contains("gemini-4-carbon") {
                vec![
                    ThinkingEffort::Off,
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                ]
            } else {
                vec![
                    ThinkingEffort::Low,
                    ThinkingEffort::Medium,
                    ThinkingEffort::High,
                ]
            }
        }
    }
}

/// Clamps a requested effort against either dynamically probed supported tiers or the
/// static per-engine matrix, while enforcing hard safety rules (e.g. `gemini-4-carbon` NEVER allows `XHigh`).
pub fn clamp_effort_for_model(
    engine: EngineKind,
    model_id: &str,
    requested: Option<ThinkingEffort>,
    dynamic_supported: Option<&[ThinkingEffort]>,
) -> Option<ThinkingEffort> {
    let req = requested?;
    let mut supported = match dynamic_supported {
        Some(s) if !s.is_empty() => s.to_vec(),
        _ => supported_efforts_for_model(engine, model_id),
    };
    enforce_hard_effort_caps(model_id, &mut supported);
    req.clamp_to_supported(&supported)
}

/// Hard safety caps that apply even if dynamic probe output is noisy.
pub(crate) fn enforce_hard_effort_caps(model_id: &str, supported: &mut Vec<ThinkingEffort>) {
    let agy_base = normalize_antigravity_model_and_effort(model_id, None).0;
    if agy_base.contains("gemini-4-carbon") {
        supported.retain(|e| !matches!(e, ThinkingEffort::XHigh | ThinkingEffort::Max));
    }
}

fn parse_trailing_effort_label(raw: &str) -> (&str, Option<ThinkingEffort>) {
    let trimmed = raw.trim();
    if let Some(open_paren) = trimmed.rfind('(')
        && trimmed.ends_with(')')
    {
        let inside = trimmed[open_paren + 1..trimmed.len() - 1].trim();
        let eff = match inside.to_ascii_lowercase().as_str() {
            "xhigh" => Some(ThinkingEffort::XHigh),
            "max" => Some(ThinkingEffort::Max),
            "high" => Some(ThinkingEffort::High),
            "medium" => Some(ThinkingEffort::Medium),
            "low" => Some(ThinkingEffort::Low),
            "off" | "none" => Some(ThinkingEffort::Off),
            _ => None,
        };
        if let Some(e) = eff {
            let prefix = trimmed[..open_paren].trim();
            if !prefix.is_empty() {
                return (prefix, Some(e));
            }
        }
    }
    if let Some(last_ws) = trimmed.rfind(char::is_whitespace) {
        let token = trimmed[last_ws..].trim();
        let eff = match token.to_ascii_lowercase().as_str() {
            "xhigh" => Some(ThinkingEffort::XHigh),
            "max" => Some(ThinkingEffort::Max),
            "high" => Some(ThinkingEffort::High),
            "medium" => Some(ThinkingEffort::Medium),
            "low" => Some(ThinkingEffort::Low),
            "off" | "none" => Some(ThinkingEffort::Off),
            _ => None,
        };
        if let Some(e) = eff {
            let prefix = trimmed[..last_ws].trim();
            if !prefix.is_empty() {
                return (prefix, Some(e));
            }
        }
    }
    strip_antigravity_effort_suffix(trimmed)
}

/// Normalizes friendly Antigravity display labels or shorthand (e.g. "Hydrogen Medium",
/// "Gemini 4 Hydrogen (Medium)", "carbon") into canonical base model ID + optional effort.
pub fn normalize_antigravity_model_and_effort(
    raw_model: &str,
    explicit_effort: Option<ThinkingEffort>,
) -> (String, Option<ThinkingEffort>) {
    let (base_raw, embedded) = parse_trailing_effort_label(raw_model);
    let collapsed: String = base_raw
        .trim()
        .to_ascii_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-");
    let canonical = match collapsed.as_str() {
        "hydrogen" | "gemini-4-hydrogen" => "gemini-4-hydrogen".to_owned(),
        "carbon" | "gemini-4-carbon" => "gemini-4-carbon".to_owned(),
        "neon" | "gemini-4-neon" => "gemini-4-neon".to_owned(),
        "argon" | "gemini-4-argon" => "gemini-4-argon".to_owned(),
        "gemini-3.8-flash" | "flash" => "gemini-3.8-flash".to_owned(),
        "orchestrator" | "orchestrator-(carbon)" | "gemini-pro-orchestrator" => {
            "gemini-pro-orchestrator".to_owned()
        }
        "orchestrator-(neon)" | "gemini-pro-orchestrator-neon" => {
            "gemini-pro-orchestrator-neon".to_owned()
        }
        "orchestrator-(argon)" | "gemini-pro-orchestrator-argon" => {
            "gemini-pro-orchestrator-argon".to_owned()
        }
        "claude-opus-5.5" | "claude-opus-5-5" => "claude-opus-5-5".to_owned(),
        "claude-sonnet-5.5" | "claude-sonnet-5-5" => "claude-sonnet-5-5".to_owned(),
        "gpt-oss-120b" => "gpt-oss-120b".to_owned(),
        _ => collapsed,
    };
    (canonical, explicit_effort.or(embedded))
}

/// Normalizes friendly Claude Code model labels and embedded effort suffixes
/// (e.g. "Deepseek Flash low", "DeepSeek Flash (Low)", "deepseek-flash[1m] low")
/// into canonical CLI model ID + optional effort while preserving case and `[1m]` suffixes.
pub fn normalize_claude_model_and_effort(
    raw_model: &str,
    explicit_effort: Option<ThinkingEffort>,
) -> (String, Option<ThinkingEffort>) {
    let (base_raw, embedded) = parse_trailing_effort_label(raw_model);
    let trimmed = base_raw.trim();
    let (core_raw, bracket_suffix) = if let Some(open) = trimmed.rfind('[')
        && trimmed.ends_with(']')
    {
        (trimmed[..open].trim(), Some(&trimmed[open..]))
    } else {
        (trimmed, None)
    };
    let collapsed: String = core_raw
        .to_ascii_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join("-");
    let mapped_core = match collapsed.as_str() {
        "deepseek-flash" => "deepseek-flash".to_owned(),
        "deepseek-v4-pro" => "deepseek-v4-pro".to_owned(),
        "deepseek-v4" => "deepseek-v4".to_owned(),
        "deepseek-reasoner" => "deepseek-reasoner".to_owned(),
        "deepseek-chat" => "deepseek-chat".to_owned(),
        "claude-sonnet-4.6" | "claude-sonnet-4-6" => "claude-sonnet-4-6".to_owned(),
        "claude-opus-4.6" | "claude-opus-4-6" => "claude-opus-4-6".to_owned(),
        "claude-haiku-4.5" | "claude-haiku-4-5" => "claude-haiku-4-5".to_owned(),
        _ => core_raw.to_owned(),
    };
    let final_model = match bracket_suffix {
        Some(sfx) => format!("{mapped_core}{sfx}"),
        None => mapped_core,
    };
    (final_model, explicit_effort.or(embedded))
}

/// Splits an Antigravity wire model ID like `gemini-4-hydrogen-medium` into
/// `("gemini-4-hydrogen", Some(ThinkingEffort::Medium))`.
pub fn strip_antigravity_effort_suffix(raw_id: &str) -> (&str, Option<ThinkingEffort>) {
    for (suffix, effort) in [
        ("-xhigh", ThinkingEffort::XHigh),
        ("-high", ThinkingEffort::High),
        ("-medium", ThinkingEffort::Medium),
        ("-low", ThinkingEffort::Low),
    ] {
        if raw_id.len() > suffix.len() {
            let split_at = raw_id.len() - suffix.len();
            if raw_id.is_char_boundary(split_at)
                && raw_id[split_at..].eq_ignore_ascii_case(suffix)
            {
                return (&raw_id[..split_at], Some(effort));
            }
        }
    }
    (raw_id, None)
}

/// Resolves an Antigravity canonical base model ID + requested effort into the exact wire ID
/// (e.g. `("gemini-4-carbon", Some(XHigh))` -> `"gemini-4-carbon-high"`,
/// `("Hydrogen Medium", None)` -> `"gemini-4-hydrogen-medium"`).
pub fn resolve_antigravity_wire_model(
    model_id: &str,
    effort: Option<ThinkingEffort>,
    dynamic_supported: Option<&[ThinkingEffort]>,
) -> String {
    let (base, desired) = normalize_antigravity_model_and_effort(model_id, effort);
    let clamped =
        clamp_effort_for_model(EngineKind::Antigravity, &base, desired, dynamic_supported);
    match clamped {
        Some(e)
            if matches!(
                e,
                ThinkingEffort::Low
                    | ThinkingEffort::Medium
                    | ThinkingEffort::High
                    | ThinkingEffort::XHigh
            ) =>
        {
            format!("{base}-{}", e.as_str())
        }
        _ => base,
    }
}

pub(crate) fn is_valid_model_id_token(raw: &str) -> bool {
    let t = raw.trim();
    if t.is_empty() || t.len() > 200 || t.chars().any(char::is_whitespace) {
        return false;
    }
    let low = t.to_ascii_lowercase();
    !matches!(
        low.as_str(),
        "default" | "none" | "null" | "undefined" | "fetching" | "loading" | "error:" | "usage:"
    ) && !t.starts_with('/')
}

pub(crate) fn build_model_descriptor(
    engine: EngineKind,
    id: String,
    display_name: Option<String>,
    explicit_efforts: Option<Vec<ThinkingEffort>>,
    explicit_ctx_window: Option<u64>,
) -> ModelDescriptor {
    let mut supported = match explicit_efforts {
        Some(effs) => effs,
        None => supported_efforts_for_model(engine, &id),
    };
    enforce_hard_effort_caps(&id, &mut supported);
    supported.sort_by_key(|e| e.rank());
    supported.dedup();
    let default_effort = if supported.contains(&ThinkingEffort::Medium) {
        Some(ThinkingEffort::Medium)
    } else if supported.contains(&ThinkingEffort::High) {
        Some(ThinkingEffort::High)
    } else if supported.contains(&ThinkingEffort::Low) {
        Some(ThinkingEffort::Low)
    } else {
        supported.first().copied()
    };
    let clean_label = display_name
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| id.clone());
    ModelDescriptor {
        context_window: explicit_ctx_window
            .filter(|&w| w > 0)
            .unwrap_or_else(|| infer_context_window(&id)),
        id,
        display_name: clean_label,
        engine,
        supported_efforts: supported,
        default_effort,
    }
}

pub fn infer_context_window(model_id: &str) -> u64 {
    let m = model_id.trim().to_ascii_lowercase();
    if let Some(open) = m.rfind('[')
        && m.ends_with(']')
        && let Some(parsed) = parse_compact_token_count(&m[open + 1..m.len() - 1])
        && parsed >= 4_096
    {
        return parsed;
    }
    let agy_norm = normalize_antigravity_model_and_effort(&m, None).0;
    if agy_norm.contains("gemini-4")
        || agy_norm.contains("gemini-3")
        || agy_norm.contains("gemini-2.5")
        || agy_norm.contains("gemini-pro-orchestrator")
        || m.contains("gpt-4.1")
    {
        1_000_000
    } else if m.contains("qwen3.8") || m.contains("512k") {
        512_000
    } else if m.contains("gpt-5.6") || m.contains("gpt-6") {
        400_000
    } else if m.contains("gpt-5") || m.contains("o3") || m.contains("o4") {
        256_000
    } else if m.contains("deepseek") || m.contains("gpt-4o") {
        128_000
    } else {
        200_000
    }
}

/// Static fallback catalog merged with dynamic probes so every engine has clean model metadata.
pub fn default_models_for_engine(engine: EngineKind) -> Vec<ModelDescriptor> {
    let entries: &[(&str, &str, u64)] = match engine {
        EngineKind::Claude => &[
            ("deepseek-flash", "DeepSeek Flash", 128_000),
            ("claude-sonnet-4-6", "Claude Sonnet 4.6", 200_000),
            ("claude-opus-4-6", "Claude Opus 4.6", 200_000),
            ("claude-haiku-4-5", "Claude Haiku 4.5", 200_000),
        ],
        EngineKind::Antigravity => &[
            ("gemini-4-hydrogen", "Gemini 4 Hydrogen", 1_000_000),
            ("gemini-4-carbon", "Gemini 4 Carbon", 1_000_000),
            ("gemini-4-neon", "Gemini 4 Neon", 1_000_000),
            ("claude-sonnet-4-6", "Claude Sonnet 4.6", 200_000),
        ],
        EngineKind::Codex => &[
            ("gpt-5.4", "GPT-5.4", 256_000),
            ("gpt-5.3-codex", "GPT-5.3 Codex", 256_000),
            ("gpt-5.1-codex-mini", "GPT-5.1 Codex Mini", 256_000),
        ],
        EngineKind::Kilo => &[
            ("anthropic/claude-sonnet-4-6", "Claude Sonnet 4.6", 200_000),
            ("deepseek/deepseek-reasoner", "DeepSeek Reasoner", 128_000),
        ],
        EngineKind::Opencode => &[
            ("anthropic/claude-sonnet-4-6", "Claude Sonnet 4.6", 200_000),
            ("openai/gpt-5.4", "GPT-5.4", 256_000),
        ],
        EngineKind::Dsh => &[
            ("deepseek-reasoner", "DeepSeek Reasoner", 128_000),
            ("deepseek-chat", "DeepSeek Chat", 128_000),
        ],
        EngineKind::Cline => &[
            ("claude-sonnet-4-6", "Claude Sonnet 4.6", 200_000),
            ("gemini-4-carbon", "Gemini 4 Carbon", 1_000_000),
        ],
        EngineKind::Pi => &[
            ("claude-opus-4-6", "Claude Opus 4.6", 200_000),
            ("deepseek-flash", "DeepSeek Flash", 128_000),
            ("gemini-4-carbon", "Gemini 4 Carbon", 1_000_000),
        ],
    };

    entries
        .iter()
        .map(|(id, display_name, ctx)| {
            build_model_descriptor(
                engine,
                (*id).to_owned(),
                Some((*display_name).to_owned()),
                None,
                Some(*ctx),
            )
        })
        .collect()
}

/// Merges dynamically probed models with static fallback models (dynamic entries take precedence,
/// case-insensitively deduplicated).
pub fn merge_models(
    dynamic: Vec<ModelDescriptor>,
    fallback: Vec<ModelDescriptor>,
) -> Vec<ModelDescriptor> {
    if dynamic.is_empty() {
        return fallback;
    }
    let mut out = Vec::with_capacity(dynamic.len() + fallback.len());
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for m in dynamic {
        if seen.insert(m.id.to_ascii_lowercase()) {
            out.push(m);
        }
    }
    for m in fallback {
        if seen.insert(m.id.to_ascii_lowercase()) {
            out.push(m);
        }
    }
    out
}
