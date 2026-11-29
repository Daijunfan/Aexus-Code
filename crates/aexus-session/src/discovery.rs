use std::collections::{BTreeMap, HashMap};
use std::env;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use aexus_contract::{EngineKind, EngineProbeStatus, ModelDescriptor, ThinkingEffort};
use chrono::Utc;
use tokio::process::Command;
use tokio::sync::{Mutex, watch};

/// Default TTL for cached engine probe results (30 seconds).
pub const DEFAULT_PROBE_TTL: Duration = Duration::from_secs(30);

/// Maximum time allowed for a non-interactive CLI probe command (`--version`, `models`).
pub const PROBE_CMD_TIMEOUT: Duration = Duration::from_secs(5);

/// Returns cross-platform augmented binary search directories so GUI launches
/// (e.g., macOS launchd with minimal `/usr/bin:/bin`) find all 8 installed CLIs.
pub fn augmented_search_dirs() -> Vec<PathBuf> {
    let mut dirs_out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && seen.insert(p.clone()) {
            dirs_out.push(p);
        }
    };

    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            push_unique(dir);
        }
    }

    #[cfg(unix)]
    {
        if let Some(home) = dirs::home_dir() {
            push_unique(home.join(".npm-global/bin"));
            push_unique(home.join(".gemini/bin"));
            push_unique(home.join(".antigravity/antigravity/bin"));
            push_unique(home.join(".local/bin"));
            push_unique(home.join(".cargo/bin"));
            push_unique(home.join(".bun/bin"));

            // Scan ~/.nvm/versions/node/*/bin (newest versions first)
            let nvm_node_dir = home.join(".nvm/versions/node");
            if let Ok(entries) = std::fs::read_dir(&nvm_node_dir) {
                let mut versions: Vec<PathBuf> = entries
                    .filter_map(|e| e.ok())
                    .map(|e| e.path().join("bin"))
                    .filter(|p| p.is_dir())
                    .collect();
                versions.sort();
                versions.reverse();
                for v in versions {
                    push_unique(v);
                }
            }
        }
        push_unique(PathBuf::from("/opt/homebrew/bin"));
        push_unique(PathBuf::from("/usr/local/bin"));
        push_unique(PathBuf::from("/Applications/Gemini.app/Contents/Helpers"));
        push_unique(PathBuf::from("/usr/bin"));
        push_unique(PathBuf::from("/bin"));
    }

    #[cfg(windows)]
    {
        if let Some(appdata) = env::var_os("APPDATA") {
            push_unique(PathBuf::from(&appdata).join("npm"));
        }
        if let Some(local_appdata) = env::var_os("LOCALAPPDATA") {
            let base = PathBuf::from(&local_appdata);
            push_unique(base.clone());
            push_unique(base.join("Programs"));
            push_unique(base.join("Microsoft").join("WinGet").join("Links"));
        }
        if let Some(home) = dirs::home_dir() {
            push_unique(home.join(".cargo").join("bin"));
            push_unique(home.join(".local").join("bin"));
            push_unique(home.join(".gemini").join("bin"));
            push_unique(home.join(".bun").join("bin"));
        }
    }

    dirs_out
}

/// Joins `augmented_search_dirs()` into a platform-appropriate `PATH` string.
pub fn augmented_path_env() -> String {
    let dirs = augmented_search_dirs();
    env::join_paths(&dirs)
        .map(|os| os.to_string_lossy().into_owned())
        .unwrap_or_else(|_| env::var("PATH").unwrap_or_default())
}

/// Resolves an executable binary name against `augmented_search_dirs()`.
pub fn resolve_binary(binary_name: &str) -> Option<PathBuf> {
    resolve_binary_in_dirs(binary_name, &augmented_search_dirs())
}

