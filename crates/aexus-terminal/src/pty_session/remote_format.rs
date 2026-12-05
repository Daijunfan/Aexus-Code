/// Remote POSIX PATH prefix prepended so remote macOS/Linux hosts always resolve user-installed
/// coding agent CLIs regardless of non-login SSH environment.
pub const REMOTE_POSIX_AUGMENTED_PATH: &str = "$HOME/.npm-global/bin:$HOME/.local/bin:$HOME/.gemini/bin:$HOME/.cargo/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH";

pub(super) fn format_posix_cd(dir: &str) -> String {
    if let Some(sub) = dir.strip_prefix("~/") {
        let q = shell_single_quote(sub);
        format!(
            "{{ cd -- \"$HOME\"/{q} 2>/dev/null || {{ _d=\"$HOME\"/{q}; while [ -n \"$_d\" ] && [ \"$_d\" != \"/\" ] && [ ! -d \"$_d\" ]; do _d=${{_d%/*}}; done; cd -- \"${{_d:-$HOME}}\" 2>/dev/null || cd -- \"$HOME\"; }}; }}"
        )
    } else {
        let q = shell_single_quote(dir);
        format!(
            "{{ cd -- {q} 2>/dev/null || {{ _d={q}; while [ -n \"$_d\" ] && [ \"$_d\" != \"/\" ] && [ ! -d \"$_d\" ]; do _d=${{_d%/*}}; done; cd -- \"${{_d:-$HOME}}\" 2>/dev/null || cd -- \"$HOME\"; }}; }}"
        )
    }
}

fn format_posix_env_prefix(env: &[(String, String)], env_remove: &[String]) -> String {
    let mut parts: Vec<String> = Vec::with_capacity(env.len() + env_remove.len() + 2);
    parts.push("CLAUDECODE=".to_owned());

    if let Some((_, custom_path)) = env.iter().rev().find(|(k, _)| k == "PATH") {
        parts.push(format!("PATH={}", shell_single_quote(custom_path)));
    } else {
        parts.push(format!("PATH=\"{REMOTE_POSIX_AUGMENTED_PATH}\""));
    }

    for key in env_remove {
        let trimmed = key.trim();
        if trimmed != "CLAUDECODE" && trimmed != "PATH" && is_valid_posix_env_name(trimmed) {
            parts.push(format!("{trimmed}="));
        }
    }

    for (k, v) in env {
        let key = k.trim();
        if key == "CLAUDECODE" || key == "PATH" || !is_valid_posix_env_name(key) {
            continue;
        }
        parts.push(format!("{key}={}", shell_single_quote(v)));
    }

    parts.join(" ")
}

pub(super) fn format_posix_remote_program(
    cwd: Option<&str>,
    env: &[(String, String)],
    env_remove: &[String],
    program: &str,
    args: &[String],
) -> String {
    let env_prefix = format_posix_env_prefix(env, env_remove);
    let mut exec_parts = Vec::with_capacity(args.len() + 2);
    exec_parts.push("exec".to_owned());
    exec_parts.push(shell_single_quote(program));
    for arg in args {
        exec_parts.push(shell_single_quote(arg));
    }
    let exec_cmd = exec_parts.join(" ");

    if let Some(dir) = cwd {
        format!("{} && {env_prefix} {exec_cmd}", format_posix_cd(dir))
    } else {
        format!("{env_prefix} {exec_cmd}")
    }
}

pub(super) fn format_posix_remote_raw_command(
    cwd: Option<&str>,
    env: &[(String, String)],
    env_remove: &[String],
    raw_cmd: &str,
) -> String {
    let env_prefix = format_posix_env_prefix(env, env_remove);
    if let Some(dir) = cwd {
        format!(
            "{} && export {env_prefix} && {raw_cmd}",
            format_posix_cd(dir)
        )
    } else {
        format!("export {env_prefix} && {raw_cmd}")
    }
}

fn format_windows_env_prefix(env: &[(String, String)], env_remove: &[String]) -> String {
    let mut stmts: Vec<String> = vec!["set \"CLAUDECODE=\"".to_owned()];
    for key in env_remove {
        let trimmed = key.trim();
        if trimmed != "CLAUDECODE" && is_valid_win_env_name(trimmed) {
            stmts.push(format!("set \"{trimmed}=\""));
        }
    }
    for (k, v) in env {
        let key = k.trim();
        if key == "CLAUDECODE" || !is_valid_win_env_name(key) {
            continue;
        }
        let safe_val = v.replace(['"', '\r', '\n'], "");
        stmts.push(format!("set \"{key}={safe_val}\""));
    }
    stmts.join(" && ")
}

pub(super) fn format_windows_remote_program(
    cwd: Option<&str>,
    env: &[(String, String)],
    env_remove: &[String],
    program: &str,
    args: &[String],
) -> String {
    let mut cmd_parts = Vec::with_capacity(args.len() + 1);
    cmd_parts.push(win_cmd_quote(program));
    for arg in args {
        cmd_parts.push(win_cmd_quote(arg));
    }
    format_windows_remote_raw_command(cwd, env, env_remove, &cmd_parts.join(" "))
}

pub(super) fn format_windows_remote_raw_command(
    cwd: Option<&str>,
    env: &[(String, String)],
    env_remove: &[String],
    raw_cmd: &str,
) -> String {
    let env_prefix = format_windows_env_prefix(env, env_remove);
    if let Some(dir) = cwd {
        let win_cwd = dir.trim_start_matches('/');
        if !win_cwd.is_empty() {
            return format!(
                "(cd /d \"{}\" 2>nul || cd /d \"%USERPROFILE%\") && {env_prefix} && {raw_cmd}",
                win_cwd.replace('"', "")
            );
        }
    }
    format!("{env_prefix} && {raw_cmd}")
}

fn is_valid_posix_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn is_valid_win_env_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

pub(super) fn shell_single_quote(input: &str) -> String {
    let mut quoted = String::with_capacity(input.len() + 2);
    quoted.push('\'');
    for ch in input.chars() {
        if ch == '\'' {
            quoted.push_str("'\"'\"'");
        } else {
            quoted.push(ch);
        }
    }
    quoted.push('\'');
    quoted
}

fn win_cmd_quote(input: &str) -> String {
    let clean: String = input
        .chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '\0'))
        .collect();
    if !clean.is_empty()
        && clean
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | '\\' | ':'))
    {
        return clean;
    }
    let mut out = String::with_capacity(clean.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in clean.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}
