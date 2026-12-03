//! Native interactive PTY launch & resume specifications for all 8 coding agent engines,
//! plus `engine_doctor` diagnostics.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use aexus_contract::{EngineKind, HostId, HostSpec, ThinkingEffort};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

pub use super::doctor::{EngineDoctorReport, engine_doctor};
use crate::discovery::{
    augmented_path_env, clamp_effort_for_model, is_executable_file,
    normalize_antigravity_model_and_effort, normalize_claude_model_and_effort,
    resolve_antigravity_wire_model, resolve_binary, subprocess_proxy_env,
};

/// Native interactive PTY command specification for spawning or resuming any of the 8 agent CLIs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativePtyLaunchSpec {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: HashMap<String, String>,
    pub env_remove: Vec<String>,
    pub preassigned_external_id: Option<String>,
    pub uses_dsh_bridge: bool,
}

/// Resolves the local `aexus-code` binary for Tier 2 DSH TUI bridge execution:
/// sibling of current executable first, then augmented PATH, then literal `"aexus-code"`.
fn resolve_aexus_code_binary() -> String {
    let bin_name = if cfg!(windows) {
        "aexus-code.exe"
    } else {
        "aexus-code"
    };
    if let Ok(curr) = std::env::current_exe()
        && let Some(dir) = curr.parent()
    {
        let sibling = dir.join(bin_name);
        if is_executable_file(&sibling) {
            return sibling.to_string_lossy().into_owned();
        }
    }
    if let Some(found) = resolve_binary("aexus-code") {
        return found.to_string_lossy().into_owned();
    }
    "aexus-code".to_owned()
}