/// Resolves an executable binary name against an explicit list of directories.
pub fn resolve_binary_in_dirs(binary_name: &str, search_dirs: &[PathBuf]) -> Option<PathBuf> {
    let candidate_path = Path::new(binary_name);
    if candidate_path.is_absolute() && is_executable_file(candidate_path) {
        return Some(candidate_path.to_path_buf());
    }

    #[cfg(windows)]
    let exts: &[&str] = &["", ".exe", ".cmd", ".bat"];
    #[cfg(not(windows))]
    let exts: &[&str] = &[""];

    for dir in search_dirs {
        for ext in exts {
            let full = if ext.is_empty() {
                dir.join(binary_name)
            } else {
                dir.join(format!("{binary_name}{ext}"))
            };
            if is_executable_file(&full) {
                return Some(full);
            }
        }
    }
    None
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Exact per-engine / per-model thinking effort matrix from `ENGINES_AND_STORAGE_SPEC.md` §3.3.
pub fn supported_efforts_for_model(engine: EngineKind, model_id: &str) -> Vec<ThinkingEffort> {
    let m = model_id.trim().to_ascii_lowercase();
    let base = strip_antigravity_effort_suffix(&m).0;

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
            } else if base.contains("gpt-oss-120b") {
                vec![ThinkingEffort::Medium]
            } else if base.contains("gemini-pro-orchestrator")
                || base.starts_with("claude-3-")
                || base.starts_with("gemini-1.5-")
                || base.contains("gemini-2.0-flash")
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
            if m.starts_with("claude-3-") || m == "deepseek-chat" || m.starts_with("gpt-4o") {
                vec![]
            } else if m.contains("claude-opus-4-6")
                || m == "opus"
                || m.contains("deepseek-flash")
                || m.contains("deepseek-v4")
                || m.contains("deepseek-v3.1")
                || m.contains("deepseek-v3.2")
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
            if m.starts_with("gpt-4o") || m.starts_with("gpt-4.1") || m == "gpt-4" {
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
                || m.starts_with("gpt-5.3-codex")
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
            if m.contains("deepseek-chat") || m.contains("gpt-4o") || m.contains("claude-3-") {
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
            if m.contains("deepseek-chat") || m.contains("gpt-4o") || m.contains("claude-3-") {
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
            if m.contains("deepseek-chat") || m.contains("gpt-4o") || m.contains("claude-3-") {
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
            if m.contains("deepseek-chat") || m.contains("gpt-4o") || m.contains("claude-3-") {
                vec![]
            } else if m.contains("claude-opus-4-6")
                || m.contains("gpt-5.2")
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
fn enforce_hard_effort_caps(model_id: &str, supported: &mut Vec<ThinkingEffort>) {
    let lower = model_id.trim().to_ascii_lowercase();
    if lower.contains("gemini-4-carbon") {
        supported.retain(|e| !matches!(e, ThinkingEffort::XHigh | ThinkingEffort::Max));
    }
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
        if let Some(base) = raw_id.strip_suffix(suffix)
            && !base.is_empty()
        {
            return (base, Some(effort));
        }
    }
    (raw_id, None)
}

/// Resolves an Antigravity canonical base model ID + requested effort into the exact wire ID
/// (e.g. `("gemini-4-carbon", Some(XHigh))` -> `"gemini-4-carbon-high"`).
pub fn resolve_antigravity_wire_model(
    model_id: &str,
    effort: Option<ThinkingEffort>,
    dynamic_supported: Option<&[ThinkingEffort]>,
) -> String {
    let (base, embedded_effort) = strip_antigravity_effort_suffix(model_id.trim());
    let desired = effort.or(embedded_effort);
    let clamped = clamp_effort_for_model(EngineKind::Antigravity, base, desired, dynamic_supported);
    match clamped {
        Some(e) if matches!(
            e,
            ThinkingEffort::Low | ThinkingEffort::Medium | ThinkingEffort::High | ThinkingEffort::XHigh
        ) =>
        {
            format!("{base}-{}", e.as_str())
        }
        _ => base.to_owned(),
    }
}

/// Parses `agy models` output (`rawId\tDisplayName` or whitespace-separated) and folds
/// `-(low|medium|high|xhigh)$` variants into canonical base `ModelDescriptor`s with exact
/// supported effort tiers and strict `gemini-4-carbon` clamping.
pub fn parse_agy_models_output(output: &str) -> Vec<ModelDescriptor> {
    struct Entry {
        display_name: String,
        efforts: Vec<ThinkingEffort>,
    }

    let mut grouped: BTreeMap<String, Entry> = BTreeMap::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('#')
            || trimmed.to_ascii_lowercase().starts_with("model")
            || trimmed.starts_with("---")
        {
            continue;
        }
        let (raw_id, raw_label) = if let Some((id, label)) = trimmed.split_once('\t') {
            (id.trim(), label.trim())
        } else if let Some((id, label)) = trimmed.split_once(char::is_whitespace) {
            (id.trim(), label.trim())
        } else {
            (trimmed, trimmed)
        };
        if raw_id.is_empty() {
            continue;
        }

        let (base_id, parsed_effort) = strip_antigravity_effort_suffix(raw_id);
        let clean_label = strip_effort_label_suffix(raw_label);

        let entry = grouped.entry(base_id.to_owned()).or_insert_with(|| Entry {
            display_name: if clean_label.is_empty() {
                base_id.to_owned()
            } else {
                clean_label.to_owned()
            },
            efforts: Vec::new(),
        });

        if let Some(effort) = parsed_effort
            && !entry.efforts.contains(&effort)
        {
            entry.efforts.push(effort);
        }
    }

    grouped
        .into_iter()
        .map(|(id, mut entry)| {
            if entry.efforts.is_empty() {
                entry.efforts = supported_efforts_for_model(EngineKind::Antigravity, &id);
            }
            enforce_hard_effort_caps(&id, &mut entry.efforts);
            entry.efforts.sort_by_key(|e| e.rank());
            entry.efforts.dedup();
            let default_effort = if entry.efforts.contains(&ThinkingEffort::Medium) {
                Some(ThinkingEffort::Medium)
            } else {
                entry.efforts.first().copied()
            };
            ModelDescriptor {
                context_window: infer_context_window(&id),
                id,
                display_name: entry.display_name,
                engine: EngineKind::Antigravity,
                supported_efforts: entry.efforts,
                default_effort,
            }
        })
        .collect()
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

/// Parses `kilo models` / `opencode models` output (`providerID/modelID [label]`).
pub fn parse_slash_models_output(engine: EngineKind, output: &str) -> Vec<ModelDescriptor> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || !trimmed.contains('/') {
            continue;
        }
        let (id, label) = match trimmed.split_once(char::is_whitespace) {
            Some((a, b)) => (a.trim(), b.trim()),
            None => (trimmed, trimmed),
        };
        if id.is_empty() || !seen.insert(id.to_owned()) {
            continue;
        }
        let supported = supported_efforts_for_model(engine, id);
        let default_effort = if supported.contains(&ThinkingEffort::Medium) {
            Some(ThinkingEffort::Medium)
        } else if supported.contains(&ThinkingEffort::High) {
            Some(ThinkingEffort::High)
        } else {
            supported.first().copied()
        };
        out.push(ModelDescriptor {
            id: id.to_owned(),
            display_name: if label.is_empty() {
                id.to_owned()
            } else {
                label.to_owned()
            },
            engine,
            context_window: infer_context_window(id),
            supported_efforts: supported,
            default_effort,
        });
    }
    out
}

pub fn infer_context_window(model_id: &str) -> u64 {
    let m = model_id.to_ascii_lowercase();
    if m.contains("gemini-4") || m.contains("gemini-3") || m.contains("gemini-2.5") {
        1_000_000
    } else if m.contains("gpt-5") || m.contains("gpt-6") || m.contains("o3") || m.contains("o4") {
        256_000
    } else if m.contains("deepseek") {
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
            let supported = supported_efforts_for_model(engine, id);
            let default_effort = if supported.contains(&ThinkingEffort::Medium) {
                Some(ThinkingEffort::Medium)
            } else if supported.contains(&ThinkingEffort::Low) {
                Some(ThinkingEffort::Low)
            } else {
                supported.first().copied()
            };
            ModelDescriptor {
                id: (*id).to_owned(),
                display_name: (*display_name).to_owned(),
                engine,
                context_window: *ctx,
                supported_efforts: supported,
                default_effort,
            }
        })
        .collect()
}

/// Merges dynamically probed models with static fallback models (dynamic entries take precedence).
pub fn merge_models(
    dynamic: Vec<ModelDescriptor>,
    fallback: Vec<ModelDescriptor>,
) -> Vec<ModelDescriptor> {
    if dynamic.is_empty() {
        return fallback;
    }
    let mut out = dynamic;
    let mut seen: std::collections::HashSet<String> = out.iter().map(|m| m.id.clone()).collect();
    for m in fallback {
        if seen.insert(m.id.clone()) {
            out.push(m);
        }
    }
    out
}

/// Async probe trait allowing deterministic unit tests for singleflight & TTL behavior.
pub trait EngineProber: Send + Sync {
    fn probe_engine(
        &self,
        engine: EngineKind,
    ) -> Pin<Box<dyn Future<Output = EngineProbeStatus> + Send + '_>>;
}

/// Production non-interactive CLI prober.
/// NEVER launches interactive logins, browsers, or keychain dialogs.
#[derive(Debug, Default, Clone)]
pub struct DefaultCliProber;

impl EngineProber for DefaultCliProber {
    fn probe_engine(
        &self,
        engine: EngineKind,
    ) -> Pin<Box<dyn Future<Output = EngineProbeStatus> + Send + '_>> {
        Box::pin(async move { probe_engine_cli(engine).await })
    }
}

