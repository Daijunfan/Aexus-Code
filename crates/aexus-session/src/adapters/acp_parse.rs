use aexus_contract::{EngineKind, SessionEventKind, ThinkingEffort};
use serde_json::Value;

use super::{AdapterEvent, extract_generic_usage, extract_json_text};
use crate::discovery::{normalize_antigravity_model_and_effort, resolve_antigravity_wire_model};
use crate::usage::CacheReadSemantics;

/// Returns the ACP spawn arguments for `Antigravity`, `Dsh`, or `Cline`.
pub fn acp_spawn_args(engine: EngineKind) -> Vec<String> {
    match engine {
        EngineKind::Antigravity => {
            let use_legacy_app_data_dir = dirs::home_dir().is_some_and(|home| {
                home.join(".antigravity").is_dir() && !home.join(".gemini/bin/agy").exists()
            });
            if use_legacy_app_data_dir {
                vec!["acp".to_owned(), "--app_data_dir=antigravity".to_owned()]
            } else {
                vec!["acp".to_owned()]
            }
        }
        EngineKind::Dsh => vec!["--profile".to_owned(), "acp".to_owned()],
        EngineKind::Cline => vec!["--acp".to_owned()],
        _ => vec![],
    }
}

/// Extracts text from an ACP `agent_message_chunk` or `agent_thought_chunk` update object.
pub fn extract_acp_text(update: &Value) -> String {
    if let Some(s) = update.get("text").and_then(Value::as_str) {
        return s.to_owned();
    }
    if let Some(content) = update.get("content") {
        return extract_json_text(Some(content));
    }
    if let Some(delta) = update.get("delta").and_then(Value::as_str) {
        return delta.to_owned();
    }
    String::new()
}