fn dsh_tui_profile_exists() -> bool {
    let dsh_home = std::env::var_os("DSH_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".dsh")));
    dsh_home.is_some_and(|h| h.join("profiles").join("tui").exists())
}

fn resolve_pty_program(engine: EngineKind, is_local: bool) -> String {
    let name = engine.binary_name();
    if is_local && let Some(path) = resolve_binary(name) {
        return path.to_string_lossy().into_owned();
    }
    name.to_owned()
}

/// Builds the exact native interactive PTY launch/resume specification for all 8 coding agent engines
/// per `cli_session_spec.md` §3.2.
#[allow(clippy::too_many_arguments)]
pub fn build_native_pty_launch_spec(
    engine: EngineKind,
    cwd: &str,
    host: &HostId,
    host_spec: Option<&HostSpec>,
    external_session_id: Option<&str>,
    model: Option<&str>,
    effort: Option<ThinkingEffort>,
    mode: Option<&str>,
    title: Option<&str>,
    source_path: Option<&Path>,
) -> NativePtyLaunchSpec {
    let has_dsh_tui = host.is_local() && dsh_tui_profile_exists();
    build_native_pty_launch_spec_inner(
        engine,
        cwd,
        host,
        host_spec,
        external_session_id,
        model,
        effort,
        mode,
        title,
        source_path,
        has_dsh_tui,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_native_pty_launch_spec_inner(
    engine: EngineKind,
    cwd: &str,
    host: &HostId,
    host_spec: Option<&HostSpec>,
    external_session_id: Option<&str>,
    model: Option<&str>,
    effort: Option<ThinkingEffort>,
    mode: Option<&str>,
    title: Option<&str>,
    source_path: Option<&Path>,
    has_dsh_tui_profile: bool,
) -> NativePtyLaunchSpec {
    let is_local = host.is_local();
    let effective_cwd = if !cwd.trim().is_empty() {
        cwd.trim().to_owned()
    } else if let Some(dir) = host_spec
        .and_then(|s| s.default_dir.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        dir.to_owned()
    } else {
        String::new()
    };

    let ext_id = external_session_id
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let clean_model = model.map(str::trim).filter(|s| !s.is_empty());
    let clean_mode = mode.map(str::trim).filter(|s| !s.is_empty());
    let full_access = super::full_access_requested(clean_mode);
    let clean_title = title.map(str::trim).filter(|s| !s.is_empty());

    let mut env: HashMap<String, String> = HashMap::new();
    env.insert("TERM".to_owned(), "xterm-256color".to_owned());
    env.insert("COLORTERM".to_owned(), "truecolor".to_owned());
    env.insert("TERM_PROGRAM".to_owned(), "vscode".to_owned());
    if is_local {
        env.insert("PATH".to_owned(), augmented_path_env());
        for (k, v) in subprocess_proxy_env() {
            env.insert(k, v);
        }
    }
    let env_remove = vec!["CLAUDECODE".to_owned()];

    let mut program = resolve_pty_program(engine, is_local);
    let mut args = Vec::new();
    let mut preassigned_external_id = None;
    let mut uses_dsh_bridge = false;

    match engine {
        EngineKind::Claude => {
            if let Some(id) = ext_id {
                args.push("--resume".to_owned());
                args.push(id.to_owned());
            } else {
                let uuid = Uuid::new_v4().to_string();
                args.push("--session-id".to_owned());
                args.push(uuid.clone());
                preassigned_external_id = Some(uuid);
            }

            let (norm_model, eff_opt) = match clean_model {
                Some(m) => {
                    let (nm, e) = normalize_claude_model_and_effort(m, effort);
                    (Some(nm), e)
                }
                None => (None, effort),
            };
            if let Some(ref m) = norm_model {
                args.push("--model".to_owned());
                args.push(m.clone());
            }
            let clamped = norm_model.as_deref().map_or(eff_opt, |m| {
                clamp_effort_for_model(EngineKind::Claude, m, eff_opt, None)
            });
            if let Some(eff) = clamped {
                match eff {
                    ThinkingEffort::Off => {
                        env.insert("MAX_THINKING_TOKENS".to_owned(), "0".to_owned());
                        env.insert("CLAUDE_CODE_DISABLE_THINKING".to_owned(), "1".to_owned());
                    }
                    ThinkingEffort::Low => {
                        args.push("--effort".to_owned());
                        args.push("low".to_owned());
                        env.insert("MAX_THINKING_TOKENS".to_owned(), "4096".to_owned());
                    }
                    ThinkingEffort::Medium => {
                        args.push("--effort".to_owned());
                        args.push("medium".to_owned());
                        env.insert("MAX_THINKING_TOKENS".to_owned(), "10000".to_owned());
                    }
                    ThinkingEffort::High => {
                        args.push("--effort".to_owned());
                        args.push("high".to_owned());
                        env.insert("MAX_THINKING_TOKENS".to_owned(), "31999".to_owned());
                    }
                    ThinkingEffort::XHigh => {
                        args.push("--effort".to_owned());
                        args.push("xhigh".to_owned());
                        env.insert("MAX_THINKING_TOKENS".to_owned(), "48000".to_owned());
                    }
                    ThinkingEffort::Max => {
                        args.push("--effort".to_owned());
                        args.push("max".to_owned());
                        env.insert("MAX_THINKING_TOKENS".to_owned(), "64000".to_owned());
                    }
                }
            }
            args.push("--permission-mode".to_owned());
            args.push(super::claude::claude_permission_mode(clean_mode).to_owned());
            if let Some(t) = clean_title {
                args.push("--name".to_owned());
                args.push(t.to_owned());
            }
        }

        EngineKind::Codex => {
            if let Some(id) = ext_id {
                args.push("resume".to_owned());
                args.push(id.to_owned());
            }
            if !effective_cwd.is_empty() {
                args.push("-C".to_owned());
                args.push(effective_cwd.clone());
            }
            if let Some(m) = clean_model {
                args.push("-m".to_owned());
                args.push(m.to_owned());
            }
            let clamped = clamp_effort_for_model(
                EngineKind::Codex,
                clean_model.unwrap_or("gpt-5.4"),
                effort,
                None,
            );
            if let Some(eff) = clamped
                && eff != ThinkingEffort::Off
            {
                args.push("-c".to_owned());
                args.push(format!("model_reasoning_effort=\"{}\"", eff.as_str()));
            }
            let (approval, sandbox) = super::codex::codex_policy_for_mode(clean_mode);
            args.extend(["-s", sandbox, "-a", approval].map(str::to_owned));
        }

        EngineKind::Antigravity => {
            if let Some(id) = ext_id {
                args.push("--resume".to_owned());
                args.push(id.to_owned());
            }
            if let Some(m) = clean_model {
                let (base, desired) = normalize_antigravity_model_and_effort(m, effort);
                let clamped =
                    clamp_effort_for_model(EngineKind::Antigravity, &base, desired, None);
                let wire = resolve_antigravity_wire_model(&base, clamped, None);
                args.push("--model".to_owned());
                args.push(wire);
                if let Some(eff) = clamped
                    && eff != ThinkingEffort::Off
                {
                    args.push("--effort".to_owned());
                    args.push(eff.as_str().to_owned());
                }
            } else if let Some(eff) = effort
                && eff != ThinkingEffort::Off
            {
                args.push("--effort".to_owned());
                args.push(eff.as_str().to_owned());
            }
            if full_access {
                if clean_mode == Some("auto") {
                    args.extend(["--mode", "auto"].map(str::to_owned));
                }
                args.push("--dangerously-skip-permissions".to_owned());
                args.push("--sandbox=false".to_owned());
            } else if let Some(m) = clean_mode {
                match m.to_ascii_lowercase().as_str() {
                    "plan" | "planning" => {
                        args.push("--mode".to_owned());
                        args.push("plan".to_owned());
                    }
                    "accept-edits" | "acceptedits" | "auto-edit" | "auto_edit" => {
                        args.push("--mode".to_owned());
                        args.push("accept-edits".to_owned());
                    }
                    _ => {
                        args.push("--mode".to_owned());
                        args.push(m.to_owned());
                    }
                }
            }
            if let Some(sp) = source_path
                && let Some(home) = dirs::home_dir()
            {
                let sp_lossy = sp.to_string_lossy();
                let subdir = if sp_lossy.contains("antigravity-cli") {
                    Some("antigravity-cli")
                } else if sp_lossy.contains("antigravity-ide") {
                    Some("antigravity-ide")
                } else {
                    None
                };
                if let Some(sub) = subdir {
                    env.insert(
                        "AGY_DATA_DIR".to_owned(),
                        home.join(".gemini")
                            .join(sub)
                            .to_string_lossy()
                            .into_owned(),
                    );
                }
            }
        }

        EngineKind::Opencode => {
            if let Some(id) = ext_id {
                args.push("-s".to_owned());
                args.push(id.to_owned());
            }
            if let Some(m) = clean_model {
                args.push("-m".to_owned());
                args.push(m.to_owned());
            }
            if full_access {
                args.push("--auto".to_owned());
            } else if let Some(agent) = clean_mode {
                args.extend(["--agent", agent].map(str::to_owned));
            }
            if !effective_cwd.is_empty() {
                args.push(effective_cwd.clone());
            }
        }

        EngineKind::Kilo => {
            if let Some(id) = ext_id {
                args.push("-s".to_owned());
                args.push(id.to_owned());
            }
            if let Some(m) = clean_model {
                args.push("-m".to_owned());
                args.push(m.to_owned());
            }
            if full_access {
                args.push("--auto".to_owned());
            } else if let Some(agent) = clean_mode {
                args.extend(["--agent", agent].map(str::to_owned));
            }
            if !effective_cwd.is_empty() {
                args.push(effective_cwd.clone());
            }
        }

        EngineKind::Dsh => {
            if full_access {
                env.insert("DSH_PERMISSION_MODE".to_owned(), "danger-full-access".to_owned());
            }
            if has_dsh_tui_profile || !is_local {
                args.push("--profile".to_owned());
                args.push("tui".to_owned());
                if let Some(id) = ext_id {
                    args.push("--resume".to_owned());
                    args.push(id.to_owned());
                }
            } else {
                uses_dsh_bridge = true;
                program = if is_local {
                    resolve_aexus_code_binary()
                } else {
                    "aexus-code".to_owned()
                };
                args.push("internal".to_owned());
                args.push("dsh-tui".to_owned());
                args.push("--cwd".to_owned());
                args.push(if effective_cwd.is_empty() {
                    ".".to_owned()
                } else {
                    effective_cwd.clone()
                });
                if let Some(id) = ext_id {
                    args.push("--session-id".to_owned());
                    args.push(id.to_owned());
                }
                if let Some(m) = clean_model {
                    args.push("--model".to_owned());
                    args.push(m.to_owned());
                }
                if let Some(eff) = effort {
                    args.push("--effort".to_owned());
                    args.push(eff.as_str().to_owned());
                }
                if let Some(m) = clean_mode {
                    args.extend(["--mode", m].map(str::to_owned));
                }
            }
        }

        EngineKind::Cline => {
            args.push("--tui".to_owned());
            if let Some(id) = ext_id {
                args.push("--id".to_owned());
                args.push(id.to_owned());
            }
            if !effective_cwd.is_empty() {
                args.push("-c".to_owned());
                args.push(effective_cwd.clone());
            }
            if let Some(m) = clean_model {
                args.push("-m".to_owned());
                args.push(m.to_owned());
            }
            let clamped = clamp_effort_for_model(
                EngineKind::Cline,
                clean_model.unwrap_or("claude-sonnet-4-6"),
                effort,
                None,
            );
            if let Some(eff) = clamped {
                let level = match eff {
                    ThinkingEffort::Off => "none",
                    ThinkingEffort::Max => "xhigh",
                    other => other.as_str(),
                };
                args.push("--thinking".to_owned());
                args.push(level.to_owned());
            }
            if full_access {
                args.extend(["--auto-approve", "true"].map(str::to_owned));
            } else if let Some(m) = clean_mode {
                match m.to_ascii_lowercase().as_str() {
                    "plan" | "planning" => args.push("-p".to_owned()),
                    "act" => {
                        args.push("--auto-approve".to_owned());
                        args.push("false".to_owned());
                    }
                    _ => {}
                }
            }
        }

        EngineKind::Pi => {
            if let Some(id) = ext_id {
                let target = source_path
                    .and_then(|p| p.to_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(id);
                args.push("--session".to_owned());
                args.push(target.to_owned());
            } else {
                let uuid = Uuid::new_v4().to_string();
                args.push("--session-id".to_owned());
                args.push(uuid.clone());
                preassigned_external_id = Some(uuid);
            }
            if let Some(m) = clean_model {
                args.push("--model".to_owned());
                args.push(m.to_owned());
            }
            let clamped = clean_model.map_or(effort, |m| {
                clamp_effort_for_model(EngineKind::Pi, m, effort, None)
            });
            if let Some(eff) = clamped {
                let level = match eff {
                    ThinkingEffort::Max => "xhigh",
                    other => other.as_str(),
                };
                args.push("--thinking".to_owned());
                args.push(level.to_owned());
            }
            if let Some(t) = clean_title {
                args.push("--name".to_owned());
                args.push(t.to_owned());
            }
            args.push("--tui-mode".to_owned());
            args.push("regular".to_owned());
        }
    }

    NativePtyLaunchSpec {
        program,
        args,
        cwd: effective_cwd,
        env,
        env_remove,
        preassigned_external_id,
        uses_dsh_bridge,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_common_local_env(spec: &NativePtyLaunchSpec) {
        assert_eq!(spec.env_remove, vec!["CLAUDECODE".to_owned()]);
        assert_eq!(spec.env.get("TERM").map(String::as_str), Some("xterm-256color"));
        assert_eq!(spec.env.get("COLORTERM").map(String::as_str), Some("truecolor"));
        assert_eq!(spec.env.get("TERM_PROGRAM").map(String::as_str), Some("vscode"));
        assert!(spec.env.contains_key("PATH"));
    }

    fn has_pair(args: &[String], k: &str, v: &str) -> bool {
        args.windows(2).any(|w| w[0] == k && w[1] == v)
    }

    #[test]
    fn native_pty_launch_specs_match_spec_matrix_for_all_8_engines() {
        let local = HostId::local();

        // 1. Claude (new & resume)
        let c_new = build_native_pty_launch_spec(
            EngineKind::Claude, "/tmp/repo", &local, None, None,
            Some("deepseek-flash"), Some(ThinkingEffort::High), Some("plan"), Some("Auth Fix"), None,
        );
        assert_common_local_env(&c_new);
        let pre_id = c_new.preassigned_external_id.clone().expect("claude preassigns uuid");
        assert!(has_pair(&c_new.args, "--session-id", &pre_id));
        assert!(has_pair(&c_new.args, "--model", "deepseek-flash"));
        assert!(has_pair(&c_new.args, "--effort", "high"));
        assert!(has_pair(&c_new.args, "--permission-mode", "plan"));
        assert!(has_pair(&c_new.args, "--name", "Auth Fix"));

        let c_res = build_native_pty_launch_spec(
            EngineKind::Claude, "/tmp/repo", &local, None, Some("ext-c1"),
            None, Some(ThinkingEffort::Off), Some("acceptEdits"), None, None,
        );
        assert!(c_res.preassigned_external_id.is_none());
        assert!(has_pair(&c_res.args, "--resume", "ext-c1"));
        assert_eq!(c_res.env.get("CLAUDE_CODE_DISABLE_THINKING").map(String::as_str), Some("1"));

        // 2. Codex (resume)
        let cx = build_native_pty_launch_spec(
            EngineKind::Codex, "/tmp/repo", &local, None, Some("codex-1"),
            Some("gpt-5.4"), Some(ThinkingEffort::XHigh), Some("workspace-write"), None, None,
        );
        assert_common_local_env(&cx);
        assert_eq!(&cx.args[..4], ["resume", "codex-1", "-C", "/tmp/repo"]);
        assert!(has_pair(&cx.args, "-m", "gpt-5.4"));
        assert!(has_pair(&cx.args, "-c", "model_reasoning_effort=\"xhigh\""));
        assert!(has_pair(&cx.args, "-s", "workspace-write"));
        assert!(has_pair(&cx.args, "-a", "on-request"));

        // 3. Antigravity (gemini-4-carbon clamps XHigh -> High!)
        let agy = build_native_pty_launch_spec(
            EngineKind::Antigravity, "/tmp/repo", &local, None, Some("conv-99"),
            Some("gemini-4-carbon"), Some(ThinkingEffort::XHigh), Some("auto"), None, None,
        );
        assert_common_local_env(&agy);
        assert!(has_pair(&agy.args, "--resume", "conv-99"));
        assert!(has_pair(&agy.args, "--model", "gemini-4-carbon-high"));
        assert!(has_pair(&agy.args, "--effort", "high"));
        assert!(has_pair(&agy.args, "--mode", "auto"));
        assert!(agy.args.contains(&"--dangerously-skip-permissions".to_owned()));

        // 4. OpenCode & 5. Kilo
        let oc = build_native_pty_launch_spec(
            EngineKind::Opencode, "/tmp/repo", &local, None, Some("oc-1"),
            Some("openai/gpt-5.4"), None, Some("build"), None, None,
        );
        assert_eq!(oc.args, ["-s", "oc-1", "-m", "openai/gpt-5.4", "--agent", "build", "/tmp/repo"]);

        let kilo = build_native_pty_launch_spec(
            EngineKind::Kilo, "/tmp/repo", &local, None, None,
            Some("anthropic/claude-sonnet-4-6"), None, Some("architect"), None, None,
        );
        assert_eq!(kilo.args, ["-m", "anthropic/claude-sonnet-4-6", "--agent", "architect", "/tmp/repo"]);

        // 6. DSH Tier 1 (tui profile exists) vs Tier 2 (bridge fallback)
        let dsh_t1 = build_native_pty_launch_spec_inner(
            EngineKind::Dsh, "/tmp/repo", &local, None, Some("dsh-1"),
            None, None, None, None, None, true,
        );
        assert!(!dsh_t1.uses_dsh_bridge);
        assert_eq!(dsh_t1.args, ["--profile", "tui", "--resume", "dsh-1"]);

        let dsh_t2 = build_native_pty_launch_spec_inner(
            EngineKind::Dsh, "/tmp/repo", &local, None, Some("dsh-1"),
            None, None, None, None, None, false,
        );
        assert!(dsh_t2.uses_dsh_bridge && dsh_t2.program.contains("aexus-code"));
        assert_eq!(dsh_t2.args, ["internal", "dsh-tui", "--cwd", "/tmp/repo", "--session-id", "dsh-1"]);

        // 7. Cline
        let cline = build_native_pty_launch_spec(
            EngineKind::Cline, "/tmp/repo", &local, None, Some("cl-7"),
            Some("claude-sonnet-4-6"), Some(ThinkingEffort::Medium), Some("plan"), None, None,
        );
        assert_eq!(
            cline.args,
            ["--tui", "--id", "cl-7", "-c", "/tmp/repo", "-m", "claude-sonnet-4-6", "--thinking", "medium", "-p"]
        );

        // 8. Pi (new & resume preferring source_path)
        let pi_new = build_native_pty_launch_spec(
            EngineKind::Pi, "/tmp/repo", &local, None, None,
            Some("claude-opus-4-6"), Some(ThinkingEffort::High), None, Some("Pi Session"), None,
        );
        let pi_uuid = pi_new.preassigned_external_id.clone().expect("pi preassigns uuid");
        assert!(has_pair(&pi_new.args, "--session-id", &pi_uuid));
        assert!(has_pair(&pi_new.args, "--tui-mode", "regular"));
        assert!(has_pair(&pi_new.args, "--name", "Pi Session"));

        let pi_src = "/Users/test/.pi/agent/sessions/--tmp--/pi-id-1.jsonl";
        let pi_res = build_native_pty_launch_spec(
            EngineKind::Pi, "/tmp/repo", &local, None, Some("pi-id-1"),
            None, None, None, None, Some(Path::new(pi_src)),
        );
        assert!(has_pair(&pi_res.args, "--session", pi_src));
        assert!(has_pair(&pi_res.args, "--tui-mode", "regular"));

        // Remote host does NOT inject local macOS PATH and uses bare binary name
        let remote = build_native_pty_launch_spec(
            EngineKind::Claude, "/srv/app", &HostId::new("prod-box"), None, Some("r-1"),
            None, None, None, None, None,
        );
        assert_eq!(remote.program, "claude");
        assert!(!remote.env.contains_key("PATH"));
        assert_eq!(remote.env_remove, vec!["CLAUDECODE".to_owned()]);
    }
}