async fn run_noninteractive_cmd(binary: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new(binary);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("PATH", augmented_path_env())
        .env("CI", "1")
        .env("NO_COLOR", "1")
        .env("BROWSER", "false")
        .env("SSH_ASKPASS", "")
        .env("GIT_TERMINAL_PROMPT", "0");

    let child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn {}: {e}", binary.display()))?;
    let output = tokio::time::timeout(PROBE_CMD_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| format!("probe timed out after {}s", PROBE_CMD_TIMEOUT.as_secs()))?
        .map_err(|e| format!("probe wait failed: {e}"))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    if output.status.success() {
        Ok(if !stdout.is_empty() { stdout } else { stderr })
    } else {
        let msg = if !stderr.is_empty() { stderr } else { stdout };
        Err(format!("exit {}: {}", output.status, msg))
    }
}

async fn probe_engine_cli(engine: EngineKind) -> EngineProbeStatus {
    let now_ms = Utc::now().timestamp_millis();
    let binary_name = engine.binary_name();
    let Some(binary_path) = resolve_binary(binary_name) else {
        return EngineProbeStatus {
            engine,
            installed: false,
            binary_path: None,
            version: None,
            models: default_models_for_engine(engine),
            probed_at_ms: now_ms,
            error: Some(format!("binary `{binary_name}` not found in augmented PATH")),
        };
    };

    let version_res = run_noninteractive_cmd(&binary_path, &["--version"]).await;
    let (version, version_err) = match version_res {
        Ok(out) => (
            out.lines().next().map(|l| l.trim().to_owned()),
            None,
        ),
        Err(err) => (None, Some(err)),
    };

    // Dynamic non-interactive model discovery for CLIs with fast `models` subcommand
    let dynamic_models = match engine {
        EngineKind::Antigravity => run_noninteractive_cmd(&binary_path, &["models"])
            .await
            .map(|out| parse_agy_models_output(&out))
            .unwrap_or_default(),
        EngineKind::Kilo | EngineKind::Opencode => {
            run_noninteractive_cmd(&binary_path, &["models"])
                .await
                .map(|out| parse_slash_models_output(engine, &out))
                .unwrap_or_default()
        }
        _ => Vec::new(),
    };

    let models = merge_models(dynamic_models, default_models_for_engine(engine));

    EngineProbeStatus {
        engine,
        installed: true,
        binary_path: Some(binary_path.to_string_lossy().into_owned()),
        version,
        models,
        probed_at_ms: Utc::now().timestamp_millis(),
        error: version_err,
    }
}

