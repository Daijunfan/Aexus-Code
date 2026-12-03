use std::fs::File;
use std::io::Read as _;
use std::path::{Path, PathBuf};

use aexus_contract::{EngineKind, ModelDescriptor, ThinkingEffort};
use serde_json::Value;

use super::models::{
    build_model_descriptor, is_valid_model_id_token, strip_antigravity_effort_suffix,
};
use super::proxy::parse_json_loose_file;

const MAX_CONFIG_TEXT_BYTES: u64 = 2 * 1024 * 1024;

fn read_text_file_bounded(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut buf = Vec::with_capacity((meta.len() as usize).min(MAX_CONFIG_TEXT_BYTES as usize));
    file.take(MAX_CONFIG_TEXT_BYTES)
        .read_to_end(&mut buf)
        .ok()?;
    if buf.is_empty() {
        return None;
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn strip_line_comment_preserving_quotes(raw_line: &str) -> &str {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in raw_line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if in_double {
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        match ch {
            '"' => in_double = true,
            '\'' => in_single = true,
            '#' => return &raw_line[..idx],
            _ => {}
        }
    }
    raw_line
}

fn parse_effort_token(raw: &str) -> Option<ThinkingEffort> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "off" | "none" => Some(ThinkingEffort::Off),
        "minimal" | "low" => Some(ThinkingEffort::Low),
        "medium" => Some(ThinkingEffort::Medium),
        "high" => Some(ThinkingEffort::High),
        "xhigh" | "extra-high" => Some(ThinkingEffort::XHigh),
        "max" | "ultra" => Some(ThinkingEffort::Max),
        _ => None,
    }
}

fn parse_effort_array(val: Option<&Value>) -> Option<Vec<ThinkingEffort>> {
    let arr = val?.as_array()?;
    let mut out = Vec::new();
    for item in arr {
        let s = item
            .as_str()
            .or_else(|| item.get("effort").and_then(Value::as_str))
            .or_else(|| item.get("reasoningEffort").and_then(Value::as_str));
        if let Some(tok) = s
            && let Some(eff) = parse_effort_token(tok)
            && !out.contains(&eff)
        {
            out.push(eff);
        }
    }
    Some(out)
}

fn non_empty_env_path(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

pub(crate) fn discover_local_config_models(engine: EngineKind) -> Vec<ModelDescriptor> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let claude_dir = non_empty_env_path("CLAUDE_CONFIG_DIR").unwrap_or_else(|| home.join(".claude"));
    let codex_dir = non_empty_env_path("CODEX_HOME").unwrap_or_else(|| home.join(".codex"));
    let xdg_config = non_empty_env_path("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config"));
    let pi_dir = non_empty_env_path("PI_CODING_AGENT_DIR").unwrap_or_else(|| home.join(".pi/agent"));
    let dsh_dir = non_empty_env_path("DSH_HOME").unwrap_or_else(|| home.join(".dsh"));
    let cline_dir = non_empty_env_path("CLINE_DIR").unwrap_or_else(|| home.join(".cline"));

    discover_config_models_in_dirs(
        engine,
        &home,
        &claude_dir,
        &codex_dir,
        &xdg_config,
        &pi_dir,
        &dsh_dir,
        &cline_dir,
    )
}