/// Parses a single ACP JSON-RPC 2.0 notification/message line into `AdapterEvent`s.
pub fn parse_acp_notification(val: &Value) -> Vec<AdapterEvent> {
    let mut events = Vec::new();
    let method = val.get("method").and_then(Value::as_str).unwrap_or("");
    if method != "session/update" {
        return events;
    }

    let Some(params) = val.get("params") else {
        return events;
    };
    let Some(update) = params.get("update") else {
        return events;
    };

    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");

    match kind {
        "agent_message_chunk" | "message_chunk" => {
            let text = extract_acp_text(update);
            if !text.is_empty() {
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                    text,
                    is_thinking: false,
                }));
            }
        }
        "agent_thought_chunk" | "thought_chunk" => {
            let text = extract_acp_text(update);
            if !text.is_empty() {
                events.push(AdapterEvent::Session(SessionEventKind::AssistantDelta {
                    text,
                    is_thinking: true,
                }));
            }
        }
        "tool_call" => {
            let call_id = update
                .get("toolCallId")
                .or_else(|| update.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let name = update
                .get("title")
                .or_else(|| update.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let input = update
                .get("rawInput")
                .or_else(|| update.get("input"))
                .cloned()
                .unwrap_or(Value::Null);
            events.push(AdapterEvent::Session(SessionEventKind::ToolCall {
                call_id,
                name,
                input,
            }));
        }
        "tool_call_update" => {
            let status = update
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let call_id = update
                .get("toolCallId")
                .or_else(|| update.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_owned();
            let name = update
                .get("title")
                .or_else(|| update.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            if matches!(status.as_str(), "completed" | "failed" | "error" | "cancelled") {
                let exit_code = update
                    .get("exitCode")
                    .and_then(Value::as_i64)
                    .map(|c| c as i32);
                let is_error = update
                    .get("isError")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    || matches!(status.as_str(), "failed" | "error")
                    || exit_code.is_some_and(|c| c != 0);
                let output =
                    extract_json_text(update.get("content").or_else(|| update.get("rawOutput")));
                events.push(AdapterEvent::Session(SessionEventKind::ToolResult {
                    call_id,
                    name,
                    output,
                    is_error,
                    exit_code,
                }));
            }
        }
        "usage_update" | "turn_usage" => {
            if let Some(usage) =
                extract_generic_usage(update.get("usage").or(Some(update)), CacheReadSemantics::Auto)
            {
                events.push(AdapterEvent::Session(usage.to_event_kind()));
            }
        }
        _ => {}
    }

    events
}

pub(crate) fn select_acp_mode_value(
    execution_mode: Option<&str>,
    mode_opt_values: &[String],
) -> Option<String> {
    if mode_opt_values.is_empty() {
        return None;
    }
    execution_mode
        .and_then(|wanted| {
            let w = wanted.trim();
            mode_opt_values
                .iter()
                .find(|v| v.eq_ignore_ascii_case(w))
                .or_else(|| {
                    let wl = w.to_ascii_lowercase();
                    if matches!(wl.as_str(), "plan" | "planning") {
                        mode_opt_values
                            .iter()
                            .find(|v| v.to_ascii_lowercase().contains("plan"))
                    } else if matches!(wl.as_str(), "fast" | "quick") {
                        mode_opt_values
                            .iter()
                            .find(|v| v.to_ascii_lowercase().contains("fast"))
                    } else if matches!(wl.as_str(), "auto" | "yolo" | "bypass" | "act") {
                        mode_opt_values.iter().find(|v| {
                            let vl = v.to_ascii_lowercase();
                            vl == "auto" || vl == "yolo" || vl == "act"
                        })
                    } else {
                        None
                    }
                })
                .cloned()
        })
        .or_else(|| {
            mode_opt_values
                .iter()
                .find(|v| v.eq_ignore_ascii_case("auto"))
                .cloned()
        })
}

pub fn resolve_acp_model_option(
    engine: EngineKind,
    raw_model: Option<&str>,
    effort: Option<ThinkingEffort>,
    current_model: Option<&str>,
    model_opt_values: &std::collections::HashSet<String>,
    has_thought_level_cfg: bool,
) -> Option<String> {
    match engine {
        EngineKind::Antigravity => {
            if let Some(model) = raw_model.map(str::trim).filter(|s| !s.is_empty()) {
                let (base, eff_opt) = normalize_antigravity_model_and_effort(model, effort);
                let wire = resolve_antigravity_wire_model(&base, eff_opt, None);
                if model_opt_values.contains(&wire) {
                    return Some(wire);
                }
                if model_opt_values.contains(&base) {
                    return Some(base);
                }
                if !model_opt_values.is_empty() && eff_opt.is_none() {
                    for tier in ["medium", "high", "low", "xhigh"] {
                        let candidate = format!("{base}-{tier}");
                        if model_opt_values.contains(&candidate) {
                            return Some(candidate);
                        }
                    }
                }
                Some(wire)
            } else if let Some(eff) = effort
                && !has_thought_level_cfg
                && let Some(cur) = current_model.map(str::trim).filter(|s| !s.is_empty())
            {
                let wire = resolve_antigravity_wire_model(cur, Some(eff), None);
                if model_opt_values.is_empty() || model_opt_values.contains(&wire) {
                    Some(wire)
                } else {
                    None
                }
            } else {
                None
            }
        }
        EngineKind::Dsh => {
            let model = raw_model.map(str::trim).filter(|s| !s.is_empty())?;
            if model_opt_values.contains(model) {
                return Some(model.to_owned());
            }
            for opt in model_opt_values {
                if let Ok(tuple) = serde_json::from_str::<Vec<String>>(opt)
                    && tuple.len() == 2
                    && (tuple[1] == model || format!("{}/{}", tuple[0], tuple[1]) == model)
                {
                    return Some(opt.clone());
                }
            }
            Some(model.to_owned())
        }
        _ => raw_model
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned),
    }
}

pub(crate) fn select_acp_allow_option(params: Option<&Value>) -> String {
    if let Some(options) = params
        .and_then(|p| p.get("options"))
        .and_then(Value::as_array)
    {
        for preferred in ["allow_always", "allow_once", "allow"] {
            if let Some(opt) = options.iter().find(|o| {
                o.get("kind").and_then(Value::as_str) == Some(preferred)
                    || o.get("optionId").and_then(Value::as_str) == Some(preferred)
            }) && let Some(id) = opt.get("optionId").and_then(Value::as_str)
            {
                return id.to_owned();
            }
        }
        if let Some(first_id) = options
            .first()
            .and_then(|o| o.get("optionId"))
            .and_then(Value::as_str)
        {
            return first_id.to_owned();
        }
    }
    "allow_always".to_owned()
}