struct CachedEntry {
    status: EngineProbeStatus,
    fetched_at: Instant,
}

#[derive(Default)]
struct ProbeCacheState {
    entries: HashMap<EngineKind, CachedEntry>,
    in_flight: HashMap<EngineKind, watch::Receiver<Option<EngineProbeStatus>>>,
}

/// 30-second Singleflight dynamic prober cache for all 8 engines.
///
/// Concurrent `probe(engine, refresh)` calls coalesce into a single in-flight probe per engine.
pub struct EngineProbeCache {
    ttl: Duration,
    prober: Arc<dyn EngineProber>,
    state: Arc<Mutex<ProbeCacheState>>,
}

impl Default for EngineProbeCache {
    fn default() -> Self {
        Self::new()
    }
}

impl EngineProbeCache {
    pub fn new() -> Self {
        Self::with_prober(DEFAULT_PROBE_TTL, Arc::new(DefaultCliProber))
    }

    pub fn with_prober(ttl: Duration, prober: Arc<dyn EngineProber>) -> Self {
        Self {
            ttl,
            prober,
            state: Arc::new(Mutex::new(ProbeCacheState::default())),
        }
    }

    /// Probes one engine (or all 8 engines concurrently if `engine` is `None`).
    /// Concurrent callers for the same engine coalesce into 1 flight.
    pub async fn probe(
        &self,
        engine: Option<EngineKind>,
        refresh: bool,
    ) -> Vec<EngineProbeStatus> {
        let targets: Vec<EngineKind> = match engine {
            Some(e) => vec![e],
            None => EngineKind::ALL.to_vec(),
        };

        let mut handles = Vec::with_capacity(targets.len());
        for target in targets {
            let state = Arc::clone(&self.state);
            let prober = Arc::clone(&self.prober);
            let ttl = self.ttl;
            handles.push(tokio::spawn(async move {
                probe_single_coalesced(state, prober, ttl, target, refresh).await
            }));
        }

        let mut results = Vec::with_capacity(handles.len());
        for h in handles {
            if let Ok(status) = h.await {
                results.push(status);
            }
        }
        results
    }