#[allow(clippy::too_many_arguments)]
fn discover_config_models_in_dirs(
    engine: EngineKind,
    home: &Path,
    claude_dir: &Path,
    codex_dir: &Path,
    xdg_config: &Path,
    pi_dir: &Path,
    dsh_dir: &Path,
    cline_dir: &Path,
) -> Vec<ModelDescriptor> {
    let mut out: Vec<ModelDescriptor> = Vec::new();
    let mut push_front_or_back = |desc: ModelDescriptor, promote_front: bool| {
        if !is_valid_model_id_token(&desc.id) {
            return;
        }
        if let Some(pos) = out
            .iter()
            .position(|m| m.id.eq_ignore_ascii_case(&desc.id))
        {
            if promote_front && pos > 0 {
                let item = out.remove(pos);
                out.insert(0, item);
            }
            return;
        }
        if promote_front {
            out.insert(0, desc);
        } else {
            out.push(desc);
        }
    };

    match engine {
        EngineKind::Claude => {
            let mut top_model: Option<String> = None;
            for fname in ["settings.local.json", "settings.json"] {
                if let Some(val) = parse_json_loose_file(&claude_dir.join(fname))
                    && let Some(obj) = val.as_object()
                {
                    if top_model.is_none() {
                        top_model = obj
                            .get("model")
                            .and_then(|v| {
                                v.as_str().or_else(|| {
                                    v.get("value")
                                        .or_else(|| v.get("model"))
                                        .or_else(|| v.get("id"))
                                        .and_then(Value::as_str)
                                })
                            })
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(ToOwned::to_owned);
                    }

                    if let Some(picker) = obj.get("modelPicker") {
                        let opts = picker
                            .as_array()
                            .or_else(|| picker.get("options").and_then(Value::as_array));
                        if let Some(arr) = opts {
                            for item in arr {
                                if let Some(s) = item.as_str() {
                                    push_front_or_back(
                                        build_model_descriptor(
                                            engine,
                                            s.trim().to_owned(),
                                            None,
                                            None,
                                            None,
                                        ),
                                        false,
                                    );
                                } else if let Some(rec) = item.as_object()
                                    && let Some(mid) = rec
                                        .get("value")
                                        .or_else(|| rec.get("model"))
                                        .or_else(|| rec.get("id"))
                                        .and_then(Value::as_str)
                                {
                                    let label = rec
                                        .get("label")
                                        .or_else(|| rec.get("name"))
                                        .and_then(Value::as_str)
                                        .map(ToOwned::to_owned);
                                    let effs = parse_effort_array(
                                        rec.get("supportedEfforts")
                                            .or_else(|| rec.get("effortLevels"))
                                            .or_else(|| rec.get("efforts")),
                                    );
                                    push_front_or_back(
                                        build_model_descriptor(
                                            engine,
                                            mid.trim().to_owned(),
                                            label,
                                            effs,
                                            None,
                                        ),
                                        false,
                                    );
                                }
                            }
                        }
                    }

                    if let Some(ms) = obj.get("modelSettings").and_then(Value::as_object) {
                        for (mid, mval) in ms {
                            let effs = parse_effort_array(
                                mval.get("supportedEfforts")
                                    .or_else(|| mval.get("effortLevels"))
                                    .or_else(|| mval.get("efforts")),
                            );
                            push_front_or_back(
                                build_model_descriptor(
                                    engine,
                                    mid.trim().to_owned(),
                                    None,
                                    effs,
                                    None,
                                ),
                                false,
                            );
                        }
                    }

                    if let Some(env_obj) = obj.get("env").and_then(Value::as_object) {
                        for (id_key, name_key) in [
                            ("ANTHROPIC_MODEL", None),
                            (
                                "ANTHROPIC_DEFAULT_OPUS_MODEL",
                                Some("ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"),
                            ),
                            (
                                "ANTHROPIC_DEFAULT_SONNET_MODEL",
                                Some("ANTHROPIC_DEFAULT_SONNET_MODEL_NAME"),
                            ),
                            (
                                "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                                Some("ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME"),
                            ),
                            (
                                "ANTHROPIC_DEFAULT_FABLE_MODEL",
                                Some("ANTHROPIC_DEFAULT_FABLE_MODEL_NAME"),
                            ),
                            (
                                "ANTHROPIC_CUSTOM_MODEL_OPTION",
                                Some("ANTHROPIC_CUSTOM_MODEL_OPTION_NAME"),
                            ),
                        ] {
                            if let Some(mid) = env_obj.get(id_key).and_then(Value::as_str) {
                                let label = name_key
                                    .and_then(|nk| env_obj.get(nk))
                                    .and_then(Value::as_str)
                                    .map(ToOwned::to_owned);
                                push_front_or_back(
                                    build_model_descriptor(
                                        engine,
                                        mid.trim().to_owned(),
                                        label,
                                        None,
                                        None,
                                    ),
                                    false,
                                );
                            }
                        }
                    }
                }
            }
            if let Some(tm) = top_model {
                push_front_or_back(build_model_descriptor(engine, tm, None, None, None), true);
            }
        }

        EngineKind::Codex => {
            let mut default_model: Option<String> = None;
            if let Some(toml_txt) = read_text_file_bounded(&codex_dir.join("config.toml")) {
                let mut in_section = false;
                let mut in_profile = false;
                for raw_line in toml_txt.lines() {
                    let stripped = strip_line_comment_preserving_quotes(raw_line).trim();
                    if stripped.is_empty() {
                        continue;
                    }
                    if let Some(sec) = stripped.strip_prefix('[').and_then(|s| s.strip_suffix(']'))
                    {
                        in_section = true;
                        in_profile = sec.trim().to_ascii_lowercase().starts_with("profiles.");
                        continue;
                    }
                    if let Some((k, v)) = stripped.split_once('=')
                        && k.trim() == "model"
                    {
                        let val = v.trim().trim_matches(|c| c == '"' || c == '\'').trim();
                        if !val.is_empty() {
                            if !in_section && default_model.is_none() {
                                default_model = Some(val.to_owned());
                            } else if in_profile {
                                push_front_or_back(
                                    build_model_descriptor(
                                        engine,
                                        val.to_owned(),
                                        None,
                                        None,
                                        None,
                                    ),
                                    false,
                                );
                            }
                        }
                    }
                }
            }
            if let Some(cache_val) = parse_json_loose_file(&codex_dir.join("models_cache.json")) {
                let list = cache_val
                    .get("models")
                    .or_else(|| cache_val.get("data"))
                    .and_then(Value::as_array);
                if let Some(arr) = list {
                    for entry in arr {
                        let vis = entry
                            .get("visibility")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if entry.get("hidden").and_then(Value::as_bool) == Some(true)
                            || vis.eq_ignore_ascii_case("hide")
                            || vis.eq_ignore_ascii_case("hidden")
                        {
                            continue;
                        }
                        let Some(mid) = entry
                            .get("slug")
                            .or_else(|| entry.get("model"))
                            .or_else(|| entry.get("id"))
                            .and_then(Value::as_str)
                        else {
                            continue;
                        };
                        let label = entry
                            .get("display_name")
                            .or_else(|| entry.get("title"))
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned);
                        let effs = parse_effort_array(entry.get("supported_reasoning_levels"));
                        let ctx = entry.get("context_window").and_then(Value::as_u64);
                        push_front_or_back(
                            build_model_descriptor(engine, mid.trim().to_owned(), label, effs, ctx),
                            false,
                        );
                    }
                }
            }
            if let Some(dm) = default_model {
                push_front_or_back(build_model_descriptor(engine, dm, None, None, None), true);
            }
        }

        EngineKind::Kilo | EngineKind::Opencode => {
            let dir = if engine == EngineKind::Kilo {
                xdg_config.join("kilo")
            } else {
                xdg_config.join("opencode")
            };
            let files: &[&str] = if engine == EngineKind::Kilo {
                &["kilo.jsonc", "kilo.json", "opencode.json"]
            } else {
                &["opencode.jsonc", "opencode.json"]
            };
            let mut first_default: Option<String> = None;
            for f in files {
                let Some(val) = parse_json_loose_file(&dir.join(f)) else {
                    continue;
                };
                if let Some(dm) = val.get("model").and_then(Value::as_str)
                    && !dm.trim().is_empty()
                {
                    if first_default.is_none() {
                        first_default = Some(dm.trim().to_owned());
                    }
                    push_front_or_back(
                        build_model_descriptor(engine, dm.trim().to_owned(), None, None, None),
                        false,
                    );
                }
                if let Some(sm) = val.get("small_model").and_then(Value::as_str)
                    && !sm.trim().is_empty()
                {
                    push_front_or_back(
                        build_model_descriptor(engine, sm.trim().to_owned(), None, None, None),
                        false,
                    );
                }
                if let Some(prov_map) = val.get("provider").and_then(Value::as_object) {
                    for (prov_id, prov_val) in prov_map {
                        if let Some(models_obj) =
                            prov_val.get("models").and_then(Value::as_object)
                        {
                            for (mkey, mval) in models_obj {
                                let mid = mval
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .unwrap_or(mkey.as_str())
                                    .trim();
                                let full_id = if mid.contains('/') {
                                    mid.to_owned()
                                } else {
                                    format!("{prov_id}/{mid}")
                                };
                                let label = mval
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .map(ToOwned::to_owned);
                                push_front_or_back(
                                    build_model_descriptor(engine, full_id, label, None, None),
                                    false,
                                );
                            }
                        }
                    }
                }
            }
            if let Some(dm) = first_default {
                push_front_or_back(build_model_descriptor(engine, dm, None, None, None), true);
            }
        }

        EngineKind::Pi => {
            let mut default_full: Option<String> = None;
            if let Some(sval) = parse_json_loose_file(&pi_dir.join("settings.json")) {
                let def_prov = sval.get("defaultProvider").and_then(Value::as_str);
                if let Some(def_mod) = sval.get("defaultModel").and_then(Value::as_str)
                    && !def_mod.trim().is_empty()
                {
                    default_full = Some(match def_prov {
                        Some(p) if !p.trim().is_empty() && !def_mod.contains('/') => {
                            format!("{}/{}", p.trim(), def_mod.trim())
                        }
                        _ => def_mod.trim().to_owned(),
                    });
                }
            }
            for fname in ["models.json", "models-store.json"] {
                let Some(val) = parse_json_loose_file(&pi_dir.join(fname)) else {
                    continue;
                };
                let container = val.get("providers").unwrap_or(&val);
                if let Some(obj) = container.as_object() {
                    for (prov_id, pentry) in obj {
                        if matches!(prov_id.as_str(), "version" | "$schema") {
                            continue;
                        }
                        if let Some(arr) = pentry.get("models").and_then(Value::as_array) {
                            for m in arr {
                                if let Some(s) = m.as_str() {
                                    let fid = if s.contains('/') {
                                        s.trim().to_owned()
                                    } else {
                                        format!("{prov_id}/{}", s.trim())
                                    };
                                    push_front_or_back(
                                        build_model_descriptor(engine, fid, None, None, None),
                                        false,
                                    );
                                } else if let Some(mrec) = m.as_object()
                                    && let Some(mid) = mrec
                                        .get("id")
                                        .or_else(|| mrec.get("model"))
                                        .and_then(Value::as_str)
                                {
                                    let fid = if mid.contains('/') {
                                        mid.trim().to_owned()
                                    } else {
                                        format!("{prov_id}/{}", mid.trim())
                                    };
                                    let label = mrec
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .map(ToOwned::to_owned);
                                    let ctx = mrec.get("contextWindow").and_then(Value::as_u64);
                                    let effs = if mrec.get("reasoning").and_then(Value::as_bool)
                                        == Some(false)
                                    {
                                        Some(Vec::new())
                                    } else {
                                        None
                                    };
                                    push_front_or_back(
                                        build_model_descriptor(engine, fid, label, effs, ctx),
                                        false,
                                    );
                                }
                            }
                        }
                    }
                }
            }
            if let Some(df) = default_full {
                push_front_or_back(build_model_descriptor(engine, df, None, None, None), true);
            }
        }

        EngineKind::Antigravity => {
            for rel in [
                ".gemini/antigravity/settings.json",
                ".gemini/antigravity-cli/settings.json",
                ".gemini/gemini/settings.json",
                ".gemini/settings.json",
            ] {
                if let Some(val) = parse_json_loose_file(&home.join(rel))
                    && let Some(def) = val
                        .get("model")
                        .or_else(|| val.get("defaultModel"))
                        .and_then(Value::as_str)
                {
                    let base = strip_antigravity_effort_suffix(def.trim()).0;
                    if !base.is_empty() {
                        push_front_or_back(
                            build_model_descriptor(engine, base.to_owned(), None, None, None),
                            true,
                        );
                        break;
                    }
                }
            }
            if let Some(swr) =
                parse_json_loose_file(&home.join(".aexus-code/cache/engine-probe-swr.json"))
                && let Some(res) = swr
                    .get("models")
                    .and_then(|m| m.get("local::antigravity"))
                    .and_then(|e| e.get("result"))
            {
                let effs_map = res.get("effortsByModel").and_then(Value::as_object);
                if let Some(arr) = res.get("models").and_then(Value::as_array) {
                    for item in arr.iter().filter_map(Value::as_str) {
                        let base = strip_antigravity_effort_suffix(item.trim()).0;
                        let effs = effs_map
                            .and_then(|mp| mp.get(base))
                            .and_then(|v| parse_effort_array(Some(v)));
                        push_front_or_back(
                            build_model_descriptor(engine, base.to_owned(), None, effs, None),
                            false,
                        );
                    }
                }
            }
        }

        EngineKind::Dsh => {
            for yname in ["cordis.patch.yml", "cordis.yml"] {
                if let Some(yml) = read_text_file_bounded(&dsh_dir.join(yname)) {
                    for line in yml.lines() {
                        let stripped = strip_line_comment_preserving_quotes(line).trim();
                        if let Some(rest) = stripped.strip_prefix("model:") {
                            let id = rest.trim().trim_matches(|c| c == '"' || c == '\'').trim();
                            if !id.is_empty() {
                                push_front_or_back(
                                    build_model_descriptor(engine, id.to_owned(), None, None, None),
                                    false,
                                );
                            }
                        }
                    }
                }
            }
            for jname in ["config.json", "settings.json"] {
                if let Some(val) = parse_json_loose_file(&dsh_dir.join(jname))
                    && let Some(id) = val
                        .get("model")
                        .or_else(|| val.get("defaultModel"))
                        .or_else(|| val.get("modelId"))
                        .and_then(Value::as_str)
                {
                    push_front_or_back(
                        build_model_descriptor(engine, id.trim().to_owned(), None, None, None),
                        false,
                    );
                }
            }
        }

        EngineKind::Cline => {
            let exthost_cline = home
                .join(".aexus-code")
                .join("exthost-storage")
                .join("global")
                .join("saoudrizwan.claude-dev");
            let gs_candidates = [
                cline_dir.join("data/settings/globalState.json"),
                cline_dir.join("data/globalState.json"),
                cline_dir.join("globalState.json"),
                exthost_cline.join("state/globalState.json"),
                exthost_cline.join("settings/globalState.json"),
                exthost_cline.join("globalState.json"),
            ];
            for gs_path in gs_candidates {
                if let Some(gs) = parse_json_loose_file(&gs_path) {
                    for k in [
                        "actModeApiModelId",
                        "planModeApiModelId",
                        "actModeOpenAiModelId",
                        "planModeOpenAiModelId",
                        "model",
                    ] {
                        if let Some(m) = gs.get(k).and_then(Value::as_str) {
                            push_front_or_back(
                                build_model_descriptor(
                                    engine,
                                    m.trim().to_owned(),
                                    None,
                                    None,
                                    None,
                                ),
                                false,
                            );
                        }
                    }
                }
            }
            for prov_path in [
                cline_dir.join("data/settings/providers.json"),
                exthost_cline.join("settings/providers.json"),
            ] {
                if let Some(pdoc) = parse_json_loose_file(&prov_path)
                    && let Some(provs) = pdoc.get("providers").and_then(Value::as_object)
                {
                    for pval in provs.values() {
                        if let Some(m) = pval
                            .get("settings")
                            .and_then(|s| s.get("model"))
                            .and_then(Value::as_str)
                        {
                            push_front_or_back(
                                build_model_descriptor(
                                    engine,
                                    m.trim().to_owned(),
                                    None,
                                    None,
                                    None,
                                ),
                                false,
                            );
                        }
                    }
                }
            }
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::discovery::local::test_temp_dir;

    #[test]
    fn discovers_models_from_custom_codex_and_exthost_cline_roots() {
        let root = test_temp_dir("config-models");
        let codex_dir = root.join("custom-codex");
        fs::create_dir_all(&codex_dir).unwrap();
        fs::write(
            codex_dir.join("config.toml"),
            "model = \"gpt-5.4\" # default model\n[profiles.fast]\nmodel = \"gpt-5.1-codex-mini\"\n",
        )
        .unwrap();

        let exthost_cline = root
            .join(".aexus-code")
            .join("exthost-storage")
            .join("global")
            .join("saoudrizwan.claude-dev")
            .join("state");
        fs::create_dir_all(&exthost_cline).unwrap();
        fs::write(
            exthost_cline.join("globalState.json"),
            r#"{"actModeApiModelId": "claude-sonnet-4-6"}"#,
        )
        .unwrap();

        let empty = root.join("empty");
        let codex_models = discover_config_models_in_dirs(
            EngineKind::Codex,
            &root,
            &empty,
            &codex_dir,
            &empty,
            &empty,
            &empty,
            &empty,
        );
        assert_eq!(codex_models.len(), 2);
        assert_eq!(codex_models[0].id, "gpt-5.4");
        assert_eq!(codex_models[1].id, "gpt-5.1-codex-mini");

        let cline_models = discover_config_models_in_dirs(
            EngineKind::Cline,
            &root,
            &empty,
            &empty,
            &empty,
            &empty,
            &empty,
            &empty,
        );
        assert_eq!(cline_models.len(), 1);
        assert_eq!(cline_models[0].id, "claude-sonnet-4-6");

        let _ = fs::remove_dir_all(&root);
    }
}