    /// Probes a single engine with singleflight coalescing and TTL caching.
    pub async fn probe_one(&self, engine: EngineKind, refresh: bool) -> EngineProbeStatus {
        probe_single_coalesced(
            Arc::clone(&self.state),
            Arc::clone(&self.prober),
            self.ttl,
            engine,
            refresh,
        )
        .await
    }

    /// Returns cached models for `engine`, probing if not yet cached.
    pub async fn list_models(&self, engine: EngineKind) -> Vec<ModelDescriptor> {
        self.probe_one(engine, false).await.models
    }
}

async fn probe_single_coalesced(
    state: Arc<Mutex<ProbeCacheState>>,
    prober: Arc<dyn EngineProber>,
    ttl: Duration,
    engine: EngineKind,
    refresh: bool,
) -> EngineProbeStatus {
    // Fast path: check fresh cache or join an active in-flight probe.
    let maybe_rx_or_tx = {
        let mut guard = state.lock().await;
        if !refresh
            && let Some(cached) = guard.entries.get(&engine)
            && cached.fetched_at.elapsed() < ttl
        {
            return cached.status.clone();
        }

        if let Some(rx) = guard.in_flight.get(&engine) {
            Err(rx.clone())
        } else {
            let (tx, rx) = watch::channel(None);
            guard.in_flight.insert(engine, rx);
            Ok(tx)
        }
    };

    match maybe_rx_or_tx {
        Err(mut rx) => {
            // Coalesce onto the existing in-flight probe!
            loop {
                if let Some(status) = rx.borrow().clone() {
                    return status;
                }
                if rx.changed().await.is_err() {
                    // Fallback if leader dropped unexpectedly
                    return prober.probe_engine(engine).await;
                }
            }
        }
        Ok(tx) => {
            // We are the singleflight leader for this engine.
            let status = prober.probe_engine(engine).await;
            {
                let mut guard = state.lock().await;
                guard.entries.insert(
                    engine,
                    CachedEntry {
                        status: status.clone(),
                        fetched_at: Instant::now(),
                    },
                );
                guard.in_flight.remove(&engine);
            }
            let _ = tx.send(Some(status.clone()));
            status
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    struct CountingProber {
        calls: Arc<AtomicUsize>,
        delay: Duration,
    }

    impl EngineProber for CountingProber {
        fn probe_engine(
            &self,
            engine: EngineKind,
        ) -> Pin<Box<dyn Future<Output = EngineProbeStatus> + Send + '_>> {
            let calls = Arc::clone(&self.calls);
            let delay = self.delay;
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(delay).await;
                EngineProbeStatus {
                    engine,
                    installed: true,
                    binary_path: Some(format!("/usr/local/bin/{}", engine.binary_name())),
                    version: Some("1.0.0-test".to_owned()),
                    models: default_models_for_engine(engine),
                    probed_at_ms: Utc::now().timestamp_millis(),
                    error: None,
                }
            })
        }
    }

    #[test]
    fn augmented_search_dirs_includes_required_unix_paths() {
        let dirs = augmented_search_dirs();
        let strings: Vec<String> = dirs
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        #[cfg(unix)]
        {
            assert!(strings.iter().any(|s| s.ends_with("/.npm-global/bin")));
            assert!(strings.iter().any(|s| s.ends_with("/.gemini/bin")));
            assert!(strings.iter().any(|s| s == "/opt/homebrew/bin"));
            assert!(strings.iter().any(|s| s == "/usr/local/bin"));
            assert!(strings.iter().any(|s| s.ends_with("/.local/bin")));
            assert!(strings.iter().any(|s| s.ends_with("/.cargo/bin")));
        }
        assert!(!augmented_path_env().is_empty());
    }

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

        // Wire resolution clamps XHigh -> High for gemini-4-carbon
        assert_eq!(
            resolve_antigravity_wire_model("gemini-4-carbon", Some(ThinkingEffort::XHigh), None),
            "gemini-4-carbon-high"
        );
        assert_eq!(
            resolve_antigravity_wire_model("gemini-4-hydrogen", Some(ThinkingEffort::XHigh), None),
            "gemini-4-hydrogen-xhigh"
        );
    }

    #[tokio::test]
    async fn singleflight_coalesces_concurrent_probes_and_respects_ttl() {
        let calls = Arc::new(AtomicUsize::new(0));
        let prober = Arc::new(CountingProber {
            calls: Arc::clone(&calls),
            delay: Duration::from_millis(40),
        });
        let cache = Arc::new(EngineProbeCache::with_prober(
            Duration::from_secs(30),
            prober,
        ));

        // 10 concurrent probes for Claude coalesce into 1 flight
        let mut tasks = Vec::new();
        for _ in 0..10 {
            let c = Arc::clone(&cache);
            tasks.push(tokio::spawn(async move {
                c.probe_one(EngineKind::Claude, false).await
            }));
        }
        for t in tasks {
            let status = t.await.unwrap();
            assert_eq!(status.engine, EngineKind::Claude);
            assert!(status.installed);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Subsequent cached call within 30s does NOT trigger another probe
        let _ = cache.probe_one(EngineKind::Claude, false).await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Explicit refresh=true triggers a new probe
        let _ = cache.probe_one(EngineKind::Claude, true).await;
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }
}
